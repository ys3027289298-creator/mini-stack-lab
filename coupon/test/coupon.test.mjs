
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applicable, discount, best, allocate } from '../src/coupon.mjs';

test('过了有效期不可用', () => {
  assert.equal(applicable({ expiredAt: 10 }, { now: 20, amount: 100 }).reason, 'expired');
});
test('低于门槛不可用', () => {
  assert.equal(applicable({ minAmount: 200 }, { amount: 100, now: 0 }).reason, 'below_min');
});
test('范围不符不可用', () => {
  assert.equal(applicable({ scope: ['a'] }, { scope: 'b', amount: 100, now: 0 }).reason, 'scope');
});
test('不可叠加时已有券则不适用', () => {
  assert.equal(applicable({ stackable: false }, { amount: 100, now: 0, applied: ['x'] }).reason, 'no_stack');
});
test('满足条件可用', () => {
  assert.equal(applicable({}, { amount: 100, now: 0 }).ok, true);
});
test('满减不超过订单金额', () => {
  assert.equal(discount({ type: 'reduce', value: 500 }, 100), 100);
});
test('满减正常', () => {
  assert.equal(discount({ type: 'reduce', value: 30 }, 100), 30);
});
test('折扣按比例', () => {
  assert.equal(discount({ type: 'percent', value: 0.8 }, 100), 20);
});
test('折扣有封顶', () => {
  assert.equal(discount({ type: 'percent', value: 0.5, maxOff: 10 }, 100), 10);
});
test('未知类型不优惠', () => {
  assert.equal(discount({ type: 'x' }, 100), 0);
});
test('可叠加时优惠累加', () => {
  const r = best([{ id: 'a', type: 'reduce', value: 10 }, { id: 'b', type: 'reduce', value: 30 }], { amount: 100, now: 0 });
  assert.equal(r.off, 40);
});
test('不可叠加时只能单用', () => {
  const r = best([
    { id: 'a', type: 'reduce', value: 10, stackable: false },
    { id: 'b', type: 'reduce', value: 30, stackable: false },
  ], { amount: 100, now: 0 });
  assert.equal(r.off, 30);
  assert.equal(r.ids.length, 1);
});
test('互斥组只能选一个', () => {
  const r = best([
    { id: 'a', type: 'reduce', value: 10, group: 'g' },
    { id: 'b', type: 'reduce', value: 30, group: 'g' },
  ], { amount: 100, now: 0 });
  assert.equal(r.ids.length, 1);
});
test('可叠加时都算上', () => {
  const r = best([
    { id: 'a', type: 'reduce', value: 10 },
    { id: 'b', type: 'reduce', value: 20 },
  ], { amount: 100, now: 0 });
  assert.equal(r.off, 30);
});
test('不适用券被排除', () => {
  const r = best([{ id: 'a', type: 'reduce', value: 50, minAmount: 500 }], { amount: 100, now: 0 });
  assert.equal(r.off, 0);
});
test('分摊按比例', () => {
  const r = allocate(30, [{ amount: 100 }, { amount: 200 }]);
  assert.deepEqual(r.map((x) => x.share), [10, 20]);
});
test('总额为零安全', () => {
  assert.equal(allocate(30, [{ amount: 0 }])[0].share, 0);
});
