
// 报价单：行项合计、折扣、税、有效期
export function lineTotal(item) {
  const qty = Number(item.qty ?? 0);
  const price = Number(item.price ?? 0);
  // 单价和数量都按最小单位算，避免浮点累积
  return Math.round(qty * Math.round(price * 100));
}

export function subtotal(items) {
  return items.reduce((a, it) => a + lineTotal(it), 0);
}

// 折扣：按百分比，四舍五入到分；超过上限要审批
export function discount(cents, percent, { maxPercent = 30 } = {}) {
  const p = Math.max(0, Math.min(100, Number(percent) || 0));
  if (p > maxPercent) return { ok: false, reason: "over_limit", maxPercent };
  const off = Math.round(cents * p / 100);
  return { ok: true, off, net: cents - off };
}

// 税：价外加税，税率由商品类目定
export function withTax(cents, rate) {
  const t = Math.round(cents * (Number(rate) || 0));
  return { tax: t, total: cents + t };
}

// 有效期：报价超过有效期不能直接下单，要重新确认
export function valid(quote, now, { defaultDays = 30 } = {}) {
  const days = quote.validDays ?? defaultDays;
  const expiredAt = (quote.issuedAt ?? 0) + days * 86400000;
  return { ok: now <= expiredAt, expiredAt };
}
