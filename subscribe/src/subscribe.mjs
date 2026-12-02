
// 订阅：周期计费、宽限期、续费失败、退款折算
export const DAY_MS = 86400000;

// 支付渠道的补扣窗口（代表性建模值：主流周期扣款渠道在扣款失败后 3 天内逐日补扣）。
// 宽限期时长由它定出：必须覆盖整段补扣窗口，渠道重试成功时用户仍在权益期内。
export const CHANNEL_REDEBIT_WINDOW_MS = 3 * DAY_MS;

// 宽限期结论值：3 天（与 createSubscription 的历史默认值一致）。
export const GRACE_PERIOD_MS = CHANNEL_REDEBIT_WINDOW_MS;

export function nextPeriod(start, cycle) {
  const d = new Date(start);
  if (cycle === 'month') d.setUTCMonth(d.getUTCMonth() + 1);
  else if (cycle === 'year') d.setUTCFullYear(d.getUTCFullYear() + 1);
  else if (cycle === 'week') d.setUTCDate(d.getUTCDate() + 7);
  else return null;
  return d.getTime();
}

// 第 seq 个周期（seq 从 1 开始）的到期时间：从订阅起点按日历周期链式推进。
// 纯函数、不依赖处理时刻，因此同一批回调重放、乱序到达都会得到同一个到期时间。
export function periodEndForSeq(start, cycle, seq) {
  const n = Number(seq);
  if (!Number.isInteger(n) || n < 1) return null;
  let end = start;
  for (let i = 0; i < n; i++) {
    end = nextPeriod(end, cycle);
    if (end == null) return null;
  }
  return end;
}

// 宽限期：续费失败后仍可用一段时间，长度由支付渠道的补扣窗口定出
export function createSubscription({ start, cycle, graceMs = GRACE_PERIOD_MS }) {
  let state = 'active';
  let periodEnd = nextPeriod(start, cycle);
  // 已落地的续期授予：键为「订单号 + 周期序号」，与回调幂等键同构。
  const grants = new Map();
  return {
    get state() { return state; },
    get periodEnd() { return periodEnd; },
    // 续费成功：推进一个周期（旧入口，保持既有行为；新链路请用 grant 按周期序号幂等授予）
    renew(paidAt) {
      if (state !== 'active' && state !== 'grace') return { ok: false, reason: 'not_renewable' };
      periodEnd = nextPeriod(periodEnd, cycle);
      state = 'active';
      return { ok: true, periodEnd };
    },
    // 幂等续期授予：同一 (orderId, periodSeq) 只生效一次；
    // 到期时间由周期序号锚定，重复回调 / 整批重放 / 乱序处理都不会重复延期或改变结果。
    grant({ orderId, periodSeq }) {
      const key = `${orderId}#${periodSeq}`;
      const existing = grants.get(key);
      if (existing) return { ok: true, duplicated: true, key, periodEnd, state };
      if (state === 'expired') return { ok: false, reason: 'expired_not_renewable', key };
      const target = periodEndForSeq(start, cycle, periodSeq);
      if (target == null) return { ok: false, reason: 'bad_period_seq', key };
      const before = periodEnd;
      // max：兼容乱序回调与旧 renew 入口；周期序号锚定保证确定性。
      periodEnd = Math.max(periodEnd, target);
      state = 'active';
      const record = { key, orderId, periodSeq: Number(periodSeq), periodEnd, extended: periodEnd > before };
      grants.set(key, record);
      return { ok: true, duplicated: false, ...record };
    },
    grants() { return [...grants.values()]; },
    // 事务回滚 / 重放辅助：快照与恢复聚合内状态
    snapshot() {
      return { state, periodEnd, grants: [...grants.values()].map((g) => ({ ...g })) };
    },
    restore(snap) {
      state = snap.state;
      periodEnd = snap.periodEnd;
      grants.clear();
      for (const g of snap.grants ?? []) grants.set(g.key, { ...g });
    },
    // 续费失败：进宽限期，超时才失效
    failPayment(now) {
      if (state !== 'active') return { ok: false, reason: 'not_active' };
      state = 'grace';
      return { ok: true, until: periodEnd + graceMs, graceMs };
    },
    check(now) {
      if (state === 'grace' && now > periodEnd + graceMs) { state = 'expired'; return 'expired'; }
      return state;
    },
    // 退款折算：剩余天数按比例
    refund(now) {
      const left = Math.max(0, periodEnd - now);
      const total = periodEnd - (periodEnd - (cycle === 'year' ? 365 : 30) * DAY_MS);
      return { leftMs: left, ratio: total > 0 ? Math.min(1, left / total) : 0 };
    },
  };
}
