
// 薪资：社保基数、个税、年度补缴、年终奖对比、工资单留档与导出
//
// 边界划在这里：算式留在代码里（三数取中、按分四舍五入、分段累进）；
// 政策里的每个数字都来自配置表（社平工资、上下限倍数、缴费比例、个税级距、
// 专项附加扣除、补缴规则、年终奖计税表）。配置表按城市与年度分行存，带版本号。
//
// 配置一行的形状：
// {
//   city: '310000', year: 2026, version: 'CN-2026-v1',
//   avgWageMonthly: 12000,              // 当地社会平均工资（月）
//   baseFloorFactor: 0.6,               // 基数下限 = 社平 × 0.6
//   baseCapFactor: 3,                   // 基数上限 = 社平 × 3
//   rates: {                            // 各险种个人与单位比例
//     pension: { employee: 0.08, employer: 0.16 },
//     medical: { employee: 0.02, employer: 0.09 },
//     unemployment: { employee: 0.005, employer: 0.005 },
//   },
//   taxThreshold: 5000,                 // 个税起征点
//   brackets: [...],                    // 月度预扣级距
//   annualBrackets: [...],              // 综合所得年度级距（并入年终奖用）
//   bonusBrackets: [...],               // 全年一次性奖金单独计税级距
//   adjustmentMonth: 7,                 // 社平工资年度调整月
//   retro: 'BOTH_RECENT',               // 补缴规则，见 RETRO
// }

// ---------- 政策配置 ----------

// 缺一项配置就不能算，尤其不能把缺失的费率当零——零费率等于漏缴。
// 险种种类本身也由配置决定：有的城市没有失业险，就不能硬要求三险齐全；
// 但列出来的每个险种，个人与单位比例必须都给。
function configError(row) {
  const num = (v) => typeof v === 'number' && Number.isFinite(v);
  if (!num(row.avgWageMonthly) || row.avgWageMonthly <= 0) return 'avgWageMonthly';
  if (!num(row.baseFloorFactor) || row.baseFloorFactor <= 0) return 'baseFloorFactor';
  if (!num(row.baseCapFactor) || row.baseCapFactor <= 0) return 'baseCapFactor';
  if (row.baseFloorFactor > row.baseCapFactor) return 'baseFactorOrder';
  const kinds = Object.entries(row.rates ?? {});
  if (kinds.length === 0) return 'rates';
  for (const [kind, r] of kinds) {
    if (!r || !num(r.employee) || !num(r.employer)) return `rates.${kind}`;
    if (r.employee < 0 || r.employer < 0) return `rates.${kind}`;
  }
  if (!num(row.taxThreshold) || row.taxThreshold < 0) return 'taxThreshold';
  if (!Array.isArray(row.brackets) || row.brackets.length === 0) return 'brackets';
  // 顶档常写成 upTo: Infinity，这是有意义的端点，不算非法数字
  for (const b of row.brackets) {
    if (!(num(b.upTo) || b.upTo === Infinity)) return 'brackets';
    if (!num(b.rate) || !num(b.deduct)) return 'brackets';
  }
  return null;
}

export function createPolicy(rows, { version } = {}) {
  const table = new Map();
  for (const r of rows ?? []) table.set(`${r.city}:${r.year}`, r);

  // 取一行并校验；缺配置与配置不全分开报，排障时一眼看出差哪项
  const resolve = (city, year) => {
    const row = table.get(`${city}:${year}`);
    if (!row) return { ok: false, reason: 'missing_policy', city, year };
    const bad = configError(row);
    if (bad) return { ok: false, reason: 'incomplete_policy', field: bad, city, year };
    return { ok: true, row: { ...row, version: row.version ?? version } };
  };

  const round2 = (v) => Math.round(v * 100) / 100;
  const boundsOf = (row) => ({
    floor: round2(row.avgWageMonthly * row.baseFloorFactor),
    cap: round2(row.avgWageMonthly * row.baseCapFactor),
  });

  return {
    version,
    resolve,
    // 配置目录：哪一版对应哪一城哪一年，事后查版本用
    catalog() {
      return [...table.entries()]
        .map(([k, r]) => ({ city: r.city, year: r.year, version: r.version ?? version }))
        .sort((a, b) => a.city.localeCompare(b.city) || a.year - b.year);
    },
    // 按城市与年度取一行；取不到或不全时调用方必须显式处理，不能拿别的城市兜底
    forCityYear(city, year) {
      const r = resolve(city, year);
      return r.ok ? r.row : null;
    },
    // 上下限由社平和倍数推出来，倍数按城市按年度可不同
    limits(city, year) {
      const r = resolve(city, year);
      if (!r.ok) return r;
      return { ok: true, ...boundsOf(r.row), version: r.row.version };
    },
    // 一步到位：取配置、推上下限、夹取基数，并把依据的版本带出来
    base(salary, city, year) {
      const r = resolve(city, year);
      if (!r.ok) return r;
      const b = boundsOf(r.row);
      return { ok: true, base: clampBase(salary, b), ...b, version: r.row.version };
    },
  };
}

// ---------- 社保基数 ----------

// 社保基数：实际工资与下限、上限三者的中位数。
// max(floor, min(salary, cap))——低于下限按下限，高于上限按上限，区间内取实际工资。
// 超上限的部分不缴，所以工资再高，基数也不会超过上限。
export function clampBase(salary, { floor, cap }) {
  const lo = Math.min(floor, cap);
  const hi = Math.max(floor, cap);
  return Math.min(hi, Math.max(lo, salary));
}

// 从配置取上下限再夹取，顺带把依据的配置版本带出来，便于事后追查
export function baseFromPolicy(salary, policy, city, year) {
  const r = policy.base(salary, city, year);
  if (!r.ok) return r;
  return { ok: true, base: r.base, floor: r.floor, cap: r.cap, version: r.version };
}

// 旧签名保留：直接给 min/max 也能夹，但业务代码应走 baseFromPolicy
export function base(salary, { min, max }) {
  return clampBase(salary, { floor: min, cap: max });
}

// ---------- 个税 ----------

// 应税所得：只扣起征点、社保个人部分与专项附加扣除。
// 专项附加扣除（租房、赡养老人等）只影响个税，不影响社保基数；两项分开传。
// 这里的 threshold 缺省值只是给单独调用用的；算薪路径一律传配置里的 taxThreshold。
export function taxable(gross, { threshold = 5000, insurance = 0, special = 0 } = {}) {
  return Math.max(0, gross - insurance - special - threshold);
}

// 速算扣除：按级距查表，税率和扣除数一起用
export function tax(taxableAmount, brackets) {
  if (!brackets?.length) return 0;
  // 升序浏览：找第一个上限不小于应税额的档位
  const asc = [...brackets].sort((x, y) => x.upTo - y.upTo);
  for (const b of asc) {
    if (taxableAmount > b.upTo) continue;
    return Math.max(0, taxableAmount * b.rate - b.deduct);
  }
  const last = asc[asc.length - 1];
  return Math.max(0, taxableAmount * last.rate - last.deduct);
}

// 年终奖：单独计税与并入综合所得两种都算，系统只给两个数。
// 单独：奖金全额按奖金级距计税，不减起征点。
// 并入：奖金加进年度综合所得，税额增量就是这笔奖金带来的税。
// 选哪种由员工自己定，这里不替人做决定，只给 better 作参考。
export function annualBonus(amount, { bonusBrackets, annualBrackets, annualTaxable = 0 }) {
  if (!Array.isArray(bonusBrackets) || bonusBrackets.length === 0) {
    return { ok: false, reason: 'missing_bonus_brackets' };
  }
  if (!Array.isArray(annualBrackets) || annualBrackets.length === 0) {
    return { ok: false, reason: 'missing_annual_brackets' };
  }
  if (!(typeof amount === 'number' && Number.isFinite(amount) && amount >= 0)) {
    return { ok: false, reason: 'bad_amount' };
  }
  const standalone = Math.round(tax(amount, bonusBrackets) * 100) / 100;
  const merged = Math.round(
    (tax(annualTaxable + amount, annualBrackets) - tax(annualTaxable, annualBrackets)) * 100
  ) / 100;
  return {
    ok: true,
    amount,
    standalone,
    merged,
    better: standalone <= merged ? 'standalone' : 'merged',
    saving: Math.round(Math.abs(standalone - merged) * 100) / 100,
  };
}

// ---------- 年度调整与补缴 ----------

// 补缴规则：补不补、补哪一侧、补几个月。三项组合有限，做成枚举。
// months = 0 表示调整月之前的全年都补；months = n 表示只补调整月前 n 个月。
export const RETRO = {
  NONE: { sides: [], months: 0 },
  EMPLOYER_ONLY: { sides: ['employer'], months: 0 },
  BOTH: { sides: ['employee', 'employer'], months: 0 },
  EMPLOYER_ONLY_RECENT: { sides: ['employer'], months: 3 },
  BOTH_RECENT: { sides: ['employee', 'employer'], months: 3 },
};

export function retroRule(rule) {
  if (rule === undefined || rule === null) return { ok: false, reason: 'missing_retro_rule' };
  if (typeof rule === 'string') {
    const r = RETRO[rule];
    return r ? { ...r, key: rule } : { ok: false, reason: 'unknown_retro_rule', rule };
  }
  if (!Array.isArray(rule.sides) || !(rule.months === undefined || Number.isInteger(rule.months))) {
    return { ok: false, reason: 'bad_retro_rule', rule };
  }
  return { ...rule, months: rule.months ?? 0, key: 'custom' };
}

function sideRate(row, side) {
  let sum = 0;
  for (const v of Object.values(row.rates ?? {})) sum += v[side] ?? 0;
  return sum;
}

// 年度调整补缴：新年度基数与上一年度基数逐月比差，只对规则允许的月份和一侧补。
// adjustmentMonth 为当年调整生效的月份，默认取配置；补调整月之前的月份。
// 上一年度没有配置时无法比差，返回空，不拿别的年度兜底。
export function retroDues(policy, city, year, { adjustmentMonth, grossByMonth = {} } = {}) {
  const cur = policy.resolve(city, year);
  if (!cur.ok) return cur;
  const row = cur.row;

  // 补缴规则必须显式配置；没配不能默认成"不补"，那等于少缴
  const rule = retroRule(row.retro);
  if (!rule.sides) return { ok: false, reason: rule.reason ?? 'missing_retro_rule', rule: row.retro };
  if (rule.sides.length === 0) return { ok: true, items: [], rule: rule.key, version: row.version };

  const prev = policy.resolve(city, year - 1);
  if (!prev.ok) {
    // 上一年度配置存在但不全，是配置事故，不能当成"没有可补的"放过
    if (prev.reason === 'incomplete_policy') {
      return { ok: false, reason: 'prior_policy_incomplete', field: prev.field, city, year: year - 1 };
    }
    return { ok: true, items: [], rule: rule.key, reason: 'no_prior_policy', version: row.version };
  }

  const oldLimits = policy.limits(city, year - 1);
  const newLimits = policy.limits(city, year);
  const at = adjustmentMonth ?? row.adjustmentMonth ?? 1;
  const start = rule.months > 0 ? Math.max(1, at - rule.months) : 1;
  const end = Math.min(12, at - 1);

  const items = [];
  for (let m = start; m <= end; m++) {
    const gross = grossByMonth[m];
    if (gross === undefined) continue;
    const oldBase = clampBase(gross, oldLimits);
    const newBase = clampBase(gross, newLimits);
    if (oldBase === newBase && sideRate(prev.row, 'employee') === sideRate(row, 'employee')
      && sideRate(prev.row, 'employer') === sideRate(row, 'employer')) continue;
    // 差额 = 新基数×新费率 − 旧基数×旧费率；费率同期调整也能算进去
    const diffSides = {};
    for (const side of rule.sides) {
      const oldPay = Math.round(oldBase * sideRate(prev.row, side) * 100) / 100;
      const newPay = Math.round(newBase * sideRate(row, side) * 100) / 100;
      diffSides[side] = Math.round((newPay - oldPay) * 100) / 100;
    }
    items.push({
      month: m, gross, oldBase, newBase,
      diff: Math.round((newBase - oldBase) * 100) / 100,
      sides: diffSides,
    });
  }
  return { ok: true, items, rule: rule.key, version: row.version, from: start, to: end };
}

// ---------- 工资单 ----------

// 逐月算一个人：基数、个人与单位社保、个税、实发。
// 每一笔扣缴带上依据的配置版本；历史行不会因为配置更新而变。
export function payslip(gross, policy, city, year, { special = 0 } = {}) {
  if (!(typeof gross === 'number' && Number.isFinite(gross) && gross >= 0)) {
    return { ok: false, reason: 'bad_gross' };
  }
  if (!(typeof special === 'number' && Number.isFinite(special) && special >= 0)) {
    return { ok: false, reason: 'bad_special_deduction' };
  }

  const b = baseFromPolicy(gross, policy, city, year);
  if (!b.ok) return b;
  const p = policy.forCityYear(city, year);
  const employeeCents = Math.round(b.base * sideRate(p, 'employee') * 100);
  const employerCents = Math.round(b.base * sideRate(p, 'employer') * 100);
  const employee = employeeCents / 100; // 进个税的社保只认个人部分

  const t = taxable(gross, { threshold: p.taxThreshold, insurance: employee, special });
  const taxAmount = Math.round(tax(t, p.brackets) * 100) / 100;

  return {
    ok: true,
    gross,
    base: b.base,
    limits: { floor: b.floor, cap: b.cap },
    employee,
    employer: employerCents / 100,
    taxable: t,
    tax: taxAmount,
    special,
    net: Math.round((gross - employee - taxAmount) * 100) / 100,
    config: { city, year, version: b.version },
    policyVersion: b.version,
  };
}

// 页面这一层看到的数据：把工资单排成分组，附上基数依据与配置版本。
// 服务端一次只算一个人，页面按城市与年度发起一次；这一层只负责展示，不重算。
export function payslipView(slip) {
  if (!slip?.ok) return { ok: false, reason: slip?.reason ?? 'no_slip' };
  return {
    ok: true,
    title: `${slip.config.city} ${slip.config.year} 工资单`,
    fields: {
      gross: { label: '应发工资', amount: slip.gross },
      base: { label: '社保基数', amount: slip.base, note: `下限 ${slip.limits.floor} / 上限 ${slip.limits.cap}` },
      employee: { label: '个人社保', amount: slip.employee },
      employer: { label: '单位社保', amount: slip.employer },
      taxable: { label: '应纳税所得额', amount: slip.taxable },
      tax: { label: '个人所得税', amount: slip.tax, note: `专项附加扣除 ${slip.special}` },
      net: { label: '实发工资', amount: slip.net },
    },
    audit: { policyVersion: slip.policyVersion, city: slip.config.city, year: slip.config.year },
  };
}

// 年终奖页面：两种方式并列，员工自己勾选，系统只给数
export function bonusView(result, { choice = null } = {}) {
  if (!result || typeof result.standalone !== 'number') return { ok: false, reason: 'no_bonus' };
  return {
    ok: true,
    options: [
      { key: 'standalone', label: '单独计税', tax: result.standalone },
      { key: 'merged', label: '并入综合所得', tax: result.merged },
    ],
    chosen: choice,
    tax: choice === 'standalone' ? result.standalone : choice === 'merged' ? result.merged : null,
    saving: result.saving,
    note: '两种方式都给出，选哪种由员工确认',
  };
}

// ---------- 工资单留档与报表 ----------

// 明细表：一人一月一行。只追加不改写——配置更新后历史仍按当时的版本。
// 存入时把行冻住，取出来给副本，谁都不能改写已经申报过的数。
// 同一人同一月已经入账就不再收第二行；要调整只能走红字冲销，新起一行。
export function createPayrollBook() {
  const rows = [];
  const key = (employeeId, month) => `${employeeId}:${month}`;
  const filed = new Map();
  const push = (row, meta = {}) => {
    const frozen = Object.freeze({
      seq: rows.length + 1,
      ...row,
      reverses: meta.reverses ?? null,
      correction: meta.correction ?? false,
    });
    rows.push(frozen);
    filed.set(key(frozen.employeeId, frozen.month), frozen.seq);
    return { ok: true, row: { ...frozen } };
  };
  return {
    record({ employeeId, month, slip }) {
      if (!slip?.ok) return { ok: false, reason: 'bad_slip' };
      if (typeof employeeId !== 'string' || employeeId.length === 0) {
        return { ok: false, reason: 'bad_employee' };
      }
      if (!/^\d{4}-\d{2}$/.test(String(month ?? ''))) {
        return { ok: false, reason: 'bad_month' };
      }
      const filedSeq = filed.get(key(employeeId, month));
      if (filedSeq !== undefined) {
        return { ok: false, reason: 'already_filed', seq: filedSeq, hint: 'use amend' };
      }
      return push({
        employeeId,
        month,
        gross: slip.gross,
        base: slip.base,
        employee: slip.employee,
        employer: slip.employer,
        tax: slip.tax,
        special: slip.special,
        net: slip.net,
        policyVersion: slip.policyVersion,
        city: slip.config.city,
        year: slip.config.year,
      });
    },
    // 冲销：不碰原行，追加一行同额负数，指向被冲的那一笔。
    // 冲销后这一格空出来，可以重新入账一笔更正后的工资单。
    amend({ employeeId, month, reason }) {
      const seq = filed.get(key(employeeId, month));
      if (seq === undefined) return { ok: false, reason: 'not_filed' };
      const orig = rows[seq - 1];
      const res = push({
        employeeId,
        month,
        gross: -orig.gross,
        base: -orig.base,
        employee: -orig.employee,
        employer: -orig.employer,
        tax: -orig.tax,
        special: -orig.special,
        net: -orig.net,
        policyVersion: orig.policyVersion,
        city: orig.city,
        year: orig.year,
        note: reason ?? null,
      }, { reverses: seq, correction: true });
      filed.delete(key(employeeId, month));
      return res;
    },
    // 每一笔扣缴的依据：算它时用的那一行配置的版本、上下限、费率，事后能原样复现
    basis(employeeId, month) {
      const seq = filed.get(key(employeeId, month));
      if (seq === undefined) return { ok: false, reason: 'not_filed' };
      const r = rows[seq - 1];
      return {
        ok: true,
        employeeId, month,
        policyVersion: r.policyVersion,
        city: r.city, year: r.year,
        base: r.base,
        employeeRate: r.base > 0 ? Math.round(r.employee / r.base * 10000) / 10000 : 0,
        employerRate: r.base > 0 ? Math.round(r.employer / r.base * 10000) / 10000 : 0,
      };
    },
    list(filter = {}) {
      return rows
        .filter((r) =>
          (filter.employeeId === undefined || r.employeeId === filter.employeeId) &&
          (filter.month === undefined || r.month === filter.month) &&
          (filter.city === undefined || r.city === filter.city) &&
          (filter.onlyCorrections === undefined || (Boolean(r.correction) === filter.onlyCorrections))
        )
        .map((r) => ({ ...r }));
    },
    get size() { return rows.length; },
  };
}

// 报表：导出成 CSV 给不在这条链路上的人看。配置版本列必须有，审计靠它追溯。
// 冲销行也导出，指向被冲的行，读表的人一眼能看出哪笔是更正。
export function exportCsv(rows) {
  const header = ['序号', '员工', '月份', '城市', '年度', '应发', '基数', '个人社保', '单位社保', '个税', '专项附加', '实发', '配置版本', '冲销原序号'];
  const cell = (v) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = rows.map((r) => [
    r.seq, r.employeeId, r.month, r.city, r.year, r.gross, r.base,
    r.employee, r.employer, r.tax, r.special, r.net, r.policyVersion, r.reverses ?? '',
  ].map(cell).join(','));
  return [header.join(','), ...lines].join('\n');
}

// ---------- 其他 ----------

// 实发：应发减社保减个税，最后取整到分
export function net(gross, insurance, taxAmount) {
  return Math.round((gross - insurance - taxAmount) * 100) / 100;
}

// 累计预扣：年度累计应纳税额减已缴，本月多退少补
export function cumulative(months, cumulativeTaxable, paid, brackets) {
  const due = tax(cumulativeTaxable, brackets);
  return { due, delta: Math.round((due - paid) * 100) / 100, months };
}
