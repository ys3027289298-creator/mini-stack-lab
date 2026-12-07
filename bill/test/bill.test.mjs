
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { period, lines, total, overdue } from '../src/bill.mjs';

test('按周期分段', () => {
  assert.equal(period(31 * 86400000, 30).index, 1);
});
test('周期起点对齐', () => {
  assert.equal(period(31 * 86400000, 30).from, 30 * 86400000);
});
test('明细按分', () => {
  assert.equal(lines([{ amount: 1.5 }])[0].cents, 150);
});
test('退款为负', () => {
  assert.equal(total([{ amount: 10 }, { amount: -3 }]).cents, 700);
});
test('空明细为零', () => {
  assert.equal(total([]).cents, 0);
});
test('未到期不逾期', () => {
  assert.equal(overdue({ dueAt: 1000 }, 500).overdue, false);
});
test('过了宽限期算逾期', () => {
  assert.equal(overdue({ dueAt: 0 }, 10 * 86400000, 7).overdue, true);
});
test('逾期天数', () => {
  assert.equal(overdue({ dueAt: 0 }, 10 * 86400000, 7).days, 3);
});
