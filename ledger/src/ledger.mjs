
// 总账：借贷平衡、分录、余额、试算
export function entry(lines) {
  const debit = lines.filter((l) => l.side === "debit").reduce((a, l) => a + Math.round(l.amount * 100), 0);
  const credit = lines.filter((l) => l.side === "credit").reduce((a, l) => a + Math.round(l.amount * 100), 0);
  return { ok: debit === credit, debit, credit, diff: debit - credit };
}

// 余额：资产类是借方增加，负债类是贷方增加，方向由科目类型定出
export function balance(lines, type) {
  const d = lines.filter((l) => l.side === "debit").reduce((a, l) => a + l.amount, 0);
  const c = lines.filter((l) => l.side === "credit").reduce((a, l) => a + l.amount, 0);
  return type === "asset" || type === "expense" ? d - c : c - d;
}

// 试算：所有科目的借方合计要等于贷方合计，不等说明有遗漏
export function trial(accounts) {
  let d = 0, c = 0;
  for (const a of accounts) { d += a.debit ?? 0; c += a.credit ?? 0; }
  return { ok: Math.abs(d - c) < 0.005, debit: d, credit: c };
}

// 追加：分录只能追加不能修改，改账要用红字冲销
export function append(book, e) {
  if (!entry(e.lines).ok) return { ok: false, reason: "unbalanced" };
  return { ok: true, book: [...book, { ...e, seq: book.length + 1 }] };
}
