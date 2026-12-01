
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createChannel, createReorderBuffer, pollingInterval, createHeartbeatGuard, compareTransports } from '../src/realtime.mjs';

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

test('轮询间隔取最大不一致时长的一半', () => {
  assert.equal(pollingInterval(30_000), 15_000);
  assert.equal(pollingInterval(10_000), 5_000);
});

test('未达阈值前不停用推送', () => {
  const c = clock();
  const g = createHeartbeatGuard({ heartbeatMs: 10_000, missThreshold: 3, now: c.now });
  c.tick(10_001); assert.equal(g.tick(), 'push');
  c.tick(10_000); assert.equal(g.tick(), 'push');
  assert.equal(g.misses, 2);
});

test('连续三次无心跳才回退轮询', () => {
  const c = clock();
  const g = createHeartbeatGuard({ heartbeatMs: 10_000, missThreshold: 3, now: c.now });
  c.tick(10_001); g.tick();
  c.tick(10_000); g.tick();
  c.tick(10_000);
  assert.equal(g.tick(), 'polling');
  assert.equal(g.detectionMs, 30_000);
});

test('中途收到心跳重置计数，不误切', () => {
  const c = clock();
  const g = createHeartbeatGuard({ heartbeatMs: 10_000, missThreshold: 3, now: c.now });
  c.tick(10_001); g.tick();
  g.pong();
  c.tick(10_001); g.tick();
  assert.equal(g.misses, 1);
  assert.equal(g.mode, 'push');
});

test('回退后需显式恢复才回到推送', () => {
  const c = clock();
  const g = createHeartbeatGuard({ heartbeatMs: 10_000, missThreshold: 2, now: c.now });
  c.tick(10_001); g.tick();
  c.tick(10_000); g.tick();
  assert.equal(g.mode, 'polling');
  g.recovered();
  assert.equal(g.mode, 'push');
});

test('传输对照：WebSocket 综合最优，短轮询延迟最高', () => {
  const { transports, ranking, choice } = compareTransports();
  assert.equal(choice, 'websocket');
  assert.ok(ranking.includes('websocket'));
  assert.ok(transports.websocket.requestsPerSecond < transports.longPolling.requestsPerSecond);
  assert.ok(transports.longPolling.consistencyLatencyMs < transports.shortPolling.consistencyLatencyMs);
});

test('高写入率下长轮询请求数随写入线性上升，WebSocket 不变', () => {
  const idle = compareTransports({ writesPerSecond: 0 });
  const busy = compareTransports({ writesPerSecond: 10 });
  assert.equal(idle.transports.websocket.requestsPerSecond, busy.transports.websocket.requestsPerSecond);
  assert.ok(busy.transports.longPolling.requestsPerSecond - idle.transports.longPolling.requestsPerSecond > 9);
});

test('短轮询请求数固定为间隔倒数，平均延迟为间隔一半', () => {
  const { transports } = compareTransports({ pollIntervalMs: 15_000 });
  assert.equal(transports.shortPolling.requestsPerSecond, 1 / 15);
  assert.equal(transports.shortPolling.consistencyLatencyMs, 7_500);
});
