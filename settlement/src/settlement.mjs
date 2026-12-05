
// 结算：周期划分、费用归集、四舍五入、对账差额
export function period(ts, { cycle = 'month' } = {}) {
  const d = new Date(ts);
  if (cycle === 'month') return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  if (cycle === 'quarter') return `${d.getUTCFullYear()}-Q${Math.floor(d.getUTCMonth() / 3) + 1}`;
  if (cycle === 'day') return d.toISOString().slice(0, 10);
  return null;
}

// 归集：按周期累加，金额全用最小单位算，最后再转
export function accumulate(records, { cycle = 'month' } = {}) {
  const m = new Map();
  for (const r of records) {
    const p = period(r.at, { cycle });
    if (p === null) continue;
    const cur = m.get(p) ?? { period: p, cents: 0, count: 0 };
    cur.cents += Math.round((r.amount ?? 0) * 100);
    cur.count++;
    m.set(p, cur);
  }
  return [...m.values()].sort((a, b) => a.period.localeCompare(b.period))
    .map((x) => ({ ...x, amount: x.cents / 100 }));
}

// 分摊：一笔费用分到多个周期时，按天数比例，余数给最后一天
export function allocate(totalCents, days) {
  const sum = days.reduce((a, b) => a + b, 0);
  if (sum <= 0) return days.map(() => 0);
  let given = 0;
  return days.map((d, i) => {
    const v = i === days.length - 1 ? totalCents - given : Math.floor(totalCents * d / sum);
    given += v;
    return v;
  });
}

// 差额：两边算出来的总额差在容差内算平
export function balanced(a, b, { toleranceCents = 1 } = {}) {
  const diff = Math.round(a * 100) - Math.round(b * 100);
  return { ok: Math.abs(diff) <= toleranceCents, diffCents: diff };
}
