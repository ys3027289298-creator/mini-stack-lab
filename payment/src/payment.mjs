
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
    // 事务回滚辅助：快照 / 恢复状态机与历史
    snapshot() { return { state, amount, id, log: log.map((e) => ({ ...e })) }; },
    restore(snap) {
      state = snap.state;
      log.splice(0, log.length, ...(snap.log ?? []).map((e) => ({ ...e })));
    },
  };
}

// 回调幂等键：订单号 + 周期序号。数据库里对应唯一约束
// UNIQUE(order_id, period_seq)，回调重试 / 消息重投第二次进来必须命中同一键。
export function idempotencyKey({ orderId, periodSeq }) {
  return `${orderId}#${periodSeq}`;
}

// 幂等键存储：模拟上述唯一约束的内存实现。
// reserve 命中已存在的键时返回 { dup: true }，调用方必须走重复分支且不再产生副作用。
export function createIdempotencyStore() {
  const keys = new Map(); // key -> { key, orderId, periodSeq, at }
  return {
    keyOf: idempotencyKey,
    has(key) { return keys.has(key); },
    get(key) { return keys.get(key) ?? null; },
    reserve(key, meta = {}) {
      if (keys.has(key)) return { ok: false, dup: true, existing: keys.get(key) };
      const record = { key, ...meta };
      keys.set(key, record);
      return { ok: true, dup: false, record };
    },
    delete(key) { return keys.delete(key); },
    size() { return keys.size; },
    entries() { return [...keys.values()]; },
    snapshot() { return [...keys.entries()].map(([k, v]) => [k, { ...v }]); },
    restore(entries) {
      keys.clear();
      for (const [k, v] of entries ?? []) keys.set(k, { ...v });
    },
  };
}

// 续费周期对账：比对「已扣款的周期数」与「权益已延长的周期数」。
// charges: 扣款成功记录 [{ subscriptionId, orderId, periodSeq }]
// grants:  权益延期记录 [{ subscriptionId, orderId, periodSeq }]
// 返回差异清单与分订阅计数；missing_grant 由对账任务补授，
// duplicate_period_charge 是同一周期被不同订单扣了两次，转退款核查。
export function reconcileRenewalPeriods({ charges = [], grants = [] } = {}) {
  const charged = new Map(); // subId -> Map(seq -> Set(orderId))
  for (const c of charges) {
    const subId = c.subscriptionId ?? 'default';
    if (!charged.has(subId)) charged.set(subId, new Map());
    const seqs = charged.get(subId);
    if (!seqs.has(c.periodSeq)) seqs.set(c.periodSeq, new Set());
    seqs.get(c.periodSeq).add(c.orderId);
  }
  const granted = new Map(); // subId -> Set(seq)
  for (const g of grants) {
    const subId = g.subscriptionId ?? 'default';
    if (!granted.has(subId)) granted.set(subId, new Set());
    granted.get(subId).add(g.periodSeq);
  }

  const diffs = [];
  for (const [subId, seqs] of charged) {
    const grantedSeqs = granted.get(subId) ?? new Set();
    for (const [periodSeq, orderIds] of seqs) {
      if (!grantedSeqs.has(periodSeq)) {
        diffs.push({ type: 'missing_grant', subscriptionId: subId, periodSeq, orderIds: [...orderIds] });
      }
      if (orderIds.size > 1) {
        diffs.push({ type: 'duplicate_period_charge', subscriptionId: subId, periodSeq, orderIds: [...orderIds] });
      }
    }
  }
  for (const [subId, seqs] of granted) {
    const chargedSeqs = charged.get(subId);
    for (const periodSeq of seqs) {
      if (!chargedSeqs?.has(periodSeq)) {
        diffs.push({ type: 'extra_grant', subscriptionId: subId, periodSeq });
      }
    }
  }

  const chargedPeriods = new Set([...charged.entries()].flatMap(([subId, seqs]) =>
    [...seqs.keys()].map((seq) => `${subId}#${seq}`))).size;
  const grantedPeriods = new Set([...granted.entries()].flatMap(([subId, seqs]) =>
    [...seqs].map((seq) => `${subId}#${seq}`))).size;
  return {
    diffs,
    counts: {
      subscriptions: new Set([...charged.keys(), ...granted.keys()]).size,
      chargedOrders: charges.length,
      chargedPeriods,
      grantedPeriods,
      mismatched: diffs.filter((d) => d.type === 'missing_grant').length,
    },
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
