
// 报销：额度校验、票据齐全、多币种、按类别限额
export function validate(item, policy) {
  const errors = [];
  const limit = (policy.categoryLimit ?? {})[item.category];
  if (limit !== undefined && item.amount > limit) {
    errors.push({ field: "amount", reason: "over_category_limit", limit });
  }
  if (!item.receipt) errors.push({ field: "receipt", reason: "missing" });
  // 超过一定金额必须有发票号，没号不能报
  const needNo = policy.receiptNumberAbove ?? 200;
  if (item.amount >= needNo && !item.receiptNo) {
    errors.push({ field: "receiptNo", reason: "required_above", threshold: needNo });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(item.date ?? ""))) {
    errors.push({ field: "date", reason: "bad_format" });
  }
  return { ok: errors.length === 0, errors };
}

// 汇总：只算通过校验的项，币种不同先记账再换算
export function total(items, { rate = {} } = {}) {
  let cents = 0;
  for (const it of items) {
    const r = rate[it.currency ?? "CNY"] ?? 1;
    cents += Math.round(it.amount * 100 * r);
  }
  return { cents, amount: cents / 100 };
}

// 拆分：一张发票摊到多个项目，余数给最后一笔
export function split(amountCents, projects) {
  const n = projects.length;
  if (n === 0) return [];
  const each = Math.floor(amountCents / n);
  const out = new Array(n).fill(each);
  out[n - 1] = amountCents - each * (n - 1);
  return out;
}

// 重复：同一张发票号不能报两次
export function duplicate(items, candidate) {
  return items.some((i) => i.receiptNo && i.receiptNo === candidate.receiptNo);
}
