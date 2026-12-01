
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOrder, verifyCallback, reconcile } from '../src/payment.mjs';

test('初始 created', () => {
  assert.equal(createOrder({ id: 1, amount: 100 }).state, 'created');
});
test('created 可以到 paid', () => {
  const o = createOrder({ id: 1, amount: 100 });
  assert.equal(o.transition('paid').ok, true);
});
test('跳步被拒', () => {
  const o = createOrder({ id: 1, amount: 100 });
  assert.equal(o.transition('refunded').reason, 'illegal');
});
test('未知状态被拒', () => {
  assert.equal(createOrder({ id: 1, amount: 1 }).transition('nope').reason, 'unknown_state');
});
test('paid 可以退款', () => {
  const o = createOrder({ id: 1, amount: 1 });
  o.transition('paid');
  assert.equal(o.transition('refunding').ok, true);
});
test('refunded 是终态', () => {
  const o = createOrder({ id: 1, amount: 1 });
  o.transition('paid'); o.transition('refunding'); o.transition('refunded');
  assert.equal(o.transition('paid').ok, false);
});
test('历史记录变化', () => {
  const o = createOrder({ id: 1, amount: 1 });
  o.transition('paid', 'cb');
  assert.equal(o.history()[0].to, 'paid');
});

test('回调验证通过', () => {
  const o = createOrder({ id: 'o1', amount: 100 });
  assert.equal(verifyCallback(o, { orderId: 'o1', amount: 100 }, () => true).ok, true);
});
test('签名错被拒', () => {
  const o = createOrder({ id: 'o1', amount: 100 });
  assert.equal(verifyCallback(o, { orderId: 'o1', amount: 100 }, () => false).reason, 'bad_signature');
});
test('订单号不符被拒', () => {
  const o = createOrder({ id: 'o1', amount: 100 });
  assert.equal(verifyCallback(o, { orderId: 'o2', amount: 100 }, () => true).reason, 'order_mismatch');
});
test('金额不符被拒', () => {
  const o = createOrder({ id: 'o1', amount: 100 });
  assert.equal(verifyCallback(o, { orderId: 'o1', amount: 1 }, () => true).reason, 'amount_mismatch');
});

test('对账无差异', () => {
  assert.deepEqual(reconcile([{ id: 1, amount: 10, state: 'paid' }], [{ id: 1, amount: 10, state: 'paid' }]), []);
});
test('本地有渠道无', () => {
  assert.equal(reconcile([{ id: 1, amount: 10, state: 'paid' }], [])[0].type, 'missing_remote');
});
test('渠道有本地无', () => {
  assert.equal(reconcile([], [{ id: 2, amount: 10, state: 'paid' }])[0].type, 'missing_local');
});
test('金额不一致', () => {
  const r = reconcile([{ id: 1, amount: 10, state: 'paid' }], [{ id: 1, amount: 20, state: 'paid' }]);
  assert.equal(r[0].type, 'amount');
});
test('状态不一致', () => {
  const r = reconcile([{ id: 1, amount: 10, state: 'paid' }], [{ id: 1, amount: 10, state: 'failed' }]);
  assert.equal(r[0].type, 'state');
});
