
// 促销：门槛、叠加、互斥、最优组合
//
// 优惠券超发复盘后的两条口径同步到这里：
// 1. 互斥键不只看 kind：不同 kind 但共享 campaignId 的促销同样互斥。
// 2. 减免先合并面额，再与订单金额取小一次；不逐张取小后相加。
export function conflictReason(a, b) {
  if (a?.campaignId != null && b?.campaignId != null && a.campaignId === b.campaignId) return 'same_campaign';
  if (a?.kind != null && b?.kind != null && a.kind === b.kind) return 'same_kind';
  return null;
}

export function eligible(promo, order) {
  if (order.amount < (promo.threshold ?? 0)) return { ok: false, reason: "below_threshold" };
  if (promo.used) return { ok: false, reason: "used" };
  return { ok: true };
}

// 互斥：同一组里只能用一张，组由促销的 kind 与活动编号共同定出
export function stack(promos) {
  const seen = new Set();
  const out = [];
  for (const p of promos) {
    const keys = [];
    if (p.kind) keys.push(`kind:${p.kind}`);
    if (p.campaignId != null) keys.push(`campaign:${p.campaignId}`);
    if (keys.some((k) => seen.has(k))) continue;
    for (const k of keys) seen.add(k);
    out.push(p);
  }
  return out;
}

// 合并面额后统一取小一次：跨类不同活动可以叠加，合计不超过订单金额
export function combineAmount(promos, amount) {
  const face = promos.reduce((a, p) => a + p.value, 0);
  return Math.min(amount, Math.round(face * 100) / 100);
}

// 最优：在可用组合里挑减免最多的一组，数量不多时可以穷举
export function best(promos, amount) {
  let top = { discount: 0, pick: [] };
  const n = promos.length;
  for (let mask = 0; mask < (1 << n); mask++) {
    const pick = promos.filter((_, i) => mask & (1 << i));
    if (stack(pick).length !== pick.length) continue;
    if (pick.some((p) => !eligible(p, { amount }).ok)) continue;
    // 合并之后再取小，是唯一一次取小
    const discount = combineAmount(pick, amount);
    if (discount > top.discount) top = { discount, pick: pick.map((p) => p.id) };
  }
  return top;
}
