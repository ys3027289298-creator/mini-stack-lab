
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChannel, createReorderBuffer } from '../src/realtime.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('初始连接存活', () => {
  assert.equal(createChannel().tick(), 'alive');
});
test('心跳超时断开', () => {
  const c = clock();
  const ch = createChannel({ heartbeatMs: 100, now: c.now });
  c.tick(200);
  assert.equal(ch.tick(), 'timeout');
  assert.equal(ch.connected, false);
});
test('touch 续命', () => {
  const c = clock();
  const ch = createChannel({ heartbeatMs: 100, now: c.now });
  c.tick(80); ch.touch(); c.tick(80);
  assert.equal(ch.tick(), 'alive');
});
test('重连恢复', () => {
  const c = clock();
  const ch = createChannel({ heartbeatMs: 100, now: c.now });
  c.tick(200); ch.tick();
  assert.equal(ch.reconnect(), 'connected');
  assert.equal(ch.tick(), 'alive');
});
test('重复消息被拒', () => {
  const ch = createChannel();
  assert.equal(ch.receive({ id: 1 }).accepted, true);
  assert.equal(ch.receive({ id: 1 }).reason, 'duplicate');
});
test('断开时拒收', () => {
  const c = clock();
  const ch = createChannel({ heartbeatMs: 10, now: c.now });
  c.tick(100); ch.tick();
  assert.equal(ch.receive({ id: 1 }).reason, 'disconnected');
});
test('去重窗口有上限', () => {
  const ch = createChannel({ maxSeen: 2 });
  for (let i = 1; i <= 5; i++) ch.receive({ id: i });
  assert.equal(ch.seenCount(), 2);
});

test('顺序消息直接投递', () => {
  const b = createReorderBuffer();
  assert.deepEqual(b.push(1, 'a').deliver, ['a']);
});
test('乱序先缓存后补齐', () => {
  const b = createReorderBuffer();
  assert.deepEqual(b.push(2, 'b').deliver, []);
  assert.deepEqual(b.push(1, 'a').deliver, ['a', 'b']);
  assert.equal(b.next, 3);
});
test('重复旧消息被丢弃', () => {
  const b = createReorderBuffer();
  b.push(1, 'a');
  assert.deepEqual(b.push(1, 'a').deliver, []);
});
test('缺口超时后放弃', () => {
  const c = clock();
  const b = createReorderBuffer({ timeoutMs: 50, now: c.now });
  b.push(2, 'b');
  c.tick(100);
  assert.deepEqual(b.flushStale(), ['b']);
  assert.equal(b.next, 3);
});
