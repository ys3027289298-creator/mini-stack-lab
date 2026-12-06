
// 费用：预算占用、科目归集、超支控制、期间结转
export function book(records, { period } = {}) {
  const m = new Map();
  for (const r of records) {
    const p = period ? period(r) : String(r.period ?? "");
    if (!m.has(p)) m.set(p, new Map());
    const sub = m.get(p);
    const k = r.account ?? "other";
    sub.set(k, (sub.get(k) ?? 0) + Math.round(r.amount * 100));
  }
  return [...m.entries()].map(([p, sub]) => ({
    period: p,
    accounts: [...sub.entries()].map(([k, cents]) => ({ account: k, cents, amount: cents / 100 })),
  }));
}

// 预算占用：可用额度等于预算减已占，超出要拒绝
export function reserve(budgetCents, usedCents, needCents) {
  const left = budgetCents - usedCents;
  if (needCents > left) {
    return { ok: false, reason: "over_budget", left, need: needCents };
  }
  return { ok: true, left: left - needCents };
}

// 结转：期末未用完的额度是否带到下期，由策略定
export function carryOver(leftCents, policy) {
  const ratio = policy.carryRatio ?? 0;
  return Math.round(leftCents * ratio);
}

// 科目树：子科目的合计要能回到父科目
export function rollup(entries, tree) {
  const direct = new Map(entries.map((e) => [e.account, e.cents]));
  const out = new Map(direct);
  for (const node of tree) {
    let sum = out.get(node.id) ?? 0;
    for (const child of node.children ?? []) sum += out.get(child) ?? 0;
    out.set(node.id, sum);
  }
  return out;
}
