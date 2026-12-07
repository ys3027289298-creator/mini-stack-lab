
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { usable, apply, stack, expiring } from '../src/voucher.mjs';

test('有效期内可用', () => {
  assert.equal(usable({ amount: 10 }, { amount: 100 }, 0).ok, true);
});
test('过期不可用', () => {
  assert.equal(usable({ expiresAt: 1 }, { amount: 100 }, 100).reason, 'expired');
});
test('已用不可用', () => {
  assert.equal(usable({ used: true }, { amount: 100 }, 0).reason, 'used');
});
test('未达门槛不可用', () => {
  assert.equal(usable({ threshold: 200 }, { amount: 100 }, 0).reason, 'below_threshold');
});
test('抵扣金额', () => {
  assert.equal(apply({ amount: 10 }, { amount: 100 }).discount, 10);
});
test('抵扣不超过订单金额', () => {
  assert.equal(apply({ amount: 500 }, { amount: 100 }).discount, 100);
});
test('应付金额', () => {
  assert.equal(apply({ amount: 10 }, { amount: 100 }).payable, 90);
});
test('同类券只用一张', () => {
  const r = stack([{ id: 1, amount: 10, kind: 'a' }, { id: 2, amount: 5, kind: 'a' }], { amount: 100 });
  assert.equal(r.used.length, 1);
});
test('不同类券可叠加', () => {
  const r = stack([{ id: 1, amount: 10, kind: 'a' }, { id: 2, amount: 5, kind: 'b' }], { amount: 100 });
  assert.equal(r.used.length, 2);
});
test('临期提示', () => {
  assert.equal(expiring({ expiresAt: 2 * 86400000 }, 0).soon, true);
});
test('远未到期不提示', () => {
  assert.equal(expiring({ expiresAt: 30 * 86400000 }, 0).soon, false);
});
