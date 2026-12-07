
// 代金券：核销、叠加、门槛、过期
//
// 叠加的减免必须先合并后取小：取小若落在每张券上，合并后的面额不再受订单金额
// 约束，会把“合并后超过订单金额”的部分也减掉；事故单平均多减 30 元。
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

// 互斥：同类券只能用一个（kind），不同类但同 campaignId 的也只能用一个
export function conflictReason(a, b) {
  if (a?.campaignId != null && b?.campaignId != null && a.campaignId === b.campaignId) return 'same_campaign';
  if (a?.kind != null && b?.kind != null && a.kind === b.kind) return 'same_kind';
  return null;
}

// 叠加：先筛可用，再合并面额，最后只取小一次
export function stack(vouchers, order) {
  const used = [];
  const kinds = new Set();
  const campaigns = new Set();
  const picked = [];
  for (const v of [...vouchers].sort((a, b) => b.amount - a.amount)) {
    if (v.kind && kinds.has(v.kind)) continue;
    if (v.campaignId != null && campaigns.has(v.campaignId)) continue;
    const r = usable(v, order, order.now ?? 0);
    if (!r.ok) continue;
    if (v.kind) kinds.add(v.kind);
    if (v.campaignId != null) campaigns.add(v.campaignId);
    used.push(v.id);
    picked.push(v);
  }
  const face = picked.reduce((a, v) => a + v.amount, 0);
  const discount = Math.min(order.amount, face);
  return { used, discount, payable: Math.round((order.amount - discount) * 100) / 100, face };
}

// 过期：临期的要提前提示，提示的时间由券的有效期定出
export function expiring(v, now, { warnDays = 3 } = {}) {
  if (!v.expiresAt) return { soon: false };
  const left = v.expiresAt - now;
  return { soon: left > 0 && left <= warnDays * 86400000, leftDays: Math.ceil(left / 86400000) };
}
