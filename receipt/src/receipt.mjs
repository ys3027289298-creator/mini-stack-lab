
// 收据：编号、条目、合计、重打
export function number(prefix, seq, date) {
  const d = String(date ?? "").replace(/-/g, "");
  return `${prefix}-${d}-${String(seq).padStart(5, "0")}`;
}

// 条目：数量乘单价要按分算，避免浮点累积
export function lines(items) {
  return items.map((it) => ({
    ...it,
    cents: Math.round((it.qty ?? 1) * Math.round(it.price * 100)),
  }));
}

export function total(items) {
  return { cents: lines(items).reduce((a, l) => a + l.cents, 0) };
}

// 重打：重打的收据要有标记，不能和原件长得一样，否则会被当成两笔
export function reprint(original, { copy = true } = {}) {
  return { ...original, number: original.number, reprint: true, copy, at: original.at };
}
