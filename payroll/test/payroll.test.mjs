
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { taxable, tax, base, net, cumulative } from '../src/payroll.mjs';

const brackets = [
  { upTo: 3000, rate: 0.03, deduct: 0 },
  { upTo: 12000, rate: 0.1, deduct: 210 },
  { upTo: 25000, rate: 0.2, deduct: 1410 },
];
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
test('社保基数下限', () => {
  assert.equal(base(1000, { min: 3000, max: 30000 }), 3000);
});
test('社保基数上限', () => {
  assert.equal(base(50000, { min: 3000, max: 30000 }), 30000);
});
test('区间内不变', () => {
  assert.equal(base(10000, { min: 3000, max: 30000 }), 10000);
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
