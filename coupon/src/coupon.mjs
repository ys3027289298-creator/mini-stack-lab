
// 优惠券：适用判定、叠加规则、最优组合、互斥
export function applicable(coupon, order) {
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
