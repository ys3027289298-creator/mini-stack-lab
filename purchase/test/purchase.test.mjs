
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reserve, expired, transition } from '../src/purchase.mjs';

test('库存够可占', () => {
  assert.equal(reserve(5, 2).ok, true);
});
test('占用后库存减少', () => {
  assert.equal(reserve(5, 2).stock, 3);
});
test('库存不够拒绝', () => {
  assert.equal(reserve(1, 2).reason, 'not_enough');
});
test('超时判定', () => {
  assert.equal(expired(0, 9999, 1000).expired, true);
});
test('未超时', () => {
  assert.equal(expired(0, 100, 1000).expired, false);
});
test('剩余时间不为负', () => {
  assert.equal(expired(0, 9999, 1000).left, 0);
});
test('创建可转已付', () => {
  assert.equal(transition('created', 'paid').ok, true);
});
test('已付不能回创建', () => {
  assert.equal(transition('paid', 'created').ok, false);
});
test('取消后不能再走', () => {
  assert.equal(transition('canceled', 'paid').ok, false);
});
