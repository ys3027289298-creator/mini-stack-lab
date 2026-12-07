
// 按比例：日折算、阶梯、退款、进位
export function daily(amount, from, to) {
  const days = Math.max(0, Math.round((to - from) / 86400000));
  return { days, amount: Math.round(amount / 30 * days * 100) / 100 };
}

// 阶梯：用量跨档时不能整单按最高档算，要分段累加
export function tiered(usage, tiers) {
  let left = usage, last = 0, total = 0;
  for (const t of [...tiers].sort((a, b) => a.upTo - b.upTo)) {
    const span = Math.min(left, t.upTo - last);
    if (span <= 0) break;
    total += span * t.price;
    left -= span;
    last = t.upTo;
    if (left <= 0) break;
  }
  return { total: Math.round(total * 100) / 100, left };
}

// 退款：按未使用天数退，已使用部分不退
export function refund(amount, usedDays, totalDays) {
  const left = Math.max(0, totalDays - usedDays);
  return { refund: Math.round(amount * left / Math.max(1, totalDays) * 100) / 100, leftDays: left };
}

// 进位：折算出来的金额要往上取整到分，否则公司长期吃亏
export function ceilCents(amount) {
  return Math.ceil(amount * 100) / 100;
}
