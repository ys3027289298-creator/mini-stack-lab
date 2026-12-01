
// 支付：状态机、回调验签、对账、幂等
const STATES = ['created', 'paid', 'refunding', 'refunded', 'failed'];
const TRANSITIONS = {
  created: ['paid', 'failed'],
  paid: ['refunding'],
  refunding: ['refunded', 'paid'],
  refunded: [],
  failed: [],
};

export function createOrder({ id, amount }) {
  let state = 'created';
  const log = [];
  return {
    id,
    get state() { return state; },
    get amount() { return amount; },
    // 状态只能按允许的边转移，跳步要拒绝
    transition(next, reason) {
      if (!STATES.includes(next)) return { ok: false, reason: 'unknown_state' };
      if (!TRANSITIONS[state].includes(next)) return { ok: false, reason: 'illegal', from: state, to: next };
      log.push({ from: state, to: next, reason, at: log.length });
      state = next;
      return { ok: true, state };
    },
    history() { return [...log]; },
  };
}

// 回调验签：金额与订单号都要对得上，防篡改
export function verifyCallback(order, payload, verifySign) {
  if (!verifySign(payload)) return { ok: false, reason: 'bad_signature' };
  if (payload.orderId !== order.id) return { ok: false, reason: 'order_mismatch' };
  if (payload.amount !== order.amount) return { ok: false, reason: 'amount_mismatch' };
  return { ok: true };
}

// 对账：本地单与渠道单比对，只报差异
export function reconcile(local, remote) {
  const diffs = [];
  const byId = new Map(remote.map((r) => [r.id, r]));
  for (const l of local) {
    const r = byId.get(l.id);
    if (!r) { diffs.push({ id: l.id, type: 'missing_remote' }); continue; }
    if (r.amount !== l.amount) diffs.push({ id: l.id, type: 'amount', local: l.amount, remote: r.amount });
    if (r.state !== l.state) diffs.push({ id: l.id, type: 'state', local: l.state, remote: r.state });
    byId.delete(l.id);
  }
  for (const r of byId.values()) diffs.push({ id: r.id, type: 'missing_local' });
  return diffs;
}
