
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { split, mixed, rateOf, period } from '../src/tax.mjs';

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
