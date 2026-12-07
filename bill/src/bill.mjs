
// 账单：周期、明细、合计、逾期
export function period(at, cycleDays = 30) {
  const day = Math.floor(at / 86400000);
  return { index: Math.floor(day / cycleDays), from: Math.floor(day / cycleDays) * cycleDays * 86400000 };
}

// 明细：每条按分算，负数表示退款
export function lines(items) {
  return items.map((i) => ({ ...i, cents: Math.round(i.amount * 100) }));
}

export function total(items) {
  return { cents: lines(items).reduce((a, l) => a + l.cents, 0) };
}

// 逾期：到期日和宽限期，宽限期由合同定出
export function overdue(bill, now, graceDays = 7) {
  const due = bill.dueAt + graceDays * 86400000;
  return { overdue: now > due, days: Math.max(0, Math.floor((now - due) / 86400000)) };
}
