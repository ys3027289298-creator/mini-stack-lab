
// 税：金额语义显式（价外/价内两个独立入口）、分整数运算与尾差归属、
// 混合税率逐项算再汇总、免税与零税率不同标记、销项税归属期按收入确认时间。

const CENTS_PER_YUAN = 100;

// 元 -> 整数分（金额一律先落到分，后续全部整数运算）
function toCents(amount) {
  return Math.round(Number(amount) * CENTS_PER_YUAN);
}
const toYuan = (cents) => cents / CENTS_PER_YUAN;
// 四舍五入到整分；金额非负时 Math.round 就是四舍五入（0.5 进 1）
const roundCents = (value) => Math.round(value);

// ---- 税务口径标记 -------------------------------------------------------
// 免税和零税率在系统里税率都是 0，但申报表口径完全不同：
//   免税     ：不征税，对应的进项税额不得抵扣；
//   零税率   ：税率为 0、销项税额为 0，但进项可以抵扣（如出口适用）。
// 两者不能共用同一个 0，必须带不同标记；标记取值由税务口径定出。
export const TREATMENT = Object.freeze({
  TAXABLE: 'taxable', // 应税：按税率计税（13%/9%/6%/3%/1% …）
  EXEMPT: 'exempt', // 免税：不征税，进项不可抵扣
  ZERO_RATED: 'zero_rated', // 零税率：税率 0 但进项可抵扣
  UNMARKED_ZERO: 'unmarked_zero', // 只有 0 税率、没有口径标记：歧义，不能自动归行
});
export const TAX_STATUS = TREATMENT;

const TREATMENT_ALIASES = {
  taxable: TREATMENT.TAXABLE,
  standard: TREATMENT.TAXABLE,
  rated: TREATMENT.TAXABLE,
  normal: TREATMENT.TAXABLE,
  exempt: TREATMENT.EXEMPT,
  exemption: TREATMENT.EXEMPT,
 免税: TREATMENT.EXEMPT,
  '免税（不征税）': TREATMENT.EXEMPT,
  zero: TREATMENT.ZERO_RATED,
  'zero-rated': TREATMENT.ZERO_RATED,
  zerorated: TREATMENT.ZERO_RATED,
  zero_rate: TREATMENT.ZERO_RATED,
  zeroRate: TREATMENT.ZERO_RATED,
  zero_rated: TREATMENT.ZERO_RATED,
  零税率: TREATMENT.ZERO_RATED,
};

// 归一化税务口径：显式标记优先；其次 exempt/zeroRated 布尔；
// 只剩 rate === 0 而无标记时，判定为 unmarked_zero（旧系统“同一个零”的隐患）。
export function classifyTreatment(input = {}) {
  const explicit = input.treatment ?? input.taxStatus ?? input.taxKind ?? input.marker ?? input.kind;
  if (explicit !== null && explicit !== undefined && explicit !== '') {
    const key = String(explicit).toLowerCase();
    const treatment = TREATMENT_ALIASES[key] ?? TREATMENT_ALIASES[String(explicit)];
    if (treatment) {
      return { treatment, rate: effectiveRate(input.rate, treatment), ambiguous: false };
    }
  }
  if (input.exempt === true || input.isExempt === true) {
    return { treatment: TREATMENT.EXEMPT, rate: 0, ambiguous: false };
  }
  if (input.zeroRated === true || input.zeroRate === true || input.isZeroRated === true) {
    return { treatment: TREATMENT.ZERO_RATED, rate: 0, ambiguous: false };
  }
  const rate = input.rate ?? 0;
  if (rate > 0) return { treatment: TREATMENT.TAXABLE, rate, ambiguous: false };
  return { treatment: TREATMENT.UNMARKED_ZERO, rate: 0, ambiguous: true };
}
export const taxMarker = classifyTreatment;

function effectiveRate(rate, treatment) {
  // 免税、零税率的法定税率都是 0，标记口径覆盖传入税率
  if (treatment === TREATMENT.EXEMPT || treatment === TREATMENT.ZERO_RATED) return 0;
  return rate ?? 0;
}

// ---- 两个独立入口：金额语义在函数名上显式声明 -----------------------------
// 入口一（价外税）：传入金额明确是【不含税金额】。
//   不含税金额 × 税率 = 税额；含税金额 = 不含税金额 + 税额。
export function taxFromNet(netAmount, rate) {
  const netCents = toCents(netAmount);
  const taxCents = roundCents(netCents * rate);
  return { net: toYuan(netCents), tax: toYuan(taxCents), gross: toYuan(netCents + taxCents) };
}

// 入口二（价内税）：传入金额明确是【含税金额】（价税合计）。
//   不含税金额 = 含税金额 / (1 + 税率)；税额 = 含税金额 - 不含税金额。
// 倒推除数是 1+税率；若写成税率，净额会放大约 (1+rate)/rate 倍（13% 时约 8.7 倍）。
export function taxFromGross(grossAmount, rate) {
  const grossCents = toCents(grossAmount);
  const netCents = roundCents(grossCents / (1 + rate));
  const taxCents = grossCents - netCents; // 余额即税，恒有 含税 = 不含税 + 税
  return { net: toYuan(netCents), tax: toYuan(taxCents), gross: toYuan(grossCents) };
}

// 旧的统一入口保留兼容：默认金额不含税；{ inclusive: true } 表示含税。
// 新调用方应直接走 taxFromNet / taxFromGross，语义不由调用方各自理解。
export function split(amount, rate, { inclusive = false } = {}) {
  return inclusive ? taxFromGross(amount, rate) : taxFromNet(amount, rate);
}

// 入口别名：同一套语义的不同叫法，方便老调用方按习惯接入
export const taxOnNet = taxFromNet;
export const taxOnGross = taxFromGross;
export const splitExclusive = taxFromNet;
export const splitInclusive = taxFromGross;
export const taxExclusive = taxFromNet;
export const taxInclusive = taxFromGross;
export const fromNet = taxFromNet;
export const fromGross = taxFromGross;

// ---- 尾差归属 -----------------------------------------------------------
// 各行税额先逐笔四舍五入到分，与合计口径税额之间的差就是尾差。
// 财务规则：尾差统一计入最后一笔，调整后 Σ行税额 === 合计税额（整数分，分毫不差）。
// 入参/返回均为整数分；空列表返回空数组。
export function allocateTailToLast(lineTaxCents, totalTaxCents) {
  if (!Array.isArray(lineTaxCents) || lineTaxCents.length === 0) return [];
  const lineSum = lineTaxCents.reduce((sum, tax) => sum + tax, 0);
  const tailCents = totalTaxCents - lineSum;
  return lineTaxCents.map((tax, i) => (i === lineTaxCents.length - 1 ? tax + tailCents : tax));
}
export const assignTailToLast = allocateTailToLast;

// 行金额语义：显式 semantics 优先，兼容旧字段 inclusive
function resolveSemantics(item) {
  if (item.semantics === 'gross' || item.amountSemantic === 'gross') return 'gross';
  if (item.semantics === 'net' || item.amountSemantic === 'net') return 'net';
  return item.inclusive === true ? 'gross' : 'net';
}

// 单行按确定语义拆成整数分；exactTaxCents 是未取整的精确税额（单位：分），
// 供合计层做一次四舍五入，避免逐行取整与合计取整之间的尾差无处归属。
function splitLineCents(amountYuan, rate, semantics) {
  const amountCents = toCents(amountYuan);
  if (semantics === 'gross') {
    const grossCents = amountCents;
    const netCents = roundCents(grossCents / (1 + rate));
    const taxCents = grossCents - netCents;
    const exactTaxCents = (grossCents * rate) / (1 + rate);
    return { amountCents, netCents, taxCents, grossCents, exactTaxCents };
  }
  const netCents = amountCents;
  const taxCents = roundCents(netCents * rate);
  return { amountCents, netCents, taxCents, grossCents: netCents + taxCents, exactTaxCents: netCents * rate };
}

// 各税务口径下进项税额能否抵扣：应税与零税率可抵，免税不可抵，未标记无法判定
function inputDeductibleFor(treatment) {
  if (treatment === TREATMENT.EXEMPT) return false;
  if (treatment === TREATMENT.UNMARKED_ZERO) return null;
  return true; // taxable、zero_rated
}

// 申报表取数：按 税务口径标记 + 税率 分组，免税与零税率各自成行，
// 两者税率都为 0 也不会被合并成同一个零；inputDeductible 区分进项能否抵扣。
export function declarationRows(lines) {
  const groups = new Map();
  for (const line of lines ?? []) {
    const key = `${line.treatment}|${line.rate}`;
    if (!groups.has(key)) {
      groups.set(key, {
        treatment: line.treatment,
        rate: line.rate,
        netCents: 0,
        taxCents: 0,
        count: 0,
        inputDeductible: inputDeductibleFor(line.treatment),
      });
    }
    const group = groups.get(key);
    group.netCents += line.netCents;
    group.taxCents += line.taxCents;
    group.count += 1;
  }
  return [...groups.values()].map((g) => ({
    treatment: g.treatment,
    rate: g.rate,
    count: g.count,
    net: toYuan(g.netCents),
    tax: toYuan(g.taxCents),
    netCents: g.netCents,
    taxCents: g.taxCents,
    inputDeductible: g.inputDeductible,
  }));
}

// ---- 订单算税：逐项算 + 尾差归最后一笔 + 标记贯穿 --------------------------
// items 每行：{ amount, rate, semantics?: 'net'|'gross'（或旧字段 inclusive）,
//             treatment?: 'taxable'|'exempt'|'zero_rated'（或 exempt/zeroRated 布尔） }
// 规则：
//   1) 每行金额语义显式，走对应入口，不靠调用方约定；
//   2) 每行用自己的税率逐项算再汇总——混合税率禁止拿订单总额乘加权平均税率；
//   3) 全程整数分；合计口径税额 = round(Σ 各行精确税额)（单一税率时即订单总额×税率）；
//   4) 逐行取整尾差计入最后一笔，并按该行权威金额保持 含税=不含税+税 恒等式；
//   5) 纯函数，同一张订单算任意次结果相同。
export function orderTax(items) {
  const list = Array.isArray(items) ? items : [];
  const prepared = list.map((item, index) => {
    const classification = classifyTreatment(item ?? {});
    const semantics = resolveSemantics(item ?? {});
    const parts = splitLineCents(item?.amount, classification.rate, semantics);
    return { index, item, classification, semantics, ...parts };
  });

  if (prepared.length === 0) {
    return {
      lines: [],
      net: 0, tax: 0, gross: 0,
      netCents: 0, taxCents: 0, grossCents: 0,
      tailCents: 0, reconciled: true, declaration: [],
    };
  }

  // 合计口径：精确税额先汇总，只在合计层四舍五入一次
  const targetTaxCents = roundCents(prepared.reduce((sum, row) => sum + row.exactTaxCents, 0));
  const rawLineTaxCents = prepared.map((row) => row.taxCents);
  const adjustedTaxCents = allocateTailToLast(rawLineTaxCents, targetTaxCents);
  const tailCents = targetTaxCents - rawLineTaxCents.reduce((sum, tax) => sum + tax, 0);

  const lines = prepared.map((row, i) => {
    const taxCents = adjustedTaxCents[i];
    const lineTailCents = taxCents - row.taxCents;
    let { netCents, grossCents } = row;
    // 尾差只落在最后一笔；按该行哪个金额是权威来保持恒等式
    if (i === prepared.length - 1 && lineTailCents !== 0) {
      if (row.semantics === 'gross') {
        // 含税金额固定：税额吸收尾差，倒推的不含税金额反向调整
        netCents = grossCents - taxCents;
      } else {
        // 不含税金额固定：税额吸收尾差，含税金额 = 不含税 + 税
        grossCents = netCents + taxCents;
      }
    }
    return {
      index: row.index,
      amount: Number(row.item?.amount),
      rate: row.classification.rate,
      treatment: row.classification.treatment,
      ambiguous: row.classification.ambiguous,
      semantics: row.semantics,
      net: toYuan(netCents),
      tax: toYuan(taxCents),
      gross: toYuan(grossCents),
      rawTax: toYuan(row.taxCents),
      tail: toYuan(lineTailCents),
      netCents,
      taxCents,
      grossCents,
      rawTaxCents: row.taxCents,
      tailCents: lineTailCents,
    };
  });

  const netCents = lines.reduce((sum, line) => sum + line.netCents, 0);
  const taxCents = lines.reduce((sum, line) => sum + line.taxCents, 0);
  const grossCents = lines.reduce((sum, line) => sum + line.grossCents, 0);

  return {
    lines,
    net: toYuan(netCents),
    tax: toYuan(taxCents),
    gross: toYuan(grossCents),
    netCents,
    taxCents,
    grossCents,
    tailCents,
    reconciled: taxCents === targetTaxCents,
    declaration: declarationRows(lines),
  };
}
export const calculateOrder = orderTax;
export const settleOrder = orderTax;
export const computeOrder = orderTax;

// 多税率（旧接口，签名保持）：一笔订单里不同商品税率不同，分别算再汇总。
// 内部按分整数累加，避免逐笔元值浮点相加产生漂移；每行金额语义看 inclusive。
export function mixed(items) {
  const acc = { netCents: 0, taxCents: 0, grossCents: 0 };
  for (const item of items ?? []) {
    const semantics = item.inclusive === true ? 'gross' : 'net';
    const row = splitLineCents(item.amount, item.rate ?? 0, semantics);
    acc.netCents += row.netCents;
    acc.taxCents += row.taxCents;
    acc.grossCents += row.grossCents;
  }
  return {
    net: toYuan(acc.netCents),
    tax: toYuan(acc.taxCents),
    gross: toYuan(acc.grossCents),
  };
}

// 缺省税率：没有配置的类目不能默认零税率，否则等于漏税
export function rateOf(category, table, { fallback = null } = {}) {
  const v = (table ?? {})[category];
  return v !== undefined ? { rate: v, source: 'table' } : { rate: fallback, source: fallback === null ? 'missing' : 'fallback' };
}

// ---- 跨期：归属期以收入确认时间为准 -------------------------------------
// 期间：把日期归到 YYYY-MM
export function period(date) {
  return String(date ?? '').slice(0, 7);
}

const REVENUE_DATE_KEYS = ['revenueDate', 'revenueRecognizedAt', 'recognizedAt', 'revenueConfirmDate', 'incomeDate', 'confirmDate'];
const INVOICE_DATE_KEYS = ['invoiceDate', 'issuedAt', 'issueDate', 'billingDate'];

function pickDate(record, keys) {
  for (const key of keys) {
    const value = record?.[key];
    if (value !== null && value !== undefined && value !== '') return value;
  }
  return record?.date ?? null;
}

// 销项税归属期：以收入确认时间为准（会计准则要求）；
// 没有收入确认时间时才退回开票/单据时间。税额不跟开票时间走。
export function taxPeriod(record) {
  const revenueDate = pickDate(record, REVENUE_DATE_KEYS);
  return period(revenueDate ?? pickDate(record, INVOICE_DATE_KEYS));
}
export const attributionPeriod = taxPeriod;
export const revenuePeriod = taxPeriod;

// 开票期与收入确认期不在同一月即为跨期
export function crossPeriod(record) {
  const invoicePeriod = period(pickDate(record, INVOICE_DATE_KEYS));
  const revenuePeriodValue = taxPeriod(record);
  return Boolean(invoicePeriod && revenuePeriodValue && invoicePeriod !== revenuePeriodValue);
}

// 按收入确认期汇总税额（整数分）。报表/申报按这个口径归集，
// 避免“开票在一期、收入确认在另一期”导致某期销项虚高、另一期虚低。
export function summarizeByPeriod(records) {
  const buckets = new Map();
  for (const record of records ?? []) {
    const key = taxPeriod(record) || 'unknown';
    const cents = record.taxCents != null ? Math.round(record.taxCents) : toCents(record.tax ?? 0);
    buckets.set(key, (buckets.get(key) ?? 0) + cents);
  }
  return [...buckets.entries()]
    .map(([periodValue, taxCents]) => ({ period: periodValue, taxCents, tax: toYuan(taxCents) }))
    .sort((a, b) => (a.period < b.period ? -1 : a.period > b.period ? 1 : 0));
}
export const periodSummary = summarizeByPeriod;
