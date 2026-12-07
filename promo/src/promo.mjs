
// 促销：门槛、叠加、互斥、最优组合
export function eligible(promo, order) {
  if (order.amount < (promo.threshold ?? 0)) return { ok: false, reason: "below_threshold" };
  if (promo.used) return { ok: false, reason: "used" };
  return { ok: true };
}

// 互斥：同一组里只能用一张，组由促销的 kind 定出
export function stack(promos) {
  const seen = new Set();
  const out = [];
  for (const p of promos) {
    if (p.kind && seen.has(p.kind)) continue;
    if (p.kind) seen.add(p.kind);
    out.push(p);
  }
  return out;
}

// 最优：在可用组合里挑减免最多的一组，数量不多时可以穷举
export function best(promos, amount) {
  let top = { discount: 0, pick: [] };
  const n = promos.length;
  for (let mask = 0; mask < (1 << n); mask++) {
    const pick = promos.filter((_, i) => mask & (1 << i));
    if (stack(pick).length !== pick.length) continue;
    if (pick.some((p) => !eligible(p, { amount }).ok)) continue;
    const discount = Math.min(amount, pick.reduce((a, p) => a + p.value, 0));
    if (discount > top.discount) top = { discount, pick: pick.map((p) => p.id) };
  }
  return top;
}
