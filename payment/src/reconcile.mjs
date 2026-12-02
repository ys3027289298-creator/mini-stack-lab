// 对账 v2：状态划分（窗口/排除态）、主动查单触发、统一金额口径
// 设计目标：同一份流水重算两次结果完全一致（纯函数、无随机/无当前时间依赖、输出按 id 排序）。

// ── 结论一：状态划分 ──────────────────────────────────────────────
// 两个独立标志，不能再用一个 state 串起来：
//   confirmed  渠道已确认（回调到达，或主动查单拿到渠道终态）
//   booked     本地已记账（受理时即可记账）
// 「已受理」不是「已成功」：booked=1 且 confirmed=0 的单子在对账窗口内属正常在途，
// 不报差异。窗口长度由渠道回调到账延迟的统计量定出。
export const CONFIRMED_STATES = new Set(['paid', 'refunded', 'failed']);
// 异步中间态：退款可能隔几天才完成，这类状态两边比对时整体排除，不算差异。
export const EXCLUDED_STATES = new Set(['refunding']);

// 窗口默认取回调到达延迟 P99；无 P99 数据时用 mean+2σ 近似。
// 阈值不写死，由调用方按渠道实际延迟统计传入——见 configFromCallbackStats。
export function configFromCallbackStats({ meanMs, p99Ms, stddevMs = 0 }) {
  const windowMs = p99Ms ?? meanMs + 2 * stddevMs;
  return {
    windowMs,
    // 结论二用：首次查单间隔 = 回调平均到达时间
    queryBaseMs: meanMs,
  };
}

// 记录是否参与对账比对：异步中间态（如退款中）直接排除。
function isExcluded(rec) {
  return EXCLUDED_STATES.has(rec.state);
}

// ── 结论二：主动查单触发条件 ─────────────────────────────────────
// 兜底回调丢失：回调会重试，但我方返回非 2xx 会让渠道重试到放弃，之后永不再来。
// 触发条件（全部满足才查）：
//   1) 本地已记账但渠道未确认；
//   2) 距受理时间已超过首次查询间隔（= 回调平均到达时间）；
//   3) 退避后的下一次查询时刻已到，且未超过最大查询次数；
//   4) 渠道查询配额（令牌桶，容量按渠道限频的 80% 设置）仍有余量。
// 退避翻倍是为了在「补漏」和「渠道限频」之间取舍：越查越稀，避免被限流。
export function nextQueryDelayMs(attempt, queryBaseMs) {
  return queryBaseMs * 2 ** attempt;
}

export function shouldQuery({ rec, now, queryBaseMs, maxAttempts = 5 }) {
  if (rec.confirmed) return false;
  if (!rec.booked) return false;
  if ((rec.queryAttempts ?? 0) >= maxAttempts) return false;
  const acceptedAt = rec.acceptedAt ?? -Infinity;
  const age = now - acceptedAt;
  return age >= nextQueryDelayMs(rec.queryAttempts ?? 0, queryBaseMs);
}

// 渠道查询限频保护：令牌桶按固定速率补充。容量取渠道 QPS 限额的 80% 留余量。
export function createQueryBudget({ capacity, refillPerMs }) {
  let tokens = capacity;
  let last = 0;
  return {
    // 同一时刻重复调用结果一致： refill 只依赖传入的 now
    tryAcquire(now) {
      tokens = Math.min(capacity, tokens + (now - last) * refillPerMs);
      last = now;
      if (tokens < 1) return false;
      tokens -= 1;
      return true;
    },
    available() { return tokens; },
  };
}

// ── 结论三：金额口径 ─────────────────────────────────────────────
// 金额一律整数分，禁止浮点。
// 统一为渠道口径：先减券、再按券后基数算手续费，每步只做一次四舍五入。
// 本地旧口径（先算费再减券）会多付「券金额 × 费率」的税点，对账时两边都按
// canonicalAmount 重算后再比，差异即为真实差异，口径差被消掉。
export function halfUpDiv(a, b) {
  return Math.trunc((a + (a < 0 ? -b / 2 : b / 2)) / b);
}

export function canonicalAmount({ gross, coupon = 0, feeBps = 0 }) {
  const base = gross - coupon;                 // 先减券
  const fee = halfUpDiv(base * feeBps, 10000); // 再按券后基数算费，整数四舍五入
  return base + fee;
}

function netOf(rec) {
  // 有金额组成件就按统一口径重算；兼容只有裸 amount 的旧数据
  if (rec.gross != null) {
    return canonicalAmount({ gross: rec.gross, coupon: rec.coupon ?? 0, feeBps: rec.feeBps ?? 0 });
  }
  return rec.amount;
}

// 稳定排序：对账结果与输入顺序无关，保证同一份流水两次跑结果一致。
function byId(a, b) {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// ── 对账主流程 ───────────────────────────────────────────────────
// 返回 { diffs, pending }：
//   diffs  真实差异（三类：missing_remote / missing_local / state / amount）
//   pending 在窗口内的在途单（本地已记账、渠道未确认），不算差异；超窗未确认升级为 diff。
// asOf 必须由调用方传入固定的批次时间，函数内部不读 Date.now()，保证可重放。
export function reconcileV2(local, remote, opts = {}) {
  const { windowMs = Infinity, asOf = 0 } = opts;
  const diffs = [];
  const pending = [];
  const remoteById = new Map();
  const excludedRemoteIds = new Set();
  for (const r of [...remote].sort(byId)) {
    if (isExcluded(r)) excludedRemoteIds.add(r.id);
    else remoteById.set(r.id, r);
  }
  const excludedLocalIds = new Set([...local].filter(isExcluded).map((r) => r.id));

  for (const l of [...local].sort(byId)) {
    if (isExcluded(l)) continue; // 退款中等异步中间态：本地侧也不参与比对
    // 渠道侧处于退款中等排除态时整条跳过，避免本地单被误报成 missing_remote
    if (excludedRemoteIds.has(l.id)) continue;
    const r = remoteById.get(l.id);

    if (!r) {
      const confirmed = l.confirmed === true || CONFIRMED_STATES.has(l.state);
      if (confirmed) {
        diffs.push({ id: l.id, type: 'missing_remote' });
      } else {
        const age = asOf - (l.acceptedAt ?? -Infinity);
        if (age <= windowMs) pending.push({ id: l.id, type: 'in_flight', ageMs: age });
        else diffs.push({ id: l.id, type: 'missing_remote', agedOut: true });
      }
      continue;
    }
    remoteById.delete(l.id);

    if (r.state !== l.state) {
      diffs.push({ id: l.id, type: 'state', local: l.state, remote: r.state });
      continue; // 状态未对齐时金额比对没有意义，避免一条单报两个差异
    }
    const ln = netOf(l);
    const rn = netOf(r);
    if (ln !== rn) diffs.push({ id: l.id, type: 'amount', local: ln, remote: rn });
  }

  for (const r of remoteById.values()) {
    // 本地侧处于退款中等排除态时不报 missing_local
    if (excludedLocalIds.has(r.id)) continue;
    diffs.push({ id: r.id, type: 'missing_local' });
  }
  diffs.sort(byId);
  pending.sort(byId);
  return { diffs, pending };
}
