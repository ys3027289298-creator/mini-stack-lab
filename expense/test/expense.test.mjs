
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { book, reserve, carryOver, rollup } from '../src/expense.mjs';

test('按期间归集', () => {
  const r = book([{ period: '2026-01', account: 'travel', amount: 100 }]);
  assert.equal(r[0].period, '2026-01');
});
test('同科目累加', () => {
  const r = book([{ period: 'p', account: 'a', amount: 1 }, { period: 'p', account: 'a', amount: 2 }]);
  assert.equal(r[0].accounts[0].amount, 3);
});
test('未给科目归到 other', () => {
  const r = book([{ period: 'p', amount: 1 }]);
  assert.equal(r[0].accounts[0].account, 'other');
});
test('预算内可占用', () => {
  assert.equal(reserve(10000, 2000, 3000).ok, true);
});
test('超预算被拒', () => {
  assert.equal(reserve(10000, 9000, 3000).reason, 'over_budget');
});
test('占用后剩余额度', () => {
  assert.equal(reserve(10000, 2000, 3000).left, 5000);
});
test('结转按比例', () => {
  assert.equal(carryOver(10000, { carryRatio: 0.5 }), 5000);
});
test('结转默认不保留', () => {
  assert.equal(carryOver(10000, {}), 0);
});
test('父科目汇总子科目', () => {
  const r = rollup([{ account: 'c1', cents: 100 }], [{ id: 'p1', children: ['c1'] }]);
  assert.equal(r.get('p1'), 100);
});
test('父科目含自身金额', () => {
  const r = rollup([{ account: 'p1', cents: 50 }, { account: 'c1', cents: 100 }], [{ id: 'p1', children: ['c1'] }]);
  assert.equal(r.get('p1'), 150);
});
