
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

// ---------- 金额最小单位（分）版本 ----------
// 购物车按分算、优惠却在元上按比例算并中途取整，是总价差几毛的根因。
// 这里把比例优惠也放到分上：先乘完，再四舍五入取整，中间不再有任何取整。

// 四舍五入到整数分（金额恒为非负时等价 Math.round，负数也按远离 0 处理）
export function roundHalfUpCents(x) {
  if (!Number.isFinite(x)) return 0;
  return x >= 0 ? Math.floor(x + 0.5) : -Math.floor(-x + 0.5);
}

// 题目的式子：优惠额（分）= 原价（分）× 折扣率，算完取整。
// payRate 是支付比例：八折传 0.8，优惠率 = 1 - 0.8 = 0.2。
// 例：39.9 元 = 3990 分，3990 * 0.2 = 798 分 => 优惠 7.98 元，应付 31.92 元。
export function percentOffCents(priceCents, payRate) {
  return roundHalfUpCents(Math.trunc(priceCents) * (1 - payRate));
}

// 分单位优惠券，返回优惠额（整数分）且不超过订单金额：
//   reduce  { type: 'reduce', offCents: 500 }        固定减 5 元
//   percent { type: 'percent', value: 0.8 }           value 仍是支付比例（八折 = 0.8）
//           可带 maxOffCents 封顶（分）
export function discountCents(coupon, amountCents) {
  const amount = Math.max(0, Math.trunc(amountCents));
  if (!coupon || typeof coupon !== 'object') return 0;
  if (coupon.type === 'reduce') {
    const off = Math.trunc(coupon.offCents ?? coupon.valueCents ?? 0);
    return Math.min(amount, Math.max(0, off));
  }
  if (coupon.type === 'percent') {
    const payRate = coupon.payRate ?? coupon.value ?? 1;
    let off = percentOffCents(amount, payRate);
    const cap = coupon.maxOffCents ?? coupon.maxOff;
    if (cap !== undefined && cap !== null) off = Math.min(off, Math.trunc(cap));
    return Math.min(amount, Math.max(0, off));
  }
  return 0;
}

// 分单位适用判定：门槛只认 minAmountCents（分），有效期/范围/叠加规则与 applicable 一致
export function applicableCents(coupon, order) {
  if (coupon.expiredAt && order.now >= coupon.expiredAt) return { ok: false, reason: 'expired' };
  if (coupon.minAmountCents !== undefined && order.amountCents < coupon.minAmountCents) {
    return { ok: false, reason: 'below_min' };
  }
  if (coupon.scope && !coupon.scope.includes(order.scope)) return { ok: false, reason: 'scope' };
  if (coupon.stackable === false && (order.applied ?? []).length > 0) return { ok: false, reason: 'no_stack' };
  return { ok: true };
}

// 最优组合的分单位版本：枚举能叠加的组合取最大优惠，互斥组与不可叠加规则同 best。
// 枚举顺序固定、只在严格更优时替换，同一组券重放多少次结果都一样。
export function bestCents(coupons, order, { maxDepth = 6 } = {}) {
  const usable = coupons.filter((c) => applicableCents(c, order).ok);
  let bestOff = 0, bestSet = [], bestSteps = [];
  const n = Math.min(usable.length, maxDepth);
  for (let mask = 0; mask < (1 << n); mask++) {
    const picked = [];
    for (let i = 0; i < n; i++) if (mask & (1 << i)) picked.push(usable[i]);
    const groups = new Map();
    let clash = false;
    for (const p of picked) {
      if (!p.group) continue;
      if (groups.has(p.group)) { clash = true; break; }
      groups.set(p.group, p);
    }
    if (clash) continue;
    if (picked.length > 1 && picked.some((p) => p.stackable === false)) continue;
    // 逐张叠加，每一步都在整数分上计算，优惠累计不超过订单金额
    let remain = order.amountCents, off = 0;
    const steps = [];
    for (const p of picked) {
      const d = discountCents(p, remain);
      steps.push({ id: p.id, offCents: d });
      off += d;
      remain -= d;
    }
    if (off > bestOff) { bestOff = off; bestSet = picked.map((p) => p.id); bestSteps = steps; }
  }
  return { offCents: bestOff, ids: bestSet, steps: bestSteps };
}
