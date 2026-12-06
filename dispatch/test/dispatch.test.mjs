
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retryDelay, notificationKey, createDispatch } from '../src/dispatch.mjs';

const approvedEvent = { reviewId: 'r-1', productId: 'p-1', merchantId: 'm-1', decision: 'approved' };

test('retryDelay 指数退避且有上限', () => {
  assert.equal(retryDelay(1, { baseMs: 1000 }), 1000);
  assert.equal(retryDelay(2, { baseMs: 1000 }), 2000);
  assert.equal(retryDelay(3, { baseMs: 1000 }), 4000);
  assert.equal(retryDelay(4, { baseMs: 1000, maxMs: 5000 }), 5000);
  assert.equal(retryDelay(0, { baseMs: 1000 }), 1000); // attempt 至少为 1
});

test('retryDelay 抖动可注入 rng', () => {
  const d = retryDelay(1, { baseMs: 1000, jitterMs: 100, rng: () => 0.5 });
  assert.equal(d, 1050);
});

test('幂等键对同一审核结论稳定，不同结论/审核单不同', () => {
  const k1 = notificationKey(approvedEvent);
  const k2 = notificationKey({ ...approvedEvent });
  assert.equal(k1, k2);
  assert.equal(k1, 'notify:merchant_notify:r-1:approved');
  assert.notEqual(k1, notificationKey({ ...approvedEvent, decision: 'rejected' }));
  assert.notEqual(k1, notificationKey({ ...approvedEvent, reviewId: 'r-2' }));
  assert.equal(notificationKey({ productId: 'p-9' }), 'notify:merchant_notify:p-9:approved');
});

test('事故回归：一条通过通知被队列重试投递多次，商家只收到一次', async () => {
  const d = createDispatch();
  const msg = d.publish(approvedEvent);
  let sends = 0;
  const send = async () => {
    sends += 1;
    return { channel: 'inbox', messageId: `msg-${sends}` };
  };

  const summary = await d.drain(send);
  assert.equal(summary.delivered, 1);
  assert.equal(summary.dead, 0);
  assert.equal(sends, 1);
  assert.equal(d.sent().length, 1);
  assert.equal(d.sent()[0].key, msg.key);

  // 队列重试 / broker 重投同一条消息 3 次
  for (let i = 0; i < 3; i++) {
    const r = await d.redeliver(msg, send);
    assert.equal(r.duplicate, true);
    assert.equal(r.delivered, false);
  }
  assert.equal(sends, 1); // 副作用没有再发生
  assert.equal(d.sent().length, 1);
  assert.equal(d.dedupSize(), 1);
  assert.equal(d.isDuplicate(msg.key), true);
});

test('发送临时失败时按退避重试，最终只通知一次', async () => {
  const delays = [];
  const d = createDispatch({ maxRetries: 3, baseMs: 1000 });
  const msg = d.publish(approvedEvent);
  let attempts = 0;
  const send = async () => {
    attempts += 1;
    if (attempts < 3) throw new Error('channel timeout');
    return { ok: true };
  };
  const summary = await d.drain(send, { sleep: async (ms) => delays.push(ms) });
  assert.equal(summary.delivered, 1);
  assert.equal(summary.retries, 2);
  assert.deepEqual(delays, [1000, 2000]);
  assert.equal(attempts, 3);
  assert.equal(d.sent().length, 1);
  const retryLog = d.retries();
  assert.equal(retryLog.length, 2);
  assert.deepEqual(retryLog.map((r) => r.attempt), [1, 2]);
});

test('超过最大重试进死信，不产生通知', async () => {
  const d = createDispatch({ maxRetries: 1, baseMs: 10 });
  const msg = d.publish(approvedEvent);
  const send = async () => {
    throw new Error('permanent channel down');
  };
  const summary = await d.drain(send, { sleep: async () => {} });
  assert.equal(summary.delivered, 0);
  assert.equal(summary.dead, 1);
  assert.equal(d.sent().length, 0);
  assert.equal(d.deadLetters().length, 1);
  assert.equal(d.deadLetters()[0].msg.key, msg.key);
});

test('不同审核单（商家重新提交的新商品）是不同幂等键，各自通知一次', async () => {
  const d = createDispatch();
  const m1 = d.publish({ reviewId: 'r-1', productId: 'p-1', decision: 'approved' });
  const m2 = d.publish({ reviewId: 'r-2', productId: 'p-2', decision: 'approved' }); // 新提交
  let sends = 0;
  const send = async () => {
    sends += 1;
    return { n: sends };
  };
  const summary = await d.drain(send);
  assert.equal(summary.delivered, 2);
  assert.equal(d.sent().length, 2);
  assert.notEqual(m1.key, m2.key);
  // 重投第一条不影响第二条
  const redeliver = await d.redeliver(m1, send);
  assert.equal(redeliver.duplicate, true);
  assert.equal(sends, 2);
});

test('幂等键随 send 传给通道，通道侧也可据此去重', async () => {
  const d = createDispatch();
  d.publish(approvedEvent);
  const receivedKeys = [];
  await d.drain(async (_event, key) => {
    receivedKeys.push(key);
    return { accepted: true };
  });
  assert.deepEqual(receivedKeys, ['notify:merchant_notify:r-1:approved']);
});

test('事件自带 idempotencyKey 时优先使用', async () => {
  const d = createDispatch();
  const msg = d.publish({ ...approvedEvent, idempotencyKey: 'custom-key-123' });
  assert.equal(msg.key, 'custom-key-123');
  await d.drain(async () => ({ ok: true }));
  assert.equal(d.isDuplicate('custom-key-123'), true);
});

test('时钟注入使重试时间戳确定', async () => {
  let t = 1000000;
  const d = createDispatch({ now: () => t, baseMs: 100 });
  const msg = d.publish(approvedEvent);
  let n = 0;
  await d.drain(
    async () => {
      n += 1;
      if (n === 1) throw new Error('fail');
      return {};
    },
    { sleep: async () => { t += 100; } },
  );
  assert.equal(d.retries()[0].at, 1000000);
});
