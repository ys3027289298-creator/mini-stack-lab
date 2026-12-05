
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canTransition, createOrder, createIdempotency, DEFAULT_PAYMENT_TIMEOUT_MS } from '../src/order.mjs';

test('支付超时常量为 30 分钟', () => {
  assert.equal(DEFAULT_PAYMENT_TIMEOUT_MS, 1800000);
});

test('未到支付超时：不关单', () => {
  let t = 0;
  const o = createOrder({ id: 'o1', amount: 100, now: () => t });
  t = DEFAULT_PAYMENT_TIMEOUT_MS - 1;
  assert.equal(o.checkTimeout().closed, false);
  assert.equal(o.state, 'created');
});

test('到支付超时：自动关单（created -> closed）', () => {
  let t = 0;
  const o = createOrder({ id: 'o1', amount: 100, now: () => t });
  t = DEFAULT_PAYMENT_TIMEOUT_MS;
  const r = o.checkTimeout();
  assert.equal(r.closed, true);
  assert.equal(r.reason, 'timeout');
  assert.equal(o.state, 'closed');
});

test('已支付订单不再超时关单', () => {
  let t = 0;
  const o = createOrder({ id: 'o1', amount: 100, now: () => t });
  o.move('paid');
  t = DEFAULT_PAYMENT_TIMEOUT_MS * 10;
  const r = o.checkTimeout();
  assert.equal(r.closed, false);
  assert.equal(r.reason, 'not_created');
});

test('关单后到达的支付回调被拒绝（closed 是终态）', () => {
  let t = 0;
  const o = createOrder({ id: 'o1', amount: 100, now: () => t });
  t = DEFAULT_PAYMENT_TIMEOUT_MS;
  o.checkTimeout();
  assert.equal(o.move('paid').ok, false);
});

test('关单是真实的状态流转，进历史', () => {
  let t = 0;
  const o = createOrder({ id: 'o1', amount: 100, now: () => t });
  t = DEFAULT_PAYMENT_TIMEOUT_MS;
  o.checkTimeout();
  assert.equal(o.history().at(-1).to, 'closed');
});

test('超时按创建时刻起算，不随调用时刻漂移', () => {
  let t = 1000;
  const o = createOrder({ id: 'o1', amount: 100, now: () => t });
  assert.equal(o.createdAt, 1000);
  assert.equal(o.checkTimeout().deadline, 1000 + DEFAULT_PAYMENT_TIMEOUT_MS);
  t += 5; // 中途做了别的事
  assert.equal(o.checkTimeout().deadline, 1000 + DEFAULT_PAYMENT_TIMEOUT_MS);
});

test('自定义支付超时', () => {
  let t = 0;
  const o = createOrder({ id: 'o1', amount: 100, now: () => t, timeoutMs: 60_000 });
  t = 60_000;
  assert.equal(o.checkTimeout().closed, true);
  assert.equal(o.timeoutMs, 60_000);
});
