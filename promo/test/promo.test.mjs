
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eligible, stack, best } from '../src/promo.mjs';

test('达门槛可用', () => {
  assert.equal(eligible({ threshold: 100 }, { amount: 200 }).ok, true);
});
test('未达门槛不可用', () => {
  assert.equal(eligible({ threshold: 300 }, { amount: 200 }).reason, 'below_threshold');
});
test('用过的不可用', () => {
  assert.equal(eligible({ used: true }, { amount: 999 }).reason, 'used');
});
test('同类只留一张', () => {
  assert.equal(stack([{ kind: 'a' }, { kind: 'a' }]).length, 1);
});
test('不同类都留', () => {
  assert.equal(stack([{ kind: 'a' }, { kind: 'b' }]).length, 2);
});
test('无类都可叠加', () => {
  assert.equal(stack([{}, {}]).length, 2);
});
test('挑减免最多的', () => {
  const r = best([{ id: 1, value: 10, kind: 'a' }, { id: 2, value: 30, kind: 'a' }], 100);
  assert.deepEqual(r.pick, [2]);
});
test('减免不超过订单额', () => {
  const r = best([{ id: 1, value: 999 }], 100);
  assert.equal(r.discount, 100);
});
