
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStore, oversold, reorderPoint } from '../src/inventory.mjs';

test('设置库存', () => {
  const s = createStore();
  s.set('a', 10);
  assert.equal(s.get('a'), 10);
});
test('预留减少可用量', () => {
  const s = createStore();
  s.set('a', 10);
  s.reserve('a', 3);
  assert.equal(s.available('a'), 7);
});
test('预留不改变总库存', () => {
  const s = createStore();
  s.set('a', 10);
  s.reserve('a', 3);
  assert.equal(s.get('a'), 10);
});
test('库存不足时拒绝', () => {
  const s = createStore();
  s.set('a', 2);
  assert.equal(s.reserve('a', 5).reason, 'short');
});
test('非法数量拒绝', () => {
  const s = createStore();
  s.set('a', 2);
  assert.equal(s.reserve('a', 0).reason, 'bad_qty');
});
test('确认扣减总库存', () => {
  const s = createStore();
  s.set('a', 10);
  s.reserve('a', 3);
  s.commit('a', 3);
  assert.equal(s.get('a'), 7);
});
test('确认后可用量恢复', () => {
  const s = createStore();
  s.set('a', 10);
  s.reserve('a', 3);
  s.commit('a', 3);
  assert.equal(s.available('a'), 7);
});
test('未预留不能确认', () => {
  const s = createStore();
  s.set('a', 10);
  assert.equal(s.commit('a', 3).reason, 'not_reserved');
});
test('释放后可用量回来', () => {
  const s = createStore();
  s.set('a', 10);
  s.reserve('a', 3);
  s.release('a', 3);
  assert.equal(s.available('a'), 10);
});
test('释放不改总库存', () => {
  const s = createStore();
  s.set('a', 10);
  s.reserve('a', 3);
  s.release('a', 3);
  assert.equal(s.get('a'), 10);
});
test('未预留不能释放', () => {
  const s = createStore();
  s.set('a', 1);
  assert.equal(s.release('a', 1).reason, 'not_reserved');
});
test('超卖判定', () => {
  assert.equal(oversold(10, 12).by, 2);
});
test('未超卖', () => {
  assert.equal(oversold(10, 10).oversold, false);
});
test('补货点含安全天数', () => {
  assert.equal(reorderPoint(10, 5, { safetyDays: 3 }), 80);
});
