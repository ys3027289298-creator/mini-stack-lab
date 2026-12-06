
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validate, total, split, duplicate } from '../src/reimburse.mjs';

const policy = { categoryLimit: { travel: 2000 }, receiptNumberAbove: 200 };
const ok = { amount: 100, receipt: 'r', date: '2026-01-01', category: 'meal' };
test('合规票据通过', () => {
  assert.equal(validate(ok, policy).ok, true);
});
test('超类别限额被拒', () => {
  const r = validate({ ...ok, category: 'travel', amount: 3000 }, policy);
  assert.ok(r.errors.some((e) => e.reason === 'over_category_limit'));
});
test('缺票据被拒', () => {
  const r = validate({ ...ok, receipt: null }, policy);
  assert.ok(r.errors.some((e) => e.reason === 'missing'));
});
test('大额需要发票号', () => {
  const r = validate({ ...ok, amount: 500 }, policy);
  assert.ok(r.errors.some((e) => e.reason === 'required_above'));
});
test('大额有发票号通过', () => {
  const r = validate({ ...ok, amount: 500, receiptNo: 'N1' }, policy);
  assert.ok(!r.errors.some((e) => e.reason === 'required_above'));
});
test('日期格式错误', () => {
  assert.ok(!validate({ ...ok, date: '2026/1/1' }, policy).ok);
});
test('汇总按分累加', () => {
  assert.equal(total([{ amount: 0.1 }, { amount: 0.2 }]).cents, 30);
});
test('多币种按汇率换算', () => {
  assert.equal(total([{ amount: 10, currency: 'USD' }], { rate: { USD: 7 } }).amount, 70);
});
test('拆分总和不变', () => {
  assert.equal(split(100, [1, 1, 1]).reduce((a, b) => a + b, 0), 100);
});
test('拆分余数给最后一笔', () => {
  assert.deepEqual(split(100, [1, 1, 1]), [33, 33, 34]);
});
test('空项目返回空', () => {
  assert.deepEqual(split(100, []), []);
});
test('同发票号判重', () => {
  assert.equal(duplicate([{ receiptNo: 'N1' }], { receiptNo: 'N1' }), true);
});
test('不同发票号不判重', () => {
  assert.equal(duplicate([{ receiptNo: 'N1' }], { receiptNo: 'N2' }), false);
});
