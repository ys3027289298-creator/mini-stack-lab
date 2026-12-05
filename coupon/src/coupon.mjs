
// 优惠券：适用判定、叠加规则、最优组合、互斥、核销（锁定 -> 已用 / 已释放）
export function applicable(coupon, order) {
  // 已被锁定或已核销的券一律不可用：锁定期间它属于那一单，
  // 状态不是 available 就查不到可用券，并发下第二单只能落空。
  if (coupon.state && coupon.state !== 'available') return { ok: false, reason: 'not_available', state: coupon.state };
  if (coupon.expiredAt && order.now >= coupon.expiredAt) return { ok: false, reason: 'expired' };
  if (coupon.minAmount !== undefined && order.amount < coupon.minAmount) return { ok: false, reason: 'below_min' };
  if (coupon.scope && !coupon.scope.includes(order.scope)) return { ok: false, reason: 'scope' };
  if (coupon.stackable === false && (order.applied ?? []).length > 0) return { ok: false, reason: 'no_stack' };
  return { ok: true };
}

// 折扣计算：满减按固定额、折扣按比例、封顶不能超过面额
export function discount(coupon, amount) {
  if (coupon.type === 'reduce') return Math.min(amount, coupon.value);
  if (coupon.type === 'percent') {
    // 按分取整：100*(1-0.8) 在浮点里是 19.999999999999996
    const d = Math.round(amount * (1 - coupon.value) * 100) / 100;
    return Math.min(d, coupon.maxOff ?? d);
  }
  return 0;
}

// 最优组合：枚举能叠加的组合取最大优惠；互斥的组不能同时用
export function best(coupons, order, { maxDepth = 6 } = {}) {
  const usable = coupons.filter((c) => applicable(c, order).ok);
  let bestOff = 0, bestSet = [];
  const n = Math.min(usable.length, maxDepth);
  for (let mask = 0; mask < (1 << n); mask++) {
    const picked = [];
    for (let i = 0; i < n; i++) if (mask & (1 << i)) picked.push(usable[i]);
    // 互斥检查
    const groups = new Map();
    let clash = false;
    for (const p of picked) {
      if (!p.group) continue;
      if (groups.has(p.group)) { clash = true; break; }
      groups.set(p.group, p);
    }
    if (clash) continue;
    // 任一张不允许叠加就不能组合，只能单用
    if (picked.length > 1 && picked.some((p) => p.stackable === false)) continue;
    // 逐个叠加，但不能超过订单金额
    let remain = order.amount, off = 0;
    for (const p of picked) {
      const d = discount(p, remain);
      off += d; remain -= d;
    }
    if (off > bestOff) { bestOff = off; bestSet = picked.map((p) => p.id); }
  }
  return { off: bestOff, ids: bestSet };
}

// 分摊：多张券一起用时，退某一项商品要按比例退券额
export function allocate(off, items) {
  const total = items.reduce((a, x) => a + x.amount, 0);
  if (total <= 0) return items.map((x) => ({ ...x, share: 0 }));
  return items.map((x) => ({ ...x, share: Math.round((x.amount / total) * off * 100) / 100 }));
}

// ===== 核销：下单即锁定，支付回调置已用，超时/关单释放 =====
//
// 券状态机：
//   available --lock(下单)--> locked --confirm(支付)--> redeemed
//   locked --release(关单/超时)--> available
//   redeemed --refund(补偿券)--> available；活动券退款则保持 redeemed
// 锁带过期时间；超时释放与订单支付超时对齐（同一时刻到期），
// 因此「单关了、券还锁着」不存在。

// 锁定时长 = 订单支付超时。依据：支付超时之后订单就关闭了，
// 订单的生命周期就是这张券被占用的最长合法时长。
export function lockTtlForPaymentTimeout(paymentTimeoutMs) {
  if (!Number.isFinite(paymentTimeoutMs) || paymentTimeoutMs <= 0) return null;
  return Math.round(paymentTimeoutMs);
}

// 发放场景决定退款时是否退回券：
//   活动券（promo）：平台补贴的活动券通常不退，退款时视为已核销（不退回），
//                   避免「下单-退款」套取下一单优惠。
//   补偿券（compensation）：因事故/售后发给用户的补偿，退款应退回，用户仍可再用。
// 未标明场景时按活动券的保守口径（不退），并要求入场时显式声明。
export const REFUND_POLICY = Object.freeze({
  promo: { refundable: false, onRefund: 'redeemed', why: '活动券通常不退，防下单-退款套利' },
  compensation: { refundable: true, onRefund: 'available', why: '补偿券应退回，用户可再用一次' },
});

export const DEFAULT_ISSUE_SCENARIO = 'promo';

export function refundPolicyFor(scenario = DEFAULT_ISSUE_SCENARIO) {
  return REFUND_POLICY[scenario] ?? REFUND_POLICY[DEFAULT_ISSUE_SCENARIO];
}

// 单张券的核销记录：状态 + 归属订单 + 锁到期时间 + 事件日志。
// 所有迁移在调用方的事务里原子执行（本模块只提供判定与迁移，不做 I/O）。
export function createRedemption(coupon, { now = () => Date.now() } = {}) {
  let state = coupon.state ?? 'available';
  let lockedBy = null;
  let lockExpiresAt = null;
  const log = [];
  const record = (from, to, why) => log.push({ from, to, why, at: now(), orderId: lockedBy });

  return {
    id: coupon.id,
    get state() { return state; },
    get lockedBy() { return lockedBy; },
    get lockExpiresAt() { return lockExpiresAt; },
    // 下单即锁：只允许 available 的券进入锁定，且锁定必须在订单创建同一事务内。
    lock({ orderId, expiresAt }) {
      // 同一订单重放（下单请求重试）幂等命中，不重复扣券
      if (state === 'locked' && lockedBy === orderId) return { ok: true, idempotent: true, state, expiresAt: lockExpiresAt };
      if (state === 'locked') return { ok: false, reason: 'already_locked', lockedBy };
      if (state !== 'available') return { ok: false, reason: 'not_available', state };
      const prev = state;
      state = 'locked'; lockedBy = orderId; lockExpiresAt = expiresAt;
      record(prev, 'locked', 'order_placed');
      return { ok: true, state, expiresAt };
    },
    // 支付回调：锁定的券置为已用（唯一一次真正核销）。
    confirm(orderId) {
      if (state === 'redeemed') return { ok: true, idempotent: true, state };
      if (state !== 'locked') return { ok: false, reason: 'not_locked', state };
      if (lockedBy !== orderId) return { ok: false, reason: 'other_order', lockedBy };
      record(state, 'redeemed', 'paid');
      state = 'redeemed'; lockExpiresAt = null;
      return { ok: true, state };
    },
    // 关单/取消/超时：锁还回可用池，仅当锁属于这一单。
    release({ orderId, why = 'order_closed' } = {}) {
      if (state !== 'locked') return { ok: false, reason: 'not_locked', state };
      if (orderId !== undefined && lockedBy !== orderId) return { ok: false, reason: 'other_order', lockedBy };
      record(state, 'available', why);
      state = 'available'; lockedBy = null; lockExpiresAt = null;
      return { ok: true, state };
    },
    // 锁是否已到期（到期由订单的 checkTimeout 关单触发释放，也可由清扫任务兜底）。
    lockExpired(current = now()) {
      return state === 'locked' && lockExpiresAt !== null && current >= lockExpiresAt;
    },
    // 超时兜底：只对已到期且归属订单已关闭的锁释放，避免把支付回调途中的锁放掉。
    sweepExpired(current = now(), { closedOrderId } = {}) {
      if (!this.lockExpired(current)) return { released: false, reason: 'not_expired', state };
      if (closedOrderId !== undefined && lockedBy !== closedOrderId) {
        return { released: false, reason: 'order_live', lockedBy };
      }
      return { released: true, ...this.release({ orderId: lockedBy, why: 'lock_timeout' }) };
    },
    // 退款：按发放场景决定是否退回券。
    //   promo        -> 保持 redeemed（不退）
    //   compensation -> 退回 available（退）
    refund({ scenario = coupon.issueScenario ?? DEFAULT_ISSUE_SCENARIO } = {}) {
      if (state !== 'redeemed') return { ok: false, reason: 'not_redeemed', state };
      const policy = refundPolicyFor(scenario);
      if (!policy.refundable) return { ok: true, returned: false, state, policy: scenario };
      const prev = state;
      state = 'available'; lockedBy = null;
      record(prev, 'available', 'refunded');
      return { ok: true, returned: true, state, policy: scenario };
    },
    history() { return [...log]; },
  };
}

