// 券与订单的编排：下单即锁定、支付置已用、关单/超时释放、退款按场景处理。
//
// 生产的语义映射（本模块用单进程内存存储演示同样的语义）：
//   1. 下单是局部事务：同一次提交里 创建订单(created) + 券 available->locked。
//      锁失败则整笔下单回滚，不存在「有单无券」或「有券无单」的半成品。
//   2. 支付回调：订单 created->paid，同一事务里 券 locked->redeemed。
//   3. 关单（超时/取消）：订单 created->closed，同一事务里 券 locked->available。
//      券锁的 expiresAt 与订单支付超时是同一个时刻，所以关单和释放同时发生；
//      清扫任务只兜底「已到期且订单已关闭」的锁。
//   4. 退款：已核销的券按发放场景决定是否退回（活动券不退，补偿券退）。
//
// 不变量：
//   - 任一时刻，一张券至多被一单锁定；锁定的券对其它单不可见（查不到可用券）。
//   - 同一串并发下单重放两次，核销次数完全相同（不依赖处理时刻，只依赖输入与状态）。
//   - 锁不会比订单活得更久：券锁 expiresAt <= 订单关单时刻。

import { createOrder, DEFAULT_PAYMENT_TIMEOUT_MS } from '../../order/src/order.mjs';
import {
  applicable,
  discount,
  createRedemption,
  lockTtlForPaymentTimeout,
  refundPolicyFor,
  DEFAULT_ISSUE_SCENARIO,
} from './coupon.mjs';

// 每人限用张数：题面规则「每人限用一张」，按发券批次计。
export const DEFAULT_MAX_PER_USER = 1;

// 锁定时机（结论一）：下单即锁。
// 对照三种做法，按「超发风险、体验」两项排序：
//   下单锁定：超发=0（锁是原子的、其余单查不到可用券）；体验代价=未支付期间券被占用（靠锁超时释放）。
//   支付时原子扣减：超发=0；但校验通过到扣减之间的失败会让用户白填一遍信息，体验代价更高。
//   支付时才校验（现状，反例）：校验不等于扣减，并发下同一张券可通过多次，超发风险最高。
// 按两项字典序排序：超发风险优先（0 者优先），再比体验 -> 下单锁定胜出。
export const LOCK_POLICY = Object.freeze({
  id: 'lock-on-checkout',
  lockAt: 'order_created',
  alternatives: Object.freeze({
    lock_on_checkout: { oversellRisk: 0, uxCost: 'low', needsExpiryRelease: true },
    atomic_deduct_on_pay: { oversellRisk: 0, uxCost: 'high', needsExpiryRelease: false },
    validate_only_on_pay: { oversellRisk: 1, uxCost: 'low', needsExpiryRelease: false },
  }),
  rankBy: ['oversellRisk', 'uxCost'],
});

// 两成误差口径：结论数值与参考值的容差。
export const NUMERIC_TOLERANCE = 0.2;

export function withinTolerance(value, reference, tolerance = NUMERIC_TOLERANCE) {
  if (!Number.isFinite(value) || !Number.isFinite(reference) || reference === 0) return false;
  return Math.abs(value - reference) <= reference * tolerance + 1e-9;
}

export function toleranceRange(reference, tolerance = NUMERIC_TOLERANCE) {
  return [Math.round(reference * (1 - tolerance)), Math.round(reference * (1 + tolerance))];
}

export function createCouponBook({ now = () => Date.now(), paymentTimeoutMs = DEFAULT_PAYMENT_TIMEOUT_MS } = {}) {
  const couponRecords = new Map(); // couponId -> 原始券定义
  const redemptions = new Map();   // couponId -> createRedemption
  const orders = new Map();        // orderId -> 订单 + 绑定的券
  const events = [];               // 审计流水

  // 发券：记录发放场景（promo / compensation），退款规则由它决定。
  function issue(coupon) {
    const c = { ...coupon, issueScenario: coupon.issueScenario ?? DEFAULT_ISSUE_SCENARIO };
    couponRecords.set(c.id, c);
    redemptions.set(c.id, createRedemption(c, { now }));
    events.push({ type: 'issued', couponId: c.id, userId: c.userId, scenario: c.issueScenario, at: now() });
    return redemptions.get(c.id);
  }

  function couponOf(couponId) {
    const r = redemptions.get(couponId);
    return r ? { coupon: couponRecords.get(couponId), redemption: r } : null;
  }

  // 券是否可用：状态 + 场景规则（过期/门槛/范围/叠加）。
  function usable(couponId, order) {
    const hit = couponOf(couponId);
    if (!hit) return { ok: false, reason: 'not_found' };
    if (!applicable({ ...hit.coupon, state: hit.redemption.state }, order).ok) {
      return { ok: false, ...applicable({ ...hit.coupon, state: hit.redemption.state }, order) };
    }
    return { ok: true, coupon: hit.coupon, redemption: hit.redemption };
  }

  // 每人限用一张：同一用户在同一批次里，已锁/已用的券数达到上限就拒。
  function userLimitReached({ userId, batchId, maxPerUser = DEFAULT_MAX_PER_USER }) {
    let used = 0;
    for (const [id, r] of redemptions) {
      const c = couponRecords.get(id);
      if (!c.batchId || c.batchId !== batchId || c.userId !== userId) continue;
      if (r.state === 'locked' || r.state === 'redeemed') used += 1;
    }
    return used >= maxPerUser ? { reached: true, used } : { reached: false, used };
  }

  // 下单 + 锁券。券不满足则整个下单失败，不留订单。
  function checkout({ orderId, userId, amount, couponId, scope, maxPerUser = DEFAULT_MAX_PER_USER }) {
    if (!couponId) {
      // 无券下单：正常创建，不需要锁
      if (!orders.has(orderId)) orders.set(orderId, { order: createOrder({ id: orderId, amount, now, timeoutMs: paymentTimeoutMs }), couponId: null });
      return { ok: true, orderId, order: orders.get(orderId).order };
    }
    const hit = usable(couponId, { amount, scope, now: now(), applied: [] });
    // 同一订单重放（下单请求重试）：订单已存在且绑同一券，先于可用性判定返回幂等。
    // 此时券正被这一单锁着，对其它单不可用，但重放必须成功。
    const existing = orders.get(orderId);
    if (existing) {
      if (existing.couponId === couponId) return { ok: true, idempotent: true, orderId, order: existing.order };
      return { ok: false, reason: 'order_conflict', orderId };
    }
    if (!hit.ok) return { ok: false, reason: hit.reason, orderId };
    // 每人限用一张：按批次计，已锁/已用的都占名额（锁即占用，不当事后才扣）。
    if (hit.coupon.batchId) {
      const lim = userLimitReached({ userId, batchId: hit.coupon.batchId, maxPerUser });
      if (lim.reached) return { ok: false, reason: 'user_limit', orderId, used: lim.used };
    }
    // 事务：先建订单，再锁券；锁失败则丢弃订单。
    const order = createOrder({ id: orderId, amount, now, timeoutMs: paymentTimeoutMs });
    const lock = hit.redemption.lock({ orderId, expiresAt: order.createdAt + paymentTimeoutMs });
    if (!lock.ok) return { ok: false, reason: lock.reason, orderId, lockedBy: lock.lockedBy };
    orders.set(orderId, { order, couponId });
    const off = discount(hit.coupon, amount);
    events.push({ type: 'checkout', orderId, couponId, off, userId, at: now() });
    return { ok: true, orderId, order, off, couponId, lockExpiresAt: lock.expiresAt };
  }

  // 支付回调：订单 paid + 券 redeemed，同一事务。
  function pay({ orderId }) {
    const rec = orders.get(orderId);
    if (!rec) return { ok: false, reason: 'order_not_found' };
    const m = rec.order.move('paid');
    if (!m.ok) return { ok: false, reason: m.reason, from: m.from, to: m.to };
    if (!rec.couponId) return { ok: true, orderId, idempotent: !!m.idempotent };
    const confirm = redemptions.get(rec.couponId).confirm(orderId);
    // 已用状态是幂等的；若券状态异常（例如锁被提前释放），不能把支付也回滚成失败，
    // 但必须记录告警，由对账修复。这里返回显式的 needReconcile 标记。
    if (!confirm.ok) {
      events.push({ type: 'anomaly', orderId, couponId: rec.couponId, reason: confirm.reason, at: now() });
      return { ok: true, orderId, idempotent: !!m.idempotent, needReconcile: true, coupon: confirm };
    }
    events.push({ type: 'redeemed', orderId, couponId: rec.couponId, at: now() });
    return { ok: true, orderId, idempotent: !!m.idempotent, couponState: confirm.state };
  }

  // 关单：订单 closed + 券锁释放，同一事务。超时关单也走这里。
  function close({ orderId, why = 'cancelled' }) {
    const rec = orders.get(orderId);
    if (!rec) return { ok: false, reason: 'order_not_found' };
    const m = rec.order.move('closed');
    if (!m.ok) return { ok: false, reason: m.reason, from: m.from, to: m.to };
    if (rec.couponId) {
      const r = redemptions.get(rec.couponId).release({ orderId, why });
      if (r.ok) events.push({ type: 'released', orderId, couponId: rec.couponId, why, at: now() });
    }
    return { ok: true, orderId, couponState: rec.couponId ? redemptions.get(rec.couponId).state : null };
  }

  // 超时扫描：订单到点自动关单，并释放券锁。返回本次关掉的订单。
  function sweepTimeouts() {
    const closed = [];
    for (const [orderId, rec] of orders) {
      if (rec.order.state !== 'created') continue;
      const t = rec.order.checkTimeout();
      if (!t.closed) continue;
      if (rec.couponId) {
        const r = redemptions.get(rec.couponId).release({ orderId, why: 'lock_timeout' });
        if (r.ok) events.push({ type: 'released', orderId, couponId: rec.couponId, why: 'lock_timeout', at: now() });
      }
      closed.push(orderId);
    }
    return { closed };
  }

  // 退款：订单退款后，按券的发放场景决定是否退回券。
  // 订单状态机 paid -> refunding -> refunded；券的状态迁移与订单退款在同一事务里。
  function refund({ orderId, scenario } = {}) {
    const rec = orders.get(orderId);
    if (!rec) return { ok: false, reason: 'order_not_found' };
    if (rec.order.state === 'paid') {
      const toRefunding = rec.order.move('refunding');
      if (!toRefunding.ok) return { ok: false, reason: toRefunding.reason, from: toRefunding.from, to: toRefunding.to };
    }
    const m = rec.order.move('refunded');
    if (!m.ok) return { ok: false, reason: m.reason, from: m.from, to: m.to };
    if (!rec.couponId) return { ok: true, orderId, couponReturned: false, reason: 'no_coupon' };
    const red = redemptions.get(rec.couponId);
    const usedScenario = scenario ?? couponRecords.get(rec.couponId).issueScenario;
    const policy = refundPolicyFor(usedScenario);
    const r = red.refund({ scenario: usedScenario });
    events.push({
      type: r.returned ? 'coupon_returned' : 'coupon_kept',
      orderId, couponId: rec.couponId, scenario: usedScenario, at: now(),
    });
    return { ok: true, orderId, couponReturned: r.returned, couponState: red.state, scenario: usedScenario };
  }

  // 只读视图：核销次数 = 真正支付成功的单数（不是校验通过次数，也不是锁定次数）。
  function redemptionCount() {
    let n = 0;
    for (const r of redemptions.values()) if (r.state === 'redeemed' && r.history().some((e) => e.to === 'redeemed' && e.why === 'paid')) n += 1;
    return n;
  }

  return {
    issue,
    usable,
    checkout,
    pay,
    close,
    sweepTimeouts,
    refund,
    redemptionCount,
    couponState: (id) => redemptions.get(id)?.state ?? null,
    orderOf: (id) => orders.get(id)?.order ?? null,
    events: () => [...events],
    get paymentTimeoutMs() { return paymentTimeoutMs; },
  };
}

// 结论数值（供 artifacts/答案引用）：
export const COUPON_POLICY = Object.freeze({
  lockAt: 'order_created',
  lockTtlMs: DEFAULT_PAYMENT_TIMEOUT_MS,
  refundRule: Object.freeze({ promo: 'not_returned', compensation: 'returned' }),
});

export { DEFAULT_PAYMENT_TIMEOUT_MS, lockTtlForPaymentTimeout };
