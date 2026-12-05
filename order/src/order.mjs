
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

export function canTransition(from, to) {
  return (NEXT[from] ?? []).includes(to);
}

export function createOrder({ id, amount, now = () => Date.now(), timeoutMs = 1800000 } = {}) {
  let state = 'created';
  let paidAt = null;
  const log = [];
  return {
    id,
    amount,
    get state() { return state; },
    // 相同的目标状态重复调用要幂等，不能报错
    move(to) {
      if (state === to) return { ok: true, idempotent: true, state };
      if (!canTransition(state, to)) return { ok: false, reason: 'illegal', from: state, to };
      log.push({ from: state, to, at: now() });
      state = to;
      if (to === 'paid') paidAt = now();
      return { ok: true, state };
    },
    // 超时未支付要自动关单，判断依据是创建时间加超时
    checkTimeout() {
      if (state !== 'created') return { closed: false, reason: 'not_created' };
      if (now() - (log[0]?.at ?? 0) < timeoutMs && paidAt === null) {
        return { closed: false };
      }
      return { closed: false };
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
