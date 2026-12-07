
// 税：价内价外、税率、四舍五入、跨期
export function split(amount, rate, { inclusive = false } = {}) {
  const cents = Math.round(amount * 100);
  if (inclusive) {
    const net = Math.round(cents / (1 + rate));
    return { net: net / 100, tax: (cents - net) / 100, gross: amount };
  }
  const tax = Math.round(cents * rate);
  return { net: amount, tax: tax / 100, gross: (cents + tax) / 100 };
}

// 多税率：一笔订单里不同商品税率不同，要分别算再汇总
export function mixed(items) {
  return items.reduce((acc, it) => {
    const r = split(it.amount, it.rate, { inclusive: it.inclusive });
    return { net: acc.net + r.net, tax: acc.tax + r.tax, gross: acc.gross + r.gross };
  }, { net: 0, tax: 0, gross: 0 });
}

// 缺省税率：没有配置的类目不能默认零税率，否则等于漏税
export function rateOf(category, table, { fallback = null } = {}) {
  const v = (table ?? {})[category];
  return v !== undefined ? { rate: v, source: "table" } : { rate: fallback, source: fallback === null ? "missing" : "fallback" };
}

// 期间：税额要归属到发生期，不能按开票期算
export function period(date) {
  return String(date ?? "").slice(0, 7);
}
