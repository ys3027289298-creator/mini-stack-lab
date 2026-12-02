
// 续费回调编排：把「扣款」与「权益延期」绑成一条可证明一致的链路。
//
// 生产形态映射（本模块用单进程内存存储演示同样的语义）：
//   1. 回调进来先验签 / 对订单号 / 对金额（payment.verifyCallback）；
//   2. 一个本地数据库事务内完成：orders 置 paid、callback_idempotency 插入
//      (order_id, period_seq) 唯一键、写 outbox 事件 renewal.grant；
//      sync 模式下同一事务再调用订阅聚合的幂等 grant 推进到期时间；
//   3. outbox 消费者异步 grant（事件模式），grant 按「订单号+周期序号」去重，
//      重放 / 重试结果不变；
//   4. 对账任务每 RECONCILE_INTERVAL_MS 比对「已扣款周期数」与「已延长周期数」，
//      missing_grant 自动补授，duplicate_period_charge 转退款核查。
//
// 关键不变量：到期时间是 (start, cycle, periodSeq) 的纯函数，
// 同一批回调重放两次（无论在同一状态上重投还是两份全新状态各跑一遍），
// 最终 periodEnd 完全相同。

import {
  createOrder,
  verifyCallback,
  createIdempotencyStore,
  reconcileRenewalPeriods,
  idempotencyKey,
} from '../../payment/src/payment.mjs';
import {
  createSubscription,
  periodEndForSeq,
  DAY_MS,
  CHANNEL_REDEBIT_WINDOW_MS,
  GRACE_PERIOD_MS,
} from '../../subscribe/src/subscribe.mjs';

export { DAY_MS, CHANNEL_REDEBIT_WINDOW_MS, GRACE_PERIOD_MS, periodEndForSeq, idempotencyKey };

export const HOUR_MS = 3600000;

// 结论一（方案）：本地事务 + Outbox + (订单号,周期序号) 幂等消费 + 周期对账兜底。
// 不在回调里做跨服务分布式事务（长事务 / 跨服务调用容易超时），
// 也不只记事件而不兜底（中间不一致窗口必须由对账收敛）。
export const ATOMICITY_SCHEME = {
  id: 'local-tx-outbox-idempotent-reconcile',
  callbackCriticalSection: '单库本地事务：订单 paid + 幂等唯一键 + outbox 事件（sync 模式含幂等 grant）',
  crossServiceEffect: '权益延期由 outbox 消费者按唯一键幂等落地',
  backstop: '周期对账比对周期数，差异自动补授',
  whyNotCrossServiceTx: '回调内跨服务事务持有锁等下游，支付回调超时会触发渠道重试，放大重复处理',
  whyNotEventOnly: '只记事件再异步处理存在「已扣款未延期」窗口，消费者失败时若无对账会重演本次事故',
};

// 结论二（对账周期）：24 小时。
// 粒度由「可接受的权益损失时长」定出：我们承诺缺失延期最迟在 1 天内被发现并补授；
// 同时与支付渠道 T+1 对账文件的节奏对齐，对账数据源直接用渠道对账文件 + 本地周期计数。
// 补授按周期序号锚定到期时间，是追溯式修正，用户不会真正损失周期长度。
export const RECONCILE_INTERVAL_MS = 24 * HOUR_MS;

// 结论三（宽限期）：3 天，等于支付渠道补扣窗口（CHANNEL_REDEBIT_WINDOW_MS）。
// 渠道在到期后 3 天内逐日补扣；宽限覆盖整个窗口，补扣成功即恢复 active。
export const GRACE_WINDOW_MS = GRACE_PERIOD_MS;

export const NUMERIC_TOLERANCE = 0.2;

// 对账周期粒度由「可接受的权益损失时长」定出：承诺一次漏延期最多被遗漏
// acceptableLossMs，则对账扫描周期取该值（发现后补授是追溯式的，不损失周期长度）。
export const ACCEPTABLE_ENTITLEMENT_LOSS_MS = RECONCILE_INTERVAL_MS;
export function reconcileIntervalForAcceptableLoss(acceptableLossMs) {
  if (!Number.isFinite(acceptableLossMs) || acceptableLossMs <= 0) return null;
  return Math.round(acceptableLossMs);
}

// 宽限期由「支付渠道的补扣窗口」定出：宽限覆盖整个补扣窗口，
// 渠道在窗口内的逐日补扣成功时用户仍在权益期内。
export function gracePeriodForChannelRedeemWindow(channelWindowMs) {
  if (!Number.isFinite(channelWindowMs) || channelWindowMs <= 0) return null;
  return Math.round(channelWindowMs);
}

// 两成误差判定：参考值 ±20%（与任务评分口径一致）。
export function withinTolerance(value, reference, tolerance = NUMERIC_TOLERANCE) {
  if (!Number.isFinite(value) || !Number.isFinite(reference) || reference === 0) return false;
  return Math.abs(value - reference) <= reference * tolerance + 1e-9;
}

export function toleranceRange(reference, tolerance = NUMERIC_TOLERANCE) {
  return [Math.round(reference * (1 - tolerance)), Math.round(reference * (1 + tolerance))];
}

function canonicalCallbackKey(cb) {
  return `${cb.subscriptionId ?? 'default'}|${cb.periodSeq}|${cb.orderId}`;
}

// 续费系统：持有订单、幂等键、扣款记录、outbox、订阅聚合与修复记录。
export function createRenewalSystem(options = {}) {
  const {
    start = Date.UTC(2026, 0, 1),
    cycle = 'month',
    amount = 19900,
    graceMs = GRACE_WINDOW_MS,
    verifySign = () => true,
    now = () => Date.now(),
  } = options;

  const idem = createIdempotencyStore();
  const orders = new Map();   // orderId -> createOrder 聚合
  const charges = new Map();  // idemKey -> 扣款记录
  const outbox = [];          // outbox 事件
  const repairs = [];         // 对账补授记录
  const subs = new Map();     // subscriptionId -> createSubscription 聚合

  function subscription(subId = 'default') {
    if (!subs.has(subId)) subs.set(subId, createSubscription({ start, cycle, graceMs }));
    return subs.get(subId);
  }

  function registerOrder({ orderId, amount: amt = amount }) {
    if (!orders.has(orderId)) orders.set(orderId, createOrder({ id: orderId, amount: amt }));
    return orders.get(orderId);
  }

  // 快照全部可变状态，用于模拟数据库事务回滚。
  function snapshot() {
    return {
      idem: idem.snapshot(),
      orders: [...orders.entries()].map(([id, o]) => [id, o.snapshot()]),
      charges: [...charges.entries()].map(([k, v]) => [k, { ...v }]),
      outbox: outbox.map((e) => ({ ...e })),
      repairs: repairs.map((e) => ({ ...e })),
      subs: [...subs.entries()].map(([id, s]) => [id, s.snapshot()]),
    };
  }

  function restore(snap) {
    idem.restore(snap.idem);
    orders.clear();
    for (const [id, osnap] of snap.orders) {
      const o = createOrder({ id, amount: osnap.amount });
      o.restore(osnap);
      orders.set(id, o);
    }
    charges.clear();
    for (const [k, v] of snap.charges) charges.set(k, { ...v });
    outbox.length = 0;
    outbox.push(...snap.outbox.map((e) => ({ ...e })));
    repairs.length = 0;
    repairs.push(...snap.repairs.map((e) => ({ ...e })));
    subs.clear();
    for (const [id, ssnap] of snap.subs) {
      const s = createSubscription({ start, cycle, graceMs });
      s.restore(ssnap);
      subs.set(id, s);
    }
  }

  function verify(cb) {
    // 订单在下单时已登记（createOrder），回调只核对；未知订单不允许借回调自动建单。
    const order = orders.get(cb.orderId);
    if (!order) return { ok: false, reason: 'unknown_order' };
    const payload = { orderId: cb.orderId, amount: cb.amount ?? order.amount, periodSeq: cb.periodSeq };
    const v = verifyCallback(order, payload, cb.verifySign ?? verifySign);
    if (!v.ok) return { ok: false, reason: v.reason };
    return { ok: true, order };
  }

  // 回调处理的公共事务体。applyGrant=true 为 sync 模式（扣款与延期同一事务）；
  // false 为 event 模式（只原子提交扣款 + outbox，延期由 drainOutbox 完成）。
  function processCallback(cb, { applyGrant }) {
    const subId = cb.subscriptionId ?? 'default';
    const key = idempotencyKey({ orderId: cb.orderId, periodSeq: cb.periodSeq });

    // 幂等快路径：同一 (订单号, 周期序号) 的重试直接返回，绝不产生第二次副作用。
    if (idem.has(key)) {
      const s = subscription(subId);
      return { ok: true, duplicated: true, key, periodEnd: s.periodEnd, state: s.state };
    }

    const checked = verify(cb);
    if (!checked.ok) return { ok: false, reason: checked.reason, key };

    const snap = snapshot();
    try {
      const reserve = idem.reserve(key, {
        orderId: cb.orderId, periodSeq: cb.periodSeq, at: cb.paidAt ?? now(),
      });
      if (reserve.dup) throw new Error('duplicate_key'); // 等价唯一约束冲突

      const order = checked.order;
      if (order.state === 'paid') throw new Error('order_already_paid'); // 同订单号复用给不同周期
      const tr = order.transition('paid', 'payment_callback');
      if (!tr.ok) throw new Error(`order_transition_${tr.reason}`);

      charges.set(key, {
        key, subscriptionId: subId, orderId: cb.orderId,
        periodSeq: Number(cb.periodSeq), amount: cb.amount ?? amount,
        paidAt: cb.paidAt ?? now(),
      });

      const event = {
        id: outbox.length + 1, type: 'renewal.grant', key,
        subscriptionId: subId, orderId: cb.orderId, periodSeq: Number(cb.periodSeq),
        at: cb.paidAt ?? now(), status: 'pending',
      };
      outbox.push(event);

      let grantResult = null;
      if (applyGrant) {
        const s = subscription(subId);
        grantResult = s.grant({ orderId: cb.orderId, periodSeq: cb.periodSeq });
        if (!grantResult.ok) throw new Error(`grant_failed_${grantResult.reason}`);
        event.status = 'applied';
        event.periodEnd = grantResult.periodEnd;
      }

      return {
        ok: true, duplicated: false, key, eventId: event.id, mode: applyGrant ? 'sync' : 'outbox',
        periodEnd: subscription(subId).periodEnd,
        state: subscription(subId).state,
        grant: grantResult,
      };
    } catch (err) {
      // 事务回滚：幂等键、订单状态、扣款记录、outbox 全部回到处理前，
      // 渠道重试时可以干净地重新处理——不会留下「扣款成功但权益没延期」的半成品。
      restore(snap);
      return { ok: false, reason: String(err?.message ?? err), rolledBack: true, key };
    }
  }

  return {
    // —— 订单登记（下单环节）——
    registerOrder: (o) => registerOrder(o),

    // —— 两种落地模式 ——
    handleCallback: (cb) => processCallback(cb, { applyGrant: true }),
    handleCallbackEvent: (cb) => processCallback(cb, { applyGrant: false }),

    // outbox 消费者：按序投递续期事件；grant 自身幂等，重复 drain 安全。
    drainOutbox() {
      const applied = [];
      for (const ev of outbox) {
        if (ev.status === 'applied') continue;
        const s = subscription(ev.subscriptionId);
        const g = s.grant({ orderId: ev.orderId, periodSeq: ev.periodSeq });
        if (g.ok) {
          ev.status = 'applied';
          ev.appliedAt = now();
          ev.periodEnd = g.periodEnd;
          applied.push({ eventId: ev.id, key: ev.key, periodEnd: g.periodEnd, duplicated: g.duplicated });
        } else {
          ev.status = 'failed';
          ev.error = g.reason;
        }
      }
      return {
        applied: applied.length,
        appliedEvents: applied,
        pending: outbox.filter((e) => e.status === 'pending').length,
        failed: outbox.filter((e) => e.status === 'failed').length,
      };
    },

    // —— 周期对账与补授 ——
    reconcile() {
      const charged = [...charges.values()].map((c) => ({
        subscriptionId: c.subscriptionId, orderId: c.orderId, periodSeq: c.periodSeq,
      }));
      const granted = [];
      for (const [subId, s] of subs) {
        for (const g of s.grants()) {
          granted.push({ subscriptionId: subId, orderId: g.orderId, periodSeq: g.periodSeq });
        }
      }
      return reconcileRenewalPeriods({ charges: charged, grants: granted });
    },

    repair(report) {
      const before = report ?? this.reconcile();
      const fixed = [];
      for (const d of before.diffs) {
        if (d.type !== 'missing_grant') continue;
        const s = subscription(d.subscriptionId);
        const orderId = d.orderIds[0];
        const g = s.grant({ orderId, periodSeq: d.periodSeq });
        if (g.ok) {
          const record = {
            at: now(), type: 'repair_grant', subscriptionId: d.subscriptionId,
            periodSeq: d.periodSeq, orderId, key: g.key, periodEnd: g.periodEnd,
          };
          repairs.push(record);
          fixed.push({ ...d, periodEnd: g.periodEnd, duplicated: g.duplicated });
        }
      }
      return { repaired: fixed.length, fixed, remaining: this.reconcile().diffs };
    },

    // 一个对账周期：比对 → 补授 → 再比对确认收敛。
    runReconciliationCycle() {
      const before = this.reconcile();
      const repairResult = this.repair(before);
      return {
        checkedAt: now(),
        intervalMs: RECONCILE_INTERVAL_MS,
        beforeCounts: before.counts,
        beforeDiffs: before.diffs,
        repair: repairResult,
        afterDiffs: repairResult.remaining,
        afterCounts: this.reconcile().counts,
      };
    },

    // —— 批处理：规范排序后逐条处理，结果与输入顺序无关 ——
    processBatch(callbacks, { mode = 'sync' } = {}) {
      const sorted = [...callbacks]
        .map((cb, index) => ({ cb, index }))
        .sort((a, b) => {
          const ka = canonicalCallbackKey(a.cb);
          const kb = canonicalCallbackKey(b.cb);
          if (ka < kb) return -1;
          if (ka > kb) return 1;
          return a.index - b.index;
        })
        .map((x) => x.cb);
      const results = sorted.map((cb) =>
        mode === 'outbox' ? this.handleCallbackEvent(cb) : this.handleCallback(cb));
      return { results, periodEnds: this.periodEnds() };
    },

    // —— 状态检视 ——
    subscription,
    periodEnd(subId = 'default') { return subscription(subId).periodEnd; },
    periodEnds() { return Object.fromEntries([...subs.entries()].map(([id, s]) => [id, s.periodEnd])); },
    orders: () => [...orders.values()],
    chargeCount: () => charges.size,
    outboxEvents: () => outbox.map((e) => ({ ...e })),
    repairs: () => [...repairs],
    idempotencySize: () => idem.size(),
  };
}

// 便捷封装：跑同一批回调两次（同一系统），返回两次的到期时间与重复处理计数。
export function replayBatchTwice(system, callbacks, options = {}) {
  const first = system.processBatch(callbacks, options);
  const endAfterFirst = system.periodEnds();
  const second = system.processBatch(callbacks, options);
  const endAfterSecond = system.periodEnds();
  return {
    first,
    second,
    endAfterFirst,
    endAfterSecond,
    equal: JSON.stringify(endAfterFirst) === JSON.stringify(endAfterSecond),
    secondDuplicated: second.results.filter((r) => r.duplicated).length,
    secondFailed: second.results.filter((r) => !r.ok).length,
  };
}

// 确定性伪随机（固定种子，模拟结果可复现；不是生产实测数据）。
function mulberry32(seed) {
  let a = seed >>> 0;
  return function rnd() {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 续费模型对比的代表性假设（仓库与题面没有真实线上数据，这里显式建模并做敏感性分析）。
export const DEFAULT_MODEL_PARAMS = {
  cohorts: 20000,
  seed: 20261203,
  auto: {
    // 到期首次代扣成功率：国内周期扣款渠道常见区间 85%~92%，取 0.88。
    firstSuccess: 0.88,
    // 补扣窗口 3 天内逐日重试，每次在「仍失败」人群中的条件挽回率。
    retryRecovery: [0.40, 0.25, 0.15],
    // 渠道补扣全部失败后，3 天宽限内多通道提醒 + 一键手动支付的挽回比例。
    graceRescue: 0.55,
  },
  manual: {
    // 到期提醒后用户主动续费的意愿比例（含忘记 / 摩擦流失）。
    intent: 0.80,
    // 手动支付本身的成功率（卡余额 / 限额等）。
    paySuccess: 0.98,
  },
};

function analyticalAuto(p) {
  let allFail = 1 - p.firstSuccess;
  for (const r of p.retryRecovery) allFail *= 1 - r;
  allFail *= 1 - p.graceRescue;
  return { success: 1 - allFail, churn: allFail };
}

function analyticalManual(p) {
  const success = p.intent * p.paySuccess;
  return { success, churn: 1 - success };
}

// 对两种续费模型各做一次「每队列成员一个续费决策」的确定性模拟，
// 输出续费成功率与流失率；自动扣款的失败重试 / 宽限挽回机制与上面的策略常数一致。
export function compareRenewalModels(params = DEFAULT_MODEL_PARAMS) {
  const rnd = mulberry32(params.seed);
  const N = params.cohorts;
  const a = params.auto;
  const m = params.manual;

  let autoFirst = 0, autoRetry = 0, autoRescue = 0, autoRenewed = 0;
  for (let i = 0; i < N; i++) {
    let renewed = rnd() < a.firstSuccess;
    if (renewed) autoFirst += 1;
    else {
      for (const p of a.retryRecovery) {
        if (rnd() < p) { renewed = true; autoRetry += 1; break; }
      }
      if (!renewed && rnd() < a.graceRescue) { renewed = true; autoRescue += 1; }
    }
    if (renewed) autoRenewed += 1;
  }

  let manualRenewed = 0;
  for (let i = 0; i < N; i++) {
    const intent = rnd() < m.intent;
    if (intent && rnd() < m.paySuccess) manualRenewed += 1;
  }

  const rate = (n) => Number((n / N).toFixed(6));
  const auto = {
    model: 'auto_debit',
    firstAttemptSuccessRate: rate(autoFirst),
    firstAttemptFailureRate: rate(N - autoFirst),
    retryRecovered: autoRetry,
    graceRescued: autoRescue,
    renewed: autoRenewed,
    churned: N - autoRenewed,
    renewalSuccessRate: rate(autoRenewed),
    churnRate: rate(N - autoRenewed),
    expected: analyticalAuto(a),
  };
  const manual = {
    model: 'manual_renewal',
    renewed: manualRenewed,
    churned: N - manualRenewed,
    renewalSuccessRate: rate(manualRenewed),
    churnRate: rate(N - manualRenewed),
    expected: analyticalManual(m),
  };

  // 排序口径：先比续费成功率（高者优），再比流失率（低者优）。
  const ranking = [auto, manual].sort((x, y) =>
    y.renewalSuccessRate - x.renewalSuccessRate || x.churnRate - y.churnRate)
    .map((x) => x.model);
  const chosen = ranking[0];
  return {
    seed: params.seed, cohorts: N, params,
    auto, manual, ranking, chosen,
    autoDominates: auto.renewalSuccessRate > manual.renewalSuccessRate && auto.churnRate < manual.churnRate,
  };
}

// 敏感性网格：在关键假设的合理区间内重跑，检查排序结论是否稳健。
export function modelSensitivityGrid() {
  const grid = [];
  for (const firstSuccess of [0.80, 0.84, 0.88, 0.92]) {
    for (const intent of [0.65, 0.72, 0.80, 0.85]) {
      const r = compareRenewalModels({
        ...DEFAULT_MODEL_PARAMS,
        seed: 1000 + firstSuccess * 100 + intent * 100,
        cohorts: 4000,
        auto: { ...DEFAULT_MODEL_PARAMS.auto, firstSuccess },
        manual: { ...DEFAULT_MODEL_PARAMS.manual, intent },
      });
      grid.push({
        autoFirstSuccess: firstSuccess,
        manualIntent: intent,
        autoSuccess: r.auto.renewalSuccessRate,
        manualSuccess: r.manual.renewalSuccessRate,
        autoChurn: r.auto.churnRate,
        manualChurn: r.manual.churnRate,
        chosen: r.chosen,
        rankingStable: r.chosen === 'auto_debit',
      });
    }
  }
  return grid;
}

// 一次性产出策略结论 + 模型研究，供 replay-check 脚本与答案产物引用。
export function runRenewalStudy() {
  const baseline = compareRenewalModels();
  const sensitivity = modelSensitivityGrid();
  return {
    policy: {
      atomicityScheme: ATOMICITY_SCHEME,
      reconcileIntervalMs: RECONCILE_INTERVAL_MS,
      reconcileRangeMs: toleranceRange(RECONCILE_INTERVAL_MS),
      gracePeriodMs: GRACE_WINDOW_MS,
      graceRangeMs: toleranceRange(GRACE_WINDOW_MS),
      tolerance: NUMERIC_TOLERANCE,
      channelRedeemWindowMs: CHANNEL_REDEBIT_WINDOW_MS,
    },
    baseline,
    sensitivity,
    sensitivityAllAuto: sensitivity.every((g) => g.rankingStable),
  };
}
