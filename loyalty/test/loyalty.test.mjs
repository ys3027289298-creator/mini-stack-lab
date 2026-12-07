
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { earn, tier, spend } from '../src/loyalty.mjs';

test('消费得积分', () => {
  assert.equal(earn(0, 100).balance, 100);
});
test('按倍率得积分', () => {
  assert.equal(earn(0, 100, 2).balance, 200);
});
test('小数向下取整', () => {
  assert.equal(earn(0, 10, 0.5).balance, 5);
});
test('高累计是金', () => {
  assert.equal(tier(20000), 'gold');
});
test('中是银', () => {
  assert.equal(tier(5000), 'silver');
});
test('低是基础', () => {
  assert.equal(tier(100), 'basic');
});
test('先扣快到期的', () => {
  const r = spend([{ points: 10, expiresAt: 100 }, { points: 10, expiresAt: 5 }], 5, 0);
  assert.equal(r.lots.find((l) => l.expiresAt === 5).points, 5);
});
test('过期的不参与', () => {
  assert.equal(spend([{ points: 10, expiresAt: 1 }], 5, 100).ok, false);
});
test('不够时给剩余', () => {
  assert.equal(spend([{ points: 2, expiresAt: 100 }], 5, 0).left, 3);
});
