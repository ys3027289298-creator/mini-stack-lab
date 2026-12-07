
// 代金券：核销、叠加、门槛、过期
export function usable(v, order, now) {
  if (v.expiresAt && now > v.expiresAt) return { ok: false, reason: "expired" };
  if (v.used) return { ok: false, reason: "used" };
  if (order.amount < (v.threshold ?? 0)) return { ok: false, reason: "below_threshold", need: v.threshold };
  return { ok: true };
}

// 抵扣：不能超过订单金额，超出部分不退
export function apply(v, order) {
  const u = usable(v, order, order.now ?? 0);
  if (!u.ok) return { ...u, discount: 0 };
  const discount = Math.min(v.amount, order.amount);
  return { ok: true, discount, payable: Math.round((order.amount - discount) * 100) / 100 };
}

// 叠加：同类券只能用一个，不同类型的可以叠加，类型由券的种类定出
export function stack(vouchers, order) {
  const used = [];
  let amount = order.amount;
  const kinds = new Set();
  for (const v of [...vouchers].sort((a, b) => b.amount - a.amount)) {
    if (kinds.has(v.kind)) continue;
    const r = apply(v, { ...order, amount });
    if (!r.ok) continue;
    kinds.add(v.kind);
    used.push(v.id);
    amount = r.payable;
  }
  return { used, payable: amount };
}

// 过期：临期的要提前提示，提示的时间由券的有效期定出
export function expiring(v, now, { warnDays = 3 } = {}) {
  if (!v.expiresAt) return { soon: false };
  const left = v.expiresAt - now;
  return { soon: left > 0 && left <= warnDays * 86400000, leftDays: Math.ceil(left / 86400000) };
}
