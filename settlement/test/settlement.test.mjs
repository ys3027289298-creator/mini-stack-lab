
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { period, accumulate, allocate, balanced } from '../src/settlement.mjs';

const D = (y, m, d) => Date.UTC(y, m - 1, d);
test('按月划分', () => {
  assert.equal(period(D(2026, 3, 5)), '2026-03');
});
test('按季划分', () => {
  assert.equal(period(D(2026, 5, 1), { cycle: 'quarter' }), '2026-Q2');
});
test('按天划分', () => {
  assert.equal(period(D(2026, 3, 5), { cycle: 'day' }), '2026-03-05');
});
test('未知周期返回 null', () => {
  assert.equal(period(D(2026, 3, 5), { cycle: 'x' }), null);
});
test('按周期累加', () => {
  const r = accumulate([{ at: D(2026, 3, 1), amount: 1 }, { at: D(2026, 3, 2), amount: 2 }]);
  assert.equal(r[0].amount, 3);
});
test('不同周期分开', () => {
  const r = accumulate([{ at: D(2026, 3, 1), amount: 1 }, { at: D(2026, 4, 1), amount: 2 }]);
  assert.equal(r.length, 2);
});
test('金额按分算不丢精度', () => {
  const r = accumulate([{ at: D(2026, 3, 1), amount: 0.1 }, { at: D(2026, 3, 2), amount: 0.2 }]);
  assert.equal(r[0].cents, 30);
});
test('按天数分摊', () => {
  assert.deepEqual(allocate(100, [1, 1, 1]), [33, 33, 34]);
});
test('分摊总和等于总额', () => {
  const r = allocate(1000, [10, 20, 30]);
  assert.equal(r.reduce((a, b) => a + b, 0), 1000);
});
test('零天数安全', () => {
  assert.deepEqual(allocate(100, [0, 0]), [0, 0]);
});
test('差额在容差内算平', () => {
  assert.equal(balanced(100, 100).ok, true);
});
test('差额超容差不平', () => {
  assert.equal(balanced(100, 99).ok, false);
});
