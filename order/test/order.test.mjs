
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canTransition, createOrder, createIdempotency } from '../src/order.mjs';

test('创建可到已支付', () => {
  assert.equal(canTransition('created', 'paid'), true);
});
test('创建不能直接到已发货', () => {
  assert.equal(canTransition('created', 'shipped'), false);
});
test('已完成是终态', () => {
  assert.equal(canTransition('done', 'refunding'), false);
});
test('状态流转', () => {
  const o = createOrder({ id: 'o1', amount: 100 });
  assert.equal(o.move('paid').ok, true);
  assert.equal(o.state, 'paid');
});
test('非法流转被拒', () => {
  const o = createOrder({ id: 'o1', amount: 100 });
  assert.equal(o.move('shipped').reason, 'illegal');
});
test('重复流转幂等', () => {
  const o = createOrder({ id: 'o1', amount: 100 });
  o.move('paid');
  assert.equal(o.move('paid').idempotent, true);
});
test('历史记录', () => {
  const o = createOrder({ id: 'o1', amount: 100 });
  o.move('cancelled');
  assert.equal(o.history()[0].to, 'cancelled');
});
test('幂等执行一次', () => {
  const idem = createIdempotency();
  let n = 0;
  const r1 = idem.once('k', () => { n++; return 1; });
  const r2 = idem.once('k', () => { n++; return 2; });
  assert.equal(n, 1);
  assert.equal(r2.replay, true);
  assert.equal(r1.value, r2.value);
});
test('不同 key 各自执行', () => {
  const idem = createIdempotency();
  let n = 0;
  idem.once('a', () => n++);
  idem.once('b', () => n++);
  assert.equal(n, 2);
});
