
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  split,
  mixed,
  rateOf,
  period,
  taxFromNet,
  taxFromGross,
  orderTax,
  allocateTailToLast,
  classifyTreatment,
  TREATMENT,
  declarationRows,
  taxPeriod,
  crossPeriod,
  summarizeByPeriod,
} from '../src/tax.mjs';

// ---- 原有自检（保持不变） ----
test('价外税加在总额上', () => {
  const r = split(100, 0.13);
  assert.equal(r.gross, 113);
});
test('价外税净额不变', () => {
  assert.equal(split(100, 0.13).net, 100);
});
test('价内税拆分', () => {
  const r = split(113, 0.13, { inclusive: true });
  assert.equal(r.net, 100);
});
test('价内税余额为税', () => {
  const r = split(113, 0.13, { inclusive: true });
  assert.equal(r.tax, 13);
});
test('多税率汇总', () => {
  const r = mixed([{ amount: 100, rate: 0.13 }, { amount: 100, rate: 0.06 }]);
  assert.ok(r.tax > 0);
});
test('多税率总额等于各项之和', () => {
  const r = mixed([{ amount: 100, rate: 0.13 }, { amount: 100, rate: 0.06 }]);
  // 100 加 13% 是 113，100 加 6% 是 106，两项合计 219
  assert.ok(Math.abs(r.gross - 219) < 0.01);
});
test('按类目取税率', () => {
  assert.equal(rateOf('food', { food: 0.06 }).rate, 0.06);
});
test('未配置的默认缺失', () => {
  assert.equal(rateOf('x', {}).source, 'missing');
});
test('可给兜底税率', () => {
  assert.equal(rateOf('x', {}, { fallback: 0.13 }).rate, 0.13);
});
test('期间按月', () => {
  assert.equal(period('2026-01-15'), '2026-01');
});

// ---- 整改一：金额语义显式，两个独立入口 ----
test('不含税入口：净额×税率=税额，净额+税=含税', () => {
  assert.deepEqual(taxFromNet(100, 0.13), { net: 100, tax: 13, gross: 113 });
  assert.deepEqual(taxFromNet(100, 0.06), { net: 100, tax: 6, gross: 106 });
});
test('含税入口：除数是 1+税率，倒推净额与税额', () => {
  assert.deepEqual(taxFromGross(113, 0.13), { net: 100, tax: 13, gross: 113 });
  assert.deepEqual(taxFromGross(106, 0.06), { net: 100, tax: 6, gross: 106 });
  assert.deepEqual(taxFromGross(1130, 0.13), { net: 1000, tax: 130, gross: 1130 });
});
test('两个入口对同一笔业务闭环一致', () => {
  const ex = taxFromNet(100, 0.13); // 不含税 100 -> 含税 113
  const inb = taxFromGross(ex.gross, 0.13); // 含税 113 倒推
  assert.equal(inb.net, ex.net);
  assert.equal(inb.tax, ex.tax);
});
test('两个入口的恒等式在多档税率下都成立（按分核对）', () => {
  for (const rate of [0.13, 0.09, 0.06, 0.03, 0.01, 0]) {
    const a = taxFromNet(1234.56, rate);
    assert.equal(Math.round(a.gross * 100), Math.round((a.net + a.tax) * 100));
    const b = taxFromGross(2345.67, rate);
    assert.equal(Math.round(b.gross * 100), Math.round((b.net + b.tax) * 100));
  }
});
test('旧统一入口的 inclusive 参数仍是含税语义', () => {
  assert.deepEqual(split(113, 0.13, { inclusive: true }), taxFromGross(113, 0.13));
  assert.deepEqual(split(100, 0.13), taxFromNet(100, 0.13));
});

// ---- 整改二：按分整数运算，尾差归最后一笔 ----
test('尾差分配：合计与逐笔的差计入最后一笔', () => {
  // 两行逐笔四舍五入各 7 分（0.50×13%=6.5 进 7），合计口径 1.00×13%=13 分
  assert.deepEqual(allocateTailToLast([7, 7], 13), [7, 6]);
  assert.deepEqual(allocateTailToLast([199, 199], 400), [199, 201]);
  assert.deepEqual(allocateTailToLast([], 0), []);
});
test('订单尾差案例：两行 0.50 元 13%，尾差 -1 分落在最后一行', () => {
  const o = orderTax([
    { amount: 0.5, rate: 0.13 },
    { amount: 0.5, rate: 0.13 },
  ]);
  assert.equal(o.taxCents, 13); // 订单总额 1.00 × 13%
  assert.deepEqual(o.lines.map((l) => l.taxCents), [7, 6]);
  assert.equal(o.lines[0].tailCents, 0);
  assert.equal(o.lines[1].tailCents, -1);
  assert.equal(o.tax, 0.13);
  assert.equal(o.reconciled, true);
  // Σ 行税额与订单税额严格相等（分）
  assert.equal(o.lines.reduce((sum, l) => sum + l.taxCents, 0), o.taxCents);
  // 每行保持 含税 = 不含税 + 税
  for (const line of o.lines) {
    assert.equal(line.grossCents, line.netCents + line.taxCents);
  }
});
test('尾差规则下订单合计恒等式成立', () => {
  const o = orderTax([
    { amount: 12.34, rate: 0.13 },
    { amount: 56.78, rate: 0.13 },
    { amount: 90.12, rate: 0.13 },
  ]);
  assert.equal(o.taxCents, o.lines.reduce((sum, l) => sum + l.taxCents, 0));
  assert.equal(o.grossCents, o.netCents + o.taxCents);
});

// ---- 整改三：混合税率逐项算再汇总 ----
test('混合税率：逐项税额相加，不用加权平均', () => {
  const o = orderTax([
    { amount: 1000, rate: 0.13 }, // 130.00
    { amount: 100, rate: 0.06 }, // 6.00
  ]);
  assert.equal(o.net, 1100);
  assert.equal(o.tax, 136);
  assert.equal(o.gross, 1236);
  assert.deepEqual(o.lines.map((l) => l.taxCents), [13000, 600]);
});
test('混合税率反例：简单平均税率 9.5% 算出 104.5，与正确值差三成', () => {
  const correct = orderTax([
    { amount: 1000, rate: 0.13 },
    { amount: 100, rate: 0.06 },
  ]).tax;
  const naiveAverage = 1100 * ((0.13 + 0.06) / 2); // 错误做法：拿总额乘平均税率
  assert.equal(correct, 136);
  assert.ok(Math.abs(correct - naiveAverage) > 30); // 相差 31.5 元
  assert.notEqual(Math.round(correct * 100), Math.round(naiveAverage * 100));
});
test('旧 mixed 接口同样按分整数逐项汇总', () => {
  assert.deepEqual(
    mixed([
      { amount: 1000, rate: 0.13 },
      { amount: 100, rate: 0.06 },
    ]),
    { net: 1100, tax: 136, gross: 1236 },
  );
});

// ---- 整改四：价内税倒推除数为 1+税率（已并入入口测试，这里锁回归） ----
test('价内税大额倒推不再差近十倍', () => {
  const r = taxFromGross(100000, 0.13); // 含税 10 万
  assert.equal(r.net, 88495.58); // 100000 / 1.13 ≈ 88495.58（四舍五入到分）
  assert.equal(r.tax, 11504.42);
  assert.equal(Math.round((r.net + r.tax) * 100), 10000000);
});

// ---- 整改五：免税与零税率用不同标记 ----
test('免税与零税率归一化为不同标记', () => {
  assert.equal(classifyTreatment({ rate: 0, exempt: true }).treatment, TREATMENT.EXEMPT);
  assert.equal(classifyTreatment({ rate: 0, zeroRated: true }).treatment, TREATMENT.ZERO_RATED);
  assert.equal(classifyTreatment({ rate: 0, treatment: 'exempt' }).treatment, 'exempt');
  assert.equal(classifyTreatment({ rate: 0, treatment: 'zero' }).treatment, 'zero_rated');
});
test('裸 0 税率是未标记歧义，不能默认成免税或零税率', () => {
  const c = classifyTreatment({ rate: 0 });
  assert.equal(c.treatment, TREATMENT.UNMARKED_ZERO);
  assert.equal(c.ambiguous, true);
});
test('申报表按标记分行：免税不抵扣、零税率可抵扣', () => {
  const o = orderTax([
    { amount: 100, rate: 0.13 },
    { amount: 100, rate: 0, treatment: 'exempt' },
    { amount: 100, rate: 0, treatment: 'zero_rated' },
  ]);
  assert.equal(o.lines[1].treatment, 'exempt');
  assert.equal(o.lines[2].treatment, 'zero_rated');
  assert.notEqual(o.lines[1].treatment, o.lines[2].treatment);

  const rows = declarationRows(o.lines);
  assert.equal(rows.length, 3);
  const byTreatment = Object.fromEntries(rows.map((r) => [r.treatment, r]));
  assert.equal(byTreatment.taxable.tax, 13);
  assert.equal(byTreatment.exempt.tax, 0);
  assert.equal(byTreatment.exempt.inputDeductible, false);
  assert.equal(byTreatment.zero_rated.tax, 0);
  assert.equal(byTreatment.zero_rated.inputDeductible, true);
});
test('未标记零税率进 unmarked_zero 行，不冒充免税/零税率', () => {
  const rows = declarationRows(orderTax([{ amount: 100, rate: 0 }]).lines);
  assert.equal(rows[0].treatment, TREATMENT.UNMARKED_ZERO);
  assert.equal(rows[0].tax, 0);
});

// ---- 整改六：跨期归属以收入确认时间为准 ----
test('归属期取收入确认时间，不是开票时间', () => {
  assert.equal(taxPeriod({ invoiceDate: '2026-01-20', revenueDate: '2026-02-05' }), '2026-02');
  assert.equal(crossPeriod({ invoiceDate: '2026-01-20', revenueDate: '2026-02-05' }), true);
  assert.equal(crossPeriod({ invoiceDate: '2026-01-20', revenueDate: '2026-01-28' }), false);
  // 没有收入确认时间时才退回开票时间
  assert.equal(taxPeriod({ invoiceDate: '2026-01-20' }), '2026-01');
});
test('按收入确认期汇总：1 月开票 2 月确认的税额归 2 月', () => {
  const records = [
    { id: 'a', invoiceDate: '2026-01-10', revenueDate: '2026-01-10', taxCents: 1300 },
    { id: 'b', invoiceDate: '2026-01-20', revenueDate: '2026-02-05', taxCents: 600 },
    { id: 'c', invoiceDate: '2026-02-01', revenueDate: '2026-02-01', taxCents: 1300 },
  ];
  const summary = summarizeByPeriod(records);
  assert.deepEqual(
    summary.map((s) => [s.period, s.taxCents]),
    [
      ['2026-01', 1300], // 只有 1 月确认的 a
      ['2026-02', 1900], // b（1 月开票、2 月确认）+ c
    ],
  );
});

// ---- 验收：同一张订单算两次，税额完全一致（确定性） ----
test('同一张订单算两次给同样的结果', () => {
  const basket = [
    { amount: 0.5, rate: 0.13 },
    { amount: 1234.56, rate: 0.13 },
    { amount: 100, rate: 0.06 },
    { amount: 113, rate: 0.13, semantics: 'gross' },
    { amount: 50, rate: 0, treatment: 'exempt' },
    { amount: 200, rate: 0, treatment: 'zero_rated' },
  ];
  const first = orderTax(basket);
  const second = orderTax(basket);
  assert.deepEqual(second, first);
  assert.equal(second.tax, first.tax);
  assert.equal(second.taxCents, first.taxCents);
});
test('多组订单的勾稽关系与确定性总检', () => {
  const baskets = [
    [{ amount: 100, rate: 0.13 }],
    [{ amount: 0.5, rate: 0.13 }, { amount: 0.5, rate: 0.13 }],
    [{ amount: 1000, rate: 0.13 }, { amount: 100, rate: 0.06 }, { amount: 7.77, rate: 0.09 }],
    [{ amount: 113, rate: 0.13, semantics: 'gross' }, { amount: 212, rate: 0.06, semantics: 'gross' }],
    [{ amount: 1, rate: 0.13 }, { amount: 2, rate: 0.13 }, { amount: 3, rate: 0.13 }, { amount: 4, rate: 0.13 }],
  ];
  for (const basket of baskets) {
    const o = orderTax(basket);
    assert.equal(o.taxCents, o.lines.reduce((sum, l) => sum + l.taxCents, 0));
    assert.equal(o.grossCents, o.netCents + o.taxCents);
    for (const line of o.lines) {
      assert.equal(line.grossCents, line.netCents + line.taxCents);
    }
    assert.deepEqual(orderTax(basket), o);
  }
});
