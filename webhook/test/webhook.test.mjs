
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDispatcher, signPayload } from '../src/webhook.mjs';

test('2xx 视为成功', () => {
  assert.equal(createDispatcher().classify(200), 'ok');
});
test('5xx 可重试', () => {
  assert.equal(createDispatcher().classify(503), 'retry');
});
test('429 可重试', () => {
  assert.equal(createDispatcher().classify(429), 'retry');
});
test('4xx 不重试', () => {
  assert.equal(createDispatcher().classify(400), 'drop');
});

test('首次成功', async () => {
  const d = createDispatcher();
  const r = await d.deliver({ url: 'u', payload: {} }, async () => 200);
  assert.equal(r.attempts, 1);
});
test('失败后重试成功', async () => {
  const d = createDispatcher();
  let n = 0;
  const r = await d.deliver({ url: 'u', payload: {} }, async () => (n++ === 0 ? 503 : 200));
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
});
test('4xx 立即放弃', async () => {
  const d = createDispatcher();
  const r = await d.deliver({ url: 'u', payload: {} }, async () => 400);
  assert.equal(r.reason, 'rejected');
});
test('重试用尽', async () => {
  const d = createDispatcher({ maxAttempts: 2 });
  const r = await d.deliver({ url: 'u', payload: {} }, async () => 500);
  assert.equal(r.reason, 'exhausted');
  assert.equal(r.attempts, 2);
});
test('异常也算失败', async () => {
  const d = createDispatcher({ maxAttempts: 1 });
  const r = await d.deliver({ url: 'u', payload: {} }, async () => { throw new Error('net'); });
  assert.equal(r.reason, 'exhausted');
});
test('记录投递历史', async () => {
  const d = createDispatcher();
  await d.deliver({ url: 'u', payload: {} }, async () => 200);
  assert.equal(d.history().length, 1);
});

test('签名确定', () => {
  assert.equal(signPayload({ a: 1 }, 'k', 100).sig, signPayload({ a: 1 }, 'k', 100).sig);
});
test('时间戳不同签名不同', () => {
  assert.notEqual(signPayload({ a: 1 }, 'k', 100).sig, signPayload({ a: 1 }, 'k', 101).sig);
});
test('载荷不同签名不同', () => {
  assert.notEqual(signPayload({ a: 1 }, 'k', 1).sig, signPayload({ a: 2 }, 'k', 1).sig);
});
