
// 报价单迁移：折扣双类型模型、历史数据转换、分组核对、先写后删 + 快照
//
// 背景：老表折扣记的是金额，新表记的是百分比。迁移脚本把金额字段当成百分比解析，
// 行数一致、合计却差了 1847.32 元。根因是「金额」和「百分比」共用了一个字段——
// 这在数据模型上是两种东西，必须拆成「类型 + 值」，取值时按类型解释。

// 金额一律按分（整数）运算，避免浮点累积；百分比是无量纲数
export const DISCOUNT_TYPES = Object.freeze({ AMOUNT: 'amount', PERCENT: 'percent' });

// 把任意折扣归一成 { type, value }：金额按分取整，百分比保留原值
export function makeDiscount(type, value) {
  if (type === DISCOUNT_TYPES.AMOUNT) return { type, value: Math.round(Number(value) || 0) };
  if (type === DISCOUNT_TYPES.PERCENT) {
    const p = Number(value) || 0;
    return { type, value: Math.max(0, Math.min(100, p)) };
  }
  return { ok: false, reason: 'unknown_type' };
}

// 取折扣金额（分）：按类型解释同一个值
export function discountAmount(cents, disc) {
  const base = Math.max(0, Math.round(Number(cents) || 0));
  if (!disc) return 0;
  if (disc.type === DISCOUNT_TYPES.AMOUNT) {
    // 折扣金额不能超过原价
    return Math.min(base, Math.max(0, Math.round(Number(disc.value) || 0)));
  }
  if (disc.type === DISCOUNT_TYPES.PERCENT) return Math.round(base * (Number(disc.value) || 0) / 100);
  return 0;
}

// 行净值：原价减折扣，结果不为负
export function netLine(item) {
  const gross = Math.round(Number(item.qty ?? 0) * Math.round(Number(item.price ?? 0) * 100));
  const off = discountAmount(gross, item.discount);
  return { gross, off, net: gross - off };
}

// 历史数据转换：老数据折扣类型全部是金额，公式 金额 / 原价，
// 四舍五入到小数点后四位——少一位，累加回来就会差几分
export function amountToPercent(amountCents, grossCents, { decimals = 4 } = {}) {
  const amount = Math.round(Number(amountCents) || 0);
  const gross = Math.round(Number(grossCents) || 0);
  if (gross <= 0) return { ok: false, reason: 'bad_base' };
  if (amount < 0 || amount > gross) return { ok: false, reason: 'amount_out_of_range' };
  const scale = 10 ** decimals;
  const percent = Math.round((amount / gross) * 100 * scale) / scale;
  // 转换后的折扣额，用来核对四舍五入丢了多少
  const back = Math.round(gross * percent / 100);
  return { ok: true, percent, roundingLoss: amount - back };
}

// 迁移一行：老行的金额折扣 → 新行的百分比折扣
export function convertRow(row, opts) {
  const gross = Math.round(Number(row.qty ?? 0) * Math.round(Number(row.price ?? 0) * 100));
  const oldAmount = Math.round(Number(row.discountAmount ?? 0));
  if (oldAmount === 0) {
    return { ...row, discount: makeDiscount(DISCOUNT_TYPES.PERCENT, 0), gross };
  }
  const r = amountToPercent(oldAmount, gross, opts);
  if (!r.ok) return { ...row, ok: false, reason: r.reason, gross };
  return { ...row, discount: makeDiscount(DISCOUNT_TYPES.PERCENT, r.percent), gross, roundingLoss: r.roundingLoss };
}

// 按报价单号分组求和（净值，分）
export function groupTotals(rows) {
  const out = new Map();
  for (const r of rows) {
    const net = r.net ?? netLine(r).net;
    out.set(r.quoteId, (out.get(r.quoteId) ?? 0) + net);
  }
  return out;
}

// 核对：转换前后按单号分组求差，差的绝对值超过阈值就标出来。
// 阈值由金额精度定出：最小单位是分，容差 0.01 元 = 1 分
export function reconcile(oldRows, newRows, { toleranceCents = 1 } = {}) {
  const a = groupTotals(oldRows);
  const b = groupTotals(newRows);
  const ids = [...new Set([...a.keys(), ...b.keys()])].sort();
  const mismatches = [];
  for (const id of ids) {
    const before = a.get(id) ?? 0;
    const after = b.get(id) ?? 0;
    const diff = after - before;
    if (Math.abs(diff) > toleranceCents) {
      mismatches.push({ quoteId: id, before, after, diff });
    }
  }
  return {
    ok: mismatches.length === 0,
    quoteCount: ids.length,
    oldTotal: [...a.values()].reduce((s, v) => s + v, 0),
    newTotal: [...b.values()].reduce((s, v) => s + v, 0),
    mismatches,
  };
}

// 这就是当时的 bug：把「折扣金额」误当成「折扣百分比」解析。
// 例如折扣金额 10 元被读成 10%，净值从 90 元变成按比例重算，逐笔累积出上千差额
export function parseAmountAsPercent(row) {
  const gross = Math.round(Number(row.qty ?? 0) * Math.round(Number(row.price ?? 0) * 100));
  const misread = Math.round(Number(row.discountAmount ?? 0)) / 100; // 分→元，再当成百分数
  const off = Math.round(gross * misread / 100);
  return { ...row, net: gross - off, gross };
}
