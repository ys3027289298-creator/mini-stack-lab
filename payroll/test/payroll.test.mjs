
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  taxable, tax, base, net, cumulative,
  createPolicy, clampBase, baseFromPolicy,
  annualBonus, payslip, payslipView, bonusView,
  RETRO, retroRule, retroDues,
  createPayrollBook, exportCsv,
} from '../src/payroll.mjs';

const brackets = [
  { upTo: 3000, rate: 0.03, deduct: 0 },
  { upTo: 12000, rate: 0.1, deduct: 210 },
  { upTo: 25000, rate: 0.2, deduct: 1410 },
];

const rates = {
  pension: { employee: 0.08, employer: 0.16 },
  medical: { employee: 0.02, employer: 0.09 },
  unemployment: { employee: 0.005, employer: 0.005 },
};

// 两年两城：倍数不同，光是上下限就说明政策数字必须进配置
const rows2025 = {
  city: '310000', year: 2025, version: 'CN-2025-v1',
  avgWageMonthly: 11000, baseFloorFactor: 0.6, baseCapFactor: 3,
  rates, taxThreshold: 5000, brackets, annualBrackets: brackets, bonusBrackets: brackets,
  adjustmentMonth: 7, retro: 'BOTH',
};
const rows2026 = {
  city: '310000', year: 2026, version: 'CN-2026-v1',
  avgWageMonthly: 12000, baseFloorFactor: 0.6, baseCapFactor: 3,
  rates, taxThreshold: 5000, brackets, annualBrackets: brackets, bonusBrackets: brackets,
  adjustmentMonth: 7, retro: 'BOTH',
};
const shenzhen = {
  city: '440300', year: 2026, version: 'SZ-2026-v1',
  avgWageMonthly: 13000, baseFloorFactor: 0.6, baseCapFactor: 3.5,
  rates, taxThreshold: 5000, brackets, annualBrackets: brackets, bonusBrackets: brackets,
  adjustmentMonth: 7, retro: 'EMPLOYER_ONLY',
};

const policy = createPolicy([rows2025, rows2026, shenzhen], { version: 'CN-2026-v1' });
const policyNoPrior = createPolicy([rows2026], { version: 'CN-2026-v1' });

// ---------- 原有行为 ----------

test('应税所得扣起征点', () => {
  assert.equal(taxable(8000), 3000);
});
test('低于起征点为零', () => {
  assert.equal(taxable(3000), 0);
});
test('扣除社保', () => {
  assert.equal(taxable(8000, { insurance: 1000 }), 2000);
});
test('最低档税率', () => {
  assert.equal(tax(2000, brackets), 60);
});
test('第二档税率', () => {
  assert.ok(tax(5000, brackets) > tax(3000, brackets));
});
test('零应纳税额', () => {
  assert.equal(tax(0, brackets), 0);
});
test('实发金额', () => {
  assert.equal(net(10000, 1000, 500), 8500);
});
test('实发保留两位', () => {
  // 用真实业务里会出现的两位小数，10000.005 在浮点里本身就存不准
  assert.equal(net(9999.99, 1000.5, 500.25), 8499.24);
});
test('累计预扣多退少补', () => {
  const r = cumulative(2, 5000, 1000, brackets);
  assert.ok(typeof r.delta === 'number');
});

// ---------- 第一条：基数双向夹取 ----------

test('基数低于下限按下限', () => {
  assert.equal(base(1000, { min: 3000, max: 30000 }), 3000);
});
test('基数高于上限按上限', () => {
  assert.equal(base(50000, { min: 3000, max: 30000 }), 30000);
});
test('区间内基数不变', () => {
  assert.equal(base(10000, { min: 3000, max: 30000 }), 10000);
});
test('恰好压在上限取上限', () => {
  assert.equal(clampBase(30000, { floor: 3000, cap: 30000 }), 30000);
});
test('恰好压在下限取下限', () => {
  assert.equal(clampBase(3000, { floor: 3000, cap: 30000 }), 3000);
});
test('工资远高于上限，基数不再随工资上涨', () => {
  const a = clampBase(80000, { floor: 3000, cap: 30000 });
  const b = clampBase(200000, { floor: 3000, cap: 30000 });
  assert.equal(a, 30000);
  assert.equal(b, 30000);
});
test('超出上限的部分不缴社保', () => {
  const cap = 36000;
  const atCap = payslip(cap, policy, '310000', 2026);
  const wayAbove = payslip(120000, policy, '310000', 2026);
  assert.equal(atCap.employee, wayAbove.employee);
  assert.equal(atCap.employer, wayAbove.employer);
});
test('上下限由社平与倍数推出', () => {
  const lim = policy.limits('310000', 2026);
  assert.equal(lim.floor, 7200);  // 12000 × 0.6
  assert.equal(lim.cap, 36000);   // 12000 × 3
});
test('倍数按城市不同，不写死在算式里', () => {
  const sz = policy.limits('440300', 2026);
  assert.equal(sz.floor, 7800);   // 13000 × 0.6
  assert.equal(sz.cap, 45500);    // 13000 × 3.5
});
test('夹取结果带出配置版本', () => {
  const r = baseFromPolicy(200000, policy, '310000', 2026);
  assert.equal(r.base, 36000);
  assert.equal(r.version, 'CN-2026-v1');
});
test('缺城市年度配置不拿别的城市兜底', () => {
  const r = baseFromPolicy(10000, policy, '110000', 2026);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'missing_policy');
});

// ---------- 第三条：专项附加扣除只进个税 ----------

test('专项附加扣除压低应税所得', () => {
  assert.equal(taxable(10000, { special: 1500 }), 3500);
});
test('专项附加扣除不影响社保基数', () => {
  const noDed = payslip(20000, policy, '310000', 2026, { special: 0 });
  const withDed = payslip(20000, policy, '310000', 2026, { special: 1500 });
  assert.equal(noDed.base, withDed.base);
  assert.equal(noDed.employee, withDed.employee);
  assert.equal(noDed.employer, withDed.employer);
});
test('专项附加扣除降低个税', () => {
  const noDed = payslip(20000, policy, '310000', 2026, { special: 0 });
  const withDed = payslip(20000, policy, '310000', 2026, { special: 1500 });
  assert.ok(withDed.tax < noDed.tax);
});
test('专项附加扣除不能为负', () => {
  assert.equal(payslip(20000, policy, '310000', 2026, { special: -1 }).reason, 'bad_special_deduction');
});

// ---------- 第四条：年终奖两种方式 ----------

const bonusBrackets = [
  { upTo: 36000, rate: 0.03, deduct: 0 },
  { upTo: 144000, rate: 0.1, deduct: 2520 },
  { upTo: 300000, rate: 0.2, deduct: 16920 },
];
const annualBrackets = [
  { upTo: 36000, rate: 0.03, deduct: 0 },
  { upTo: 144000, rate: 0.1, deduct: 2520 },
  { upTo: 300000, rate: 0.2, deduct: 16920 },
  { upTo: 420000, rate: 0.25, deduct: 31920 },
  { upTo: 660000, rate: 0.3, deduct: 52920 },
  { upTo: 960000, rate: 0.35, deduct: 85920 },
  { upTo: Infinity, rate: 0.45, deduct: 181920 },
];
test('年终奖两种方式都给出', () => {
  const r = annualBonus(50000, { bonusBrackets, annualBrackets, annualTaxable: 60000 });
  assert.equal(typeof r.standalone, 'number');
  assert.equal(typeof r.merged, 'number');
});
test('两种方式税额不同时给出差额', () => {
  // 已有 2 万综合所得：并入后这笔奖金的增量税率被推高一档
  const r = annualBonus(50000, { bonusBrackets, annualBrackets, annualTaxable: 20000 });
  assert.ok(r.saving > 0);
});
test('单独计税按奖金级距全额算', () => {
  const r = annualBonus(36000, { bonusBrackets, annualBrackets, annualTaxable: 200000 });
  assert.equal(r.standalone, 1080); // 36000 × 3%
});
test('并入按综合所得税额增量算', () => {
  const r = annualBonus(36000, { bonusBrackets, annualBrackets, annualTaxable: 0 });
  assert.equal(r.merged, 1080);
});
test('系统不替员工选，只给对比', () => {
  const r = annualBonus(50000, { bonusBrackets, annualBrackets, annualTaxable: 100000 });
  assert.ok(['standalone', 'merged'].includes(r.better));
});
test('年终奖页面并列两种选项', () => {
  const r = annualBonus(50000, { bonusBrackets, annualBrackets, annualTaxable: 0 });
  const v = bonusView(r);
  assert.equal(v.options.length, 2);
  assert.equal(v.chosen, null);
  assert.equal(v.tax, null);
});
test('员工选了哪种就按哪种出数', () => {
  const r = annualBonus(50000, { bonusBrackets, annualBrackets, annualTaxable: 0 });
  assert.equal(bonusView(r, { choice: 'standalone' }).tax, r.standalone);
  assert.equal(bonusView(r, { choice: 'merged' }).tax, r.merged);
});

// ---------- 第二条：年度调整补缴 ----------

test('补缴规则枚举齐全', () => {
  assert.deepEqual(RETRO.NONE.sides, []);
  assert.deepEqual(RETRO.EMPLOYER_ONLY.sides, ['employer']);
  assert.deepEqual(RETRO.BOTH.sides, ['employee', 'employer']);
  assert.equal(RETRO.BOTH_RECENT.months, 3);
});
test('规则按城市配置', () => {
  assert.equal(retroRule('BOTH').key, 'BOTH');
  assert.equal(retroRule('EMPLOYER_ONLY').sides.length, 1);
  assert.equal(retroRule('NOPE').ok, false);
});
test('不补缴时没有明细', () => {
  const p = createPolicy([{ ...rows2026, retro: 'NONE' }, { ...rows2025 }]);
  const r = retroDues(p, '310000', 2026, { adjustmentMonth: 7, grossByMonth: { 3: 20000 } });
  assert.equal(r.ok, true);
  assert.equal(r.items.length, 0);
});
test('只补单位一侧，个人不补', () => {
  const p = createPolicy([shenzhen, { ...rows2025, city: '440300', year: 2025 }]);
  const r = retroDues(p, '440300', 2026, { adjustmentMonth: 7, grossByMonth: { 3: 40000 } });
  assert.ok(r.items.length > 0);
  const item = r.items[0];
  assert.equal(item.sides.employee, undefined);
  assert.ok(item.sides.employer > 0);
});
test('补几个月由规则定', () => {
  const p = createPolicy([{ ...rows2026, retro: 'BOTH_RECENT' }, rows2025]);
  const r = retroDues(p, '310000', 2026, { adjustmentMonth: 7, grossByMonth: { 1: 1000, 2: 1000, 4: 1000, 5: 1000 } });
  // 调整月 7 往前只补 3 个月：4、5、6 月；1、2 月不在范围
  assert.deepEqual(r.items.map((i) => i.month), [4, 5]);
  assert.equal(r.from, 4);
  assert.equal(r.to, 6);
});
test('单位与个人两侧都补时两侧都有数', () => {
  const p = createPolicy([rows2026, rows2025]);
  // 4 万在 2025 按 3.3 万上限，在 2026 按 3.6 万上限，基数上调就有差额
  const r = retroDues(p, '310000', 2026, { adjustmentMonth: 7, grossByMonth: { 5: 40000 } });
  const item = r.items[0];
  assert.ok(item.sides.employee > 0);
  assert.ok(item.sides.employer > 0);
});
test('补缴按新旧基数差额算，不是重新算全部', () => {
  const p = createPolicy([rows2026, rows2025]);
  // 2 万在两年的上下限之内，基数没变就不用补
  const r = retroDues(p, '310000', 2026, { adjustmentMonth: 7, grossByMonth: { 5: 20000 } });
  assert.equal(r.items.length, 0);
});
test('补缴明细里的基数就是当时两个版本的夹取结果', () => {
  const p = createPolicy([rows2026, rows2025]);
  const r = retroDues(p, '310000', 2026, { adjustmentMonth: 7, grossByMonth: { 5: 40000 } });
  const item = r.items[0];
  assert.equal(item.oldBase, 33000);
  assert.equal(item.newBase, 36000);
  assert.equal(item.diff, 3000);
  // 个人一侧的差额是 差额基数 × 个人费率，不是整月重算
  assert.equal(item.sides.employee, 315); // 3000 × (0.08 + 0.02 + 0.005)
});
test('费率同期调整时补缴差额按新旧费率各算各的', () => {
  const oldRates = { ...rates, pension: { employee: 0.07, employer: 0.14 } };
  const p = createPolicy([
    rows2026,
    { ...rows2025, rates: oldRates },
  ]);
  const r = retroDues(p, '310000', 2026, { adjustmentMonth: 7, grossByMonth: { 5: 20000 } });
  const item = r.items[0];
  assert.equal(item.diff, 0); // 基数没变
  // 但费率涨了，个人从 20000×0.095 变成 20000×0.105
  assert.equal(item.sides.employee, 200); // 20000 × 0.01
});
test('工资超过旧上限时，新上限上调才产生补缴', () => {
  const p = createPolicy([
    { ...rows2026, avgWageMonthly: 13000, version: 'CN-2026-v2' },
    rows2025,
  ]);
  const r = retroDues(p, '310000', 2026, { adjustmentMonth: 7, grossByMonth: { 3: 40000 } });
  const item = r.items[0];
  assert.equal(item.oldBase, 33000); // 2025 上限 11000×3
  assert.equal(item.newBase, 39000); // 2026 上限 13000×3
  assert.equal(item.diff, 6000);
});
test('上一年度没有配置时不猜，返回空', () => {
  const r = retroDues(policyNoPrior, '310000', 2026, { adjustmentMonth: 7, grossByMonth: { 3: 1000 } });
  assert.equal(r.ok, true);
  assert.equal(r.items.length, 0);
  assert.equal(r.reason, 'no_prior_policy');
});
test('上一年度配置不全时报错，不当成没有可补的', () => {
  const p = createPolicy([rows2026, { ...rows2025, baseCapFactor: 0 }]);
  const r = retroDues(p, '310000', 2026, { grossByMonth: { 3: 40000 } });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'prior_policy_incomplete');
  assert.equal(r.field, 'baseCapFactor');
});
test('补缴结果带出版本', () => {
  const p = createPolicy([rows2026, rows2025]);
  const r = retroDues(p, '310000', 2026, { adjustmentMonth: 7, grossByMonth: { 5: 40000 } });
  assert.equal(r.version, 'CN-2026-v1');
});

// ---------- 第五条：历史不重算 ----------

test('历史行版本不随配置更新而变', () => {
  const book = createPayrollBook();
  const jan = payslip(20000, policy, '310000', 2026);
  book.record({ employeeId: 'E1', month: '2026-01', slip: jan });
  // 年中配置更新，7 月起用新版本
  const v2 = createPolicy([{ ...rows2026, avgWageMonthly: 13000, version: 'CN-2026-v2' }], { version: 'CN-2026-v2' });
  const jul = payslip(20000, v2, '310000', 2026);
  book.record({ employeeId: 'E1', month: '2026-07', slip: jul });
  const list = book.list({ employeeId: 'E1' });
  assert.equal(list[0].policyVersion, 'CN-2026-v1');
  assert.equal(list[1].policyVersion, 'CN-2026-v2');
});
test('已申报的月不再重算', () => {
  const book = createPayrollBook();
  const jan = payslip(20000, policy, '310000', 2026);
  book.record({ employeeId: 'E1', month: '2026-01', slip: jan });
  const before = book.list({ month: '2026-01' })[0];
  const v2 = createPolicy([{ ...rows2026, avgWageMonthly: 13000, version: 'CN-2026-v2' }]);
  // 即使拿新配置来算同一月，账上那一行还是当时的数
  const redo = payslip(20000, v2, '310000', 2026);
  assert.equal(before.base, redo.base); // 20k 未触上限，两版基数相同
  assert.equal(before.policyVersion, 'CN-2026-v1');
});
test('扣缴行按人按月存，序号递增', () => {
  const book = createPayrollBook();
  book.record({ employeeId: 'E1', month: '2026-01', slip: payslip(10000, policy, '310000', 2026) });
  book.record({ employeeId: 'E2', month: '2026-01', slip: payslip(20000, policy, '310000', 2026) });
  const rows = book.list();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.seq), [1, 2]);
});
test('按人和月能查回明细', () => {
  const book = createPayrollBook();
  book.record({ employeeId: 'E1', month: '2026-01', slip: payslip(10000, policy, '310000', 2026) });
  assert.equal(book.list({ employeeId: 'E1', month: '2026-01' }).length, 1);
  assert.equal(book.list({ employeeId: 'E2' }).length, 0);
});
test('月份格式不对不能入账', () => {
  const book = createPayrollBook();
  const r = book.record({ employeeId: 'E1', month: '2026-1', slip: payslip(10000, policy, '310000', 2026) });
  assert.equal(r.reason, 'bad_month');
});
test('员工号缺失不能入账', () => {
  const book = createPayrollBook();
  const r = book.record({ month: '2026-01', slip: payslip(10000, policy, '310000', 2026) });
  assert.equal(r.reason, 'bad_employee');
});

// ---------- 页面、报表、审计 ----------

test('页面把工资单排成分组并给出依据版本', () => {
  const v = payslipView(payslip(20000, policy, '310000', 2026));
  assert.equal(v.ok, true);
  assert.deepEqual(Object.keys(v.fields), ['gross', 'base', 'employee', 'employer', 'taxable', 'tax', 'net']);
  assert.equal(v.audit.policyVersion, 'CN-2026-v1');
});
test('基数那行写出上下限', () => {
  const v = payslipView(payslip(20000, policy, '310000', 2026));
  const row = v.fields.base;
  assert.ok(row.note.includes('36000'));
  assert.ok(row.note.includes('7200'));
});
test('缺配置时页面不假装成功', () => {
  const v = payslipView(payslip(20000, policy, '110000', 2026));
  assert.equal(v.ok, false);
  assert.equal(v.reason, 'missing_policy');
});
test('导出报表带表头', () => {
  const book = createPayrollBook();
  book.record({ employeeId: 'E1', month: '2026-01', slip: payslip(20000, policy, '310000', 2026) });
  const csv = exportCsv(book.list());
  assert.equal(csv.split('\n')[0].includes('配置版本'), true);
});
test('报表每行带配置版本，审计能追溯', () => {
  const book = createPayrollBook();
  book.record({ employeeId: 'E1', month: '2026-01', slip: payslip(20000, policy, '310000', 2026) });
  const line = exportCsv(book.list()).split('\n')[1];
  assert.ok(line.includes('CN-2026-v1'));
});
test('字段里的逗号被转义', () => {
  const book = createPayrollBook();
  book.record({ employeeId: '王, 五', month: '2026-01', slip: payslip(20000, policy, '310000', 2026) });
  const line = exportCsv(book.list()).split('\n')[1];
  assert.ok(line.includes('"王, 五"'));
});
test('每一笔扣缴都能回答依据哪一版参数', () => {
  const slip = payslip(20000, policy, '310000', 2026);
  assert.equal(slip.policyVersion, 'CN-2026-v1');
  assert.equal(slip.config.city, '310000');
  assert.equal(slip.config.year, 2026);
});
test('账本可按人按月给出依据版本与费率', () => {
  const book = createPayrollBook();
  book.record({ employeeId: 'E1', month: '2026-01', slip: payslip(20000, policy, '310000', 2026) });
  const b = book.basis('E1', '2026-01');
  assert.equal(b.ok, true);
  assert.equal(b.policyVersion, 'CN-2026-v1');
  assert.equal(b.base, 20000);
  assert.equal(b.employeeRate, 0.105);
  assert.equal(b.employerRate, 0.255);
});
test('没入账就查不到依据', () => {
  assert.equal(createPayrollBook().basis('E1', '2026-01').reason, 'not_filed');
});
test('缺配置的工资单不能入账', () => {
  const book = createPayrollBook();
  const r = book.record({ employeeId: 'E1', month: '2026-01', slip: payslip(20000, policy, '110000', 2026) });
  assert.equal(r.ok, false);
});
test('社保基数夹取的算式不依赖任何常量', () => {
  // 同一段代码，换套倍数就换套上下限
  const a = clampBase(200000, { floor: 6000, cap: 30000 });
  const b = clampBase(200000, { floor: 8000, cap: 40000 });
  assert.equal(a, 30000);
  assert.equal(b, 40000);
});

// ---------- 配置不全与坏输入 ----------

test('配置缺费率不能当成零费率算', () => {
  const incomplete = {
    ...rows2026,
    rates: { pension: { employee: 0.08, employer: 0.16 }, medical: { employee: 0.02 } },
  };
  const bad = createPolicy([incomplete]);
  const r = payslip(20000, bad, '310000', 2026);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'incomplete_policy');
  assert.equal(r.field, 'rates.medical');
});
test('险种种类由配置定', () => {
  const twoKinds = createPolicy([{
    ...rows2026,
    rates: { pension: { employee: 0.08, employer: 0.16 }, medical: { employee: 0.02, employer: 0.09 } },
  }]);
  const slip = payslip(20000, twoKinds, '310000', 2026);
  assert.equal(slip.ok, true);
  assert.equal(slip.employee, 2000); // 20000 × (0.08 + 0.02)
  assert.equal(slip.employer, 5000); // 20000 × (0.16 + 0.09)
});
test('险种表为空算配置不全', () => {
  assert.equal(createPolicy([{ ...rows2026, rates: {} }]).limits('310000', 2026).field, 'rates');
});
test('顶档 upTo 写成 Infinity 是合法的配置', () => {
  const br = [...brackets, { upTo: Infinity, rate: 0.25, deduct: 2660 }];
  const p = createPolicy([{ ...rows2026, brackets: br }]);
  assert.equal(p.resolve('310000', 2026).ok, true);
});
test('级距里缺税率算配置不全', () => {
  const p = createPolicy([{ ...rows2026, brackets: [{ upTo: 3000, rate: 0.03 }] }]);
  assert.equal(p.resolve('310000', 2026).field, 'brackets');
});
test('配置目录能列出每城每年的版本', () => {
  assert.deepEqual(policy.catalog(), [
    { city: '310000', year: 2025, version: 'CN-2025-v1' },
    { city: '310000', year: 2026, version: 'CN-2026-v1' },
    { city: '440300', year: 2026, version: 'SZ-2026-v1' },
  ]);
});
test('下限倍数大于上限倍数算配置错误', () => {
  const bad = createPolicy([{ ...rows2026, baseFloorFactor: 4, baseCapFactor: 3 }]);
  assert.equal(bad.limits('310000', 2026).field, 'baseFactorOrder');
});
test('缺补缴规则不默认成不补', () => {
  const noRetro = createPolicy([{ ...rows2026, retro: undefined }, rows2025]);
  const r = retroDues(noRetro, '310000', 2026, { adjustmentMonth: 7, grossByMonth: { 3: 40000 } });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'missing_retro_rule');
});
test('年终奖缺级距时不硬算', () => {
  const r = annualBonus(50000, { annualBrackets });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'missing_bonus_brackets');
});
test('负数应发被拒', () => {
  assert.equal(payslip(-1, policy, '310000', 2026).reason, 'bad_gross');
});
test('应发不是数字被拒', () => {
  assert.equal(payslip('abc', policy, '310000', 2026).reason, 'bad_gross');
});
test('入账后改不动，改的是副本', () => {
  const book = createPayrollBook();
  book.record({ employeeId: 'E1', month: '2026-01', slip: payslip(20000, policy, '310000', 2026) });
  const c = book.list()[0];
  c.base = 1;
  assert.equal(book.list()[0].base, 20000);
});
test('未知补缴规则报错', () => {
  const p = createPolicy([{ ...rows2026, retro: 'WHATEVER' }, rows2025]);
  assert.equal(retroDues(p, '310000', 2026, { adjustmentMonth: 7, grossByMonth: { 3: 1 } }).reason, 'unknown_retro_rule');
});
test('自定义补缴规则可用', () => {
  const p = createPolicy([{ ...rows2026, retro: { sides: ['employer'], months: 2 } }, rows2025]);
  const r = retroDues(p, '310000', 2026, { adjustmentMonth: 7, grossByMonth: { 3: 40000, 5: 40000 } });
  assert.equal(r.items.length, 1); // 只补 5、6 两个月
  assert.equal(r.items[0].month, 5);
});
test('调整月不传时取自配置', () => {
  const p = createPolicy([{ ...rows2026, adjustmentMonth: 10, retro: 'BOTH' }, rows2025]);
  const r = retroDues(p, '310000', 2026, { grossByMonth: { 3: 40000, 9: 40000 } });
  assert.deepEqual(r.items.map((i) => i.month), [3, 9]);
  assert.equal(r.to, 9);
});
test('调整月为 1 月时没有可补的月份', () => {
  const p = createPolicy([{ ...rows2025, adjustmentMonth: 1 }, rows2025]);
  const r = retroDues(p, '310000', 2025, { grossByMonth: { 1: 40000 } });
  assert.deepEqual(r.items, []);
});
test('补缴只覆盖调整月之前，当月及以后不补', () => {
  const p = createPolicy([{ ...rows2026, adjustmentMonth: 7 }, rows2025]);
  const r = retroDues(p, '310000', 2026, { grossByMonth: { 7: 40000, 8: 40000 } });
  assert.equal(r.items.length, 0);
});
test('同一人同一月重复入账被拒', () => {
  const book = createPayrollBook();
  const slip = payslip(20000, policy, '310000', 2026);
  assert.equal(book.record({ employeeId: 'E1', month: '2026-01', slip }).ok, true);
  const again = book.record({ employeeId: 'E1', month: '2026-01', slip });
  assert.equal(again.ok, false);
  assert.equal(again.reason, 'already_filed');
});
test('更正走冲销，不碰原行', () => {
  const book = createPayrollBook();
  book.record({ employeeId: 'E1', month: '2026-01', slip: payslip(20000, policy, '310000', 2026) });
  const r = book.amend({ employeeId: 'E1', month: '2026-01', reason: '基数录错' });
  assert.equal(r.ok, true);
  assert.equal(r.row.reverses, 1);
  assert.equal(r.row.base, -20000);
  assert.equal(book.size, 2);
  assert.equal(book.list()[0].base, 20000); // 原行未动
});
test('没入账的月份不能冲销', () => {
  assert.equal(createPayrollBook().amend({ employeeId: 'E1', month: '2026-02' }).reason, 'not_filed');
});
test('冲销后可以入账更正后的工资单', () => {
  const book = createPayrollBook();
  book.record({ employeeId: 'E1', month: '2026-01', slip: payslip(20000, policy, '310000', 2026) });
  assert.equal(book.amend({ employeeId: 'E1', month: '2026-01' }).ok, true);
  const fixed = book.record({ employeeId: 'E1', month: '2026-01', slip: payslip(18000, policy, '310000', 2026) });
  assert.equal(fixed.ok, true);
  assert.equal(book.size, 3); // 原行 + 冲销 + 更正
  assert.equal(book.list().reduce((a, r) => a + r.base, 0), 18000); // 三行合计回到正确基数
});
test('报表里冲销行带出被冲序号', () => {
  const book = createPayrollBook();
  book.record({ employeeId: 'E1', month: '2026-01', slip: payslip(20000, policy, '310000', 2026) });
  book.amend({ employeeId: 'E1', month: '2026-01' });
  const lines = exportCsv(book.list()).split('\n');
  assert.equal(lines[0].includes('冲销原序号'), true);
  assert.ok(lines[2].endsWith(',1'));
});
