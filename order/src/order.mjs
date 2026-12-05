
// 订单流转：状态机、可重入、超时关单、幂等
const NEXT = {
  created: ['paid', 'cancelled', 'closed'],
  paid: ['shipped', 'refunding'],
  shipped: ['received', 'refunding'],
  received: ['done'],
  refunding: ['refunded', 'paid'],
  refunded: [],
  done: [],
  cancelled: [],
  closed: [],
};

// 支付超时：从下单时刻起算。优惠券锁定时长必须与它对齐——
// 订单一旦因超时关闭，券锁也必须同时释放，否则会出现「单关了、券还占着」。
export const DEFAULT_PAYMENT_TIMEOUT_MS = 1800000;

export function canTransition(from, to) {
  return (NEXT[from] ?? []).includes(to);
}

export function createOrder({ id, amount, now = () => Date.now(), timeoutMs = DEFAULT_PAYMENT_TIMEOUT_MS } = {}) {
  let state = 'created';
  const createdAt = now();
  const log = [];
  return {
    id,
    amount,
    timeoutMs,
    get createdAt() { return createdAt; },
    get state() { return state; },
    // 相同的目标状态重复调用要幂等，不能报错
    move(to) {
      if (state === to) return { ok: true, idempotent: true, state };
      if (!canTransition(state, to)) return { ok: false, reason: 'illegal', from: state, to };
      log.push({ from: state, to, at: now() });
      state = to;
      return { ok: true, state };
    },
    // 超时未支付要自动关单，判断依据是创建时间加超时。
    // 关单是真实的状态流转（created -> closed），券锁的释放应由这次关单触发。
    checkTimeout() {
      if (state !== 'created') return { closed: false, reason: 'not_created', state };
      const deadline = createdAt + timeoutMs;
      const at = now();
      if (at < deadline) return { closed: false, deadline, remainingMs: deadline - at };
      const r = this.move('closed');
      return { closed: r.ok, reason: r.ok ? 'timeout' : r.reason, state, deadline };
    },
    history() { return [...log]; },
  };
}

// 幂等：同一个请求 id 只处理一次
export function createIdempotency() {
  const seen = new Map();
  return {
    once(key, fn) {
      if (seen.has(key)) return { ok: true, replay: true, value: seen.get(key) };
      const v = fn();
      seen.set(key, v);
      return { ok: true, replay: false, value: v };
    },
    get size() { return seen.size; },
  };
}
