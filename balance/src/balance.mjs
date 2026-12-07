
// 余额：可用、冻结、统一释放、带符号流水、一致性
//
// 恒等式：available = total - frozen，任何一次写入之后都必须成立。
// 冻结的释放只有一处：release(account, orderId, ok)。入参是订单号和成败，
// 内部先退回再解冻还是先解冻再退回由这一处决定，调用方不再关心顺序。

const EPS = 0.005;

// 可用 = 总额 - 冻结。负值只在历史脏数据下出现，此时 ok 为 false，供上层告警而不是静默吞掉
export function available(account) {
  const value = (account.total ?? 0) - (account.frozen ?? 0);
  return { value: Math.max(0, value), ok: value >= 0, raw: value };
}

// 三数同显，可用排第一：用户先关心能提多少，再关心为什么提不出
export function display(account) {
  const total = account.total ?? 0;
  const frozen = account.frozen ?? 0;
  return [
    { key: "available", label: "可用", value: Math.max(0, total - frozen) },
    { key: "frozen", label: "冻结", value: frozen },
    { key: "total", label: "总额", value: total },
  ];
}

// 下单冻结：冻结不能超过可用，按订单号记账
export function freeze(account, amount, orderId) {
  if (amount <= 0) return { ok: false, reason: "bad_amount" };
  if (available(account).value < amount) return { ok: false, reason: "not_enough" };
  const holds = { ...(account.holds ?? {}) };
  if (orderId != null) {
    const prev = holds[orderId];
    if (prev) {
      return prev.amount === amount
        ? { ok: true, replay: true, account }
        : { ok: false, reason: "order_conflict" };
    }
    holds[orderId] = { amount, state: null };
  }
  return { ok: true, account: { ...account, frozen: (account.frozen ?? 0) + amount, holds } };
}

// 统一释放：ok=true 结算扣减，ok=false 解冻回可用。
// 同一种处理重放两次结果相同；成败相反的回调视为冲突，账户保持原样。
export function release(account, orderId, ok) {
  const holds = account.holds ?? {};
  const h = holds[orderId];
  if (!h) return { ok: false, reason: "unknown_order" };
  if (h.state !== null) {
    if (h.state === ok) return { ok: true, replay: true, account };
    return { ok: false, reason: "conflict", settled: h.state };
  }
  const frozen = account.frozen ?? 0;
  const total = account.total ?? 0;
  if (frozen < h.amount) return { ok: false, reason: "insufficient_frozen" };
  const next = ok
    ? { ...account, frozen: frozen - h.amount, total: total - h.amount }
    : { ...account, frozen: frozen - h.amount, total };
  const after = { available: next.total - next.frozen, frozen: next.frozen, total: next.total };
  if (after.available < 0 || after.frozen < 0 || after.total < 0) {
    return { ok: false, reason: "negative_balance" };
  }
  const nholds = { ...holds, [orderId]: { ...h, state: ok } };
  return { ok: true, account: { ...next, holds: nholds }, replay: false };
}

// 兼容旧接口：settle 理解为对某个冻结额的释放，但没有订单号时无法幂等
export function settle(account, amount, paid) {
  const frozen = account.frozen ?? 0;
  if (frozen < amount) return { ok: false, reason: "insufficient_frozen" };
  const total = account.total ?? 0;
  if (!paid) return { ok: true, account: { ...account, frozen: frozen - amount } };
  return { ok: true, account: { ...account, frozen: frozen - amount, total: total - amount } };
}

// 一致：总额与冻结分别等于各自桶里所有流水的代数和（负向流水要参与相减）
export function consistent(account, flows) {
  if (typeof flows === "number") {
    // 兼容旧调用：只给一个总额校验值，按单项比较
    const total = account.total ?? 0;
    return { ok: Math.abs(total - flows) < EPS, diff: total - flows };
  }
  const list = flows ?? [];
  const sum = (bucket) => list.filter((f) => f.bucket === bucket).reduce((a, f) => a + f.amount, 0);
  const total = account.total ?? 0;
  const frozen = account.frozen ?? 0;
  const totalFlows = sum("total");
  const frozenFlows = sum("frozen");
  const totalDiff = total - totalFlows;
  const frozenDiff = frozen - frozenFlows;
  return {
    ok: Math.abs(totalDiff) < EPS && Math.abs(frozenDiff) < EPS,
    diff: totalDiff,
    total: { flows: totalFlows, actual: total, diff: totalDiff },
    frozen: { flows: frozenFlows, actual: frozen, diff: frozenDiff },
  };
}
