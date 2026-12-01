
// 发票：抬头校验、税额计算、红冲、合并开票
export function validateTitle(t) {
  const issues = [];
  if (!t?.name) issues.push('no_name');
  if (t?.type === 'company' && !/^[0-9A-Z]{15,20}$/.test(t.taxId ?? '')) issues.push('bad_tax_id');
  if (t?.type === 'personal' && t.taxId) issues.push('personal_has_tax_id');
  return { ok: issues.length === 0, issues };
}

// 价税分离：金额是含税价时要反算，税率按类目
export function splitTax(grossCents, rate) {
  if (grossCents < 0 || rate < 0 || rate >= 1) return null;
  const net = Math.round(grossCents / (1 + rate));
  return { net, tax: grossCents - net, gross: grossCents };
}

// 红冲：必须与原票金额相等、方向相反，且不能超开
export function redInvoice(original, amountCents) {
  if (!original || original.state !== 'issued') return { ok: false, reason: 'not_issued' };
  if (amountCents <= 0) return { ok: false, reason: 'bad_amount' };
  if (amountCents > original.amount) return { ok: false, reason: 'exceeds' };
  return { ok: true, amount: -amountCents, ref: original.id };
}

// 合并开票：同抬头同税率的才能合，跨税率要拆
export function groupForIssue(items) {
  const groups = new Map();
  for (const it of items) {
    const k = `${it.title}|${it.rate}`;
    if (!groups.has(k)) groups.set(k, { title: it.title, rate: it.rate, items: [], total: 0 });
    const g = groups.get(k);
    g.items.push(it.id);
    g.total += it.amount;
  }
  return [...groups.values()];
}
