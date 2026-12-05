
// webhook 可靠性整改的自检：指数退避+抖动、签名/时间戳复用、幂等键组成、
// ACK 感知、接收方流水线，以及「同一批事件重放两次同样发送次数」的确定性。
// 所有时间/随机都注入或使用固定种子，套件不等待真实退避。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  createDispatcher,
  createProductionDispatcher,
  createWebhookReceiver,
  signPayload,
  signEnvelope,
  prepareWebhookMessage,
  composeIdempotencyKey,
  backoffDelayMs,
  mulberry32,
  WEBHOOK_RELIABILITY,
  DEFAULT_BACKOFF,
} from '../src/webhook.mjs';
import {
  runPushBatch,
  runSignatureExperiment,
  compareArchitectures,
  replaySameBatchTwice,
  runAllSimulations,
  makeBatch,
  overlapAnalysis,
} from '../src/reliability-sim.mjs';

const noWait = async () => {};
const fixedPolicy = { baseMs: 1000, factor: 2, maxMs: 100_000, jitter: 'none' };

// ---------------------------------------------------------------- 退避参数
test('退避：none 抖动为确定性指数序列', () => {
  assert.equal(backoffDelayMs(fixedPolicy, 0, mulberry32(1)), 1000);
  assert.equal(backoffDelayMs(fixedPolicy, 1, mulberry32(1)), 2000);
  assert.equal(backoffDelayMs(fixedPolicy, 2, mulberry32(1)), 4000);
});

test('退避：equal 抖动落在 [exp/2, exp] 且同种子可复现', () => {
  const policy = { baseMs: 1000, factor: 2, maxMs: 100_000, jitter: 'equal' };
  for (const attempt of [0, 1, 2, 5]) {
    const exp = 1000 * 2 ** attempt;
    const r1 = mulberry32(123);
    const r2 = mulberry32(123);
    let seen = 0;
    for (let k = 0; k < 200; k++) {
      const d = backoffDelayMs(policy, attempt, r1);
      assert.ok(d >= exp / 2 - 1e-9 && d <= exp + 1e-9, `attempt=${attempt} delay=${d} 越界`);
      seen = d;
    }
    assert.equal(backoffDelayMs(policy, attempt, r2), backoffDelayMs(policy, attempt, mulberry32(123)));
    assert.ok(seen > 0);
  }
});

test('退避：full 抖动不超过指数上界；maxMs 封顶', () => {
  const policy = { baseMs: 1000, factor: 2, maxMs: 1500, jitter: 'full' };
  const rng = mulberry32(7);
  for (let k = 0; k < 100; k++) {
    assert.ok(backoffDelayMs(policy, 3, rng) <= 1500);
  }
  assert.equal(backoffDelayMs({ ...policy, jitter: 'none' }, 3), 1500);
});

test('标定常量锚定事故数字：3 次尝试、12s 恢复基数、5 分钟签名窗', () => {
  assert.equal(WEBHOOK_RELIABILITY.maxAttempts, 3);
  assert.equal(WEBHOOK_RELIABILITY.recoveryTypicalMs, 12_000);
  assert.equal(WEBHOOK_RELIABILITY.backoff.baseMs, 12_000);
  assert.equal(WEBHOOK_RELIABILITY.backoff.factor, 2);
  assert.equal(WEBHOOK_RELIABILITY.backoff.jitter, 'equal');
  assert.equal(WEBHOOK_RELIABILITY.signatureWindowMs, 300_000);
  assert.ok(WEBHOOK_RELIABILITY.maxRetryHorizonMs < WEBHOOK_RELIABILITY.signatureWindowMs);
  assert.equal(DEFAULT_BACKOFF.jitter, 'equal'); // 轻量默认也带抖动机制
});

// ---------------------------------------------------------------- 幂等键组成
test('幂等键：格式为 whk:v1:app:type:eventId', () => {
  const key = composeIdempotencyKey({ appId: 'orders', eventType: 'order.created', eventId: 'evt_1001' });
  assert.equal(key, 'whk:v1:orders:order.created:evt_1001');
});

test('幂等键：同事件稳定、跨身份不同、与时间戳无关', () => {
  const ev = { appId: 'orders', eventType: 'order.created', eventId: 'evt_1' };
  assert.equal(composeIdempotencyKey(ev), composeIdempotencyKey({ ...ev }));
  assert.notEqual(composeIdempotencyKey(ev), composeIdempotencyKey({ ...ev, eventType: 'payment.created' }));
  assert.notEqual(composeIdempotencyKey(ev), composeIdempotencyKey({ ...ev, eventId: 'evt_2' }));
  assert.notEqual(composeIdempotencyKey(ev), composeIdempotencyKey({ ...ev, appId: 'billing' }));
  const e1 = prepareWebhookMessage({ ...ev, timestamp: 1000 }, { secret: 'k' });
  const e2 = prepareWebhookMessage({ ...ev, timestamp: 9999 }, { secret: 'k' });
  assert.equal(e1.idempotencyKey, e2.idempotencyKey);
  assert.notEqual(e1.signature, e2.signature); // 时间戳不同签名仍不同（规则是复用而非去掉时间戳）
});

test('幂等键：eventId 缺失直接报错', () => {
  assert.throws(() => composeIdempotencyKey({ appId: 'a', eventType: 't' }), /eventId/);
  assert.throws(() => prepareWebhookMessage({ appId: 'a', eventType: 't' }, { secret: 'k' }), /eventId/);
});

test('幂等键：2000 事件批次全部唯一', () => {
  const keys = makeBatch(2000).map((e) => composeIdempotencyKey(e));
  assert.equal(new Set(keys).size, 2000);
});

// ---------------------------------------------------------------- 签名复用
test('签名复用：dispatcher 三次尝试收到同一签名/时间戳/幂等键', async () => {
  const sleeps = [];
  const requests = [];
  const d = createDispatcher({
    maxAttempts: 3,
    backoff: fixedPolicy,
    rng: mulberry32(1),
    sleep: async (ms) => { sleeps.push(ms); },
    secret: 'whk-secret',
  });
  let n = 0;
  const r = await d.deliver(
    { url: 'https://partner/cb', event: { appId: 'orders', eventType: 'order.created', eventId: 'evt_7', payload: { amount: 1 } } },
    async (url, req) => { requests.push(req); return n++ < 2 ? 504 : 200; },
  );
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 3);
  assert.equal(requests.length, 3);
  const sigs = new Set(requests.map((q) => q.signature));
  const ts = new Set(requests.map((q) => q.timestamp));
  const keys = new Set(requests.map((q) => q.idempotencyKey));
  assert.equal(sigs.size, 1, '三次重试签名必须完全相同');
  assert.equal(ts.size, 1, '三次重试时间戳必须沿用首次');
  assert.equal(keys.size, 1);
  assert.equal(requests[0].idempotencyKey, 'whk:v1:orders:order.created:evt_7');
  // 退避确实发生且为指数序列（none 抖动 1000/2000）
  assert.deepEqual(sleeps, [1000, 2000]);
  // 返回值带上复用的信封身份
  assert.equal(r.signature, requests[0].signature);
  assert.equal(r.timestamp, requests[0].timestamp);
});

test('签名复用：生产工厂使用 12s 标定策略且可注入虚拟 sleep/rng', async () => {
  const delays = [];
  const d = createProductionDispatcher({ rng: mulberry32(5), sleep: async (ms) => delays.push(ms) });
  assert.equal(typeof d.deliver, 'function');
  assert.equal(typeof d.classify, 'function');
  let n = 0;
  const r = await d.deliver(
    { url: 'u', event: { eventId: 'e1', payload: {} }, secret: 'k' },
    async () => (n++ === 0 ? 503 : 200),
  );
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
  assert.equal(delays.length, 1);
  // equal jitter, base 12000, attempt 0 -> [6000,12000]
  assert.ok(delays[0] >= 6000 && delays[0] <= 12000, `生产首次退避 ${delays[0]} 不在标定区间`);
});

test('兼容旧调用：无签名配置时 send 第二参仍是原始 payload', async () => {
  const payload = { hello: 'world' };
  const seen = [];
  const d = createDispatcher({ sleep: noWait });
  const r = await d.deliver({ url: 'u', payload }, async (u, p) => { seen.push(p); return 200; });
  assert.equal(r.ok, true);
  assert.equal(seen[0], payload);
});

test('签名确定性：signEnvelope 与 signPayload 哈希行为一致且可验', () => {
  const env = prepareWebhookMessage({ eventId: 'e', appId: 'a', eventType: 't', payload: { x: 1 }, timestamp: 100 }, { secret: 'k' });
  const s1 = signEnvelope(env, 'k');
  const s2 = signEnvelope(env, 'k');
  assert.equal(s1.signature, s2.signature);
  assert.match(s1.signature, /^[0-9a-f]{8}$/);
  // 历史 API 仍在
  assert.equal(signPayload({ a: 1 }, 'k', 100).sig, signPayload({ a: 1 }, 'k', 100).sig);
});

// ---------------------------------------------------------------- ACK 感知
test('ACK 感知：2xx 但业务 ACK 失败会重试，成功后送达', async () => {
  const d = createDispatcher({ maxAttempts: 3, backoff: fixedPolicy, sleep: noWait, isBusinessSuccess: (body) => body && body.accepted === true });
  let n = 0;
  const r = await d.deliver({ url: 'u', payload: {} }, async () => {
    n += 1;
    return n === 1 ? { status: 200, body: { accepted: false, reason: 'business_error' } } : { status: 200, body: { accepted: true } };
  });
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 2);
  const kinds = d.history().map((h) => h.kind);
  assert.deepEqual(kinds, ['business_fail', 'ok']);
});

test('ACK 感知：业务一直失败 -> exhausted，而非误报成功', async () => {
  const d = createDispatcher({ maxAttempts: 2, backoff: fixedPolicy, sleep: noWait, isBusinessSuccess: () => false });
  const r = await d.deliver({ url: 'u', payload: {} }, async () => ({ status: 200, body: { accepted: false } }));
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'exhausted');
  assert.equal(r.last, 'business_failed');
  assert.equal(d.history().every((h) => h.kind === 'business_fail'), true);
});

// ---------------------------------------------------------------- 接收方
test('接收方：正确信封处理一次，重复信封被缓存/键去重', () => {
  const recv = createWebhookReceiver({ secret: 'k', windowMs: 300_000, now: () => 1_000_000 });
  const env = prepareWebhookMessage({ eventId: 'e1', appId: 'a', eventType: 't', payload: {}, timestamp: 1_000_000 }, { secret: 'k' });
  assert.equal(recv.accept(env).reason, 'processed');
  const second = recv.accept(env);
  assert.equal(second.duplicate, true);
  assert.ok(['signature_cached', 'duplicate_key'].includes(second.reason));
  assert.equal(recv.stats().processed, 1);
});

test('接收方：坏签名/过期时间戳/坏时间戳均不处理', () => {
  const recv = createWebhookReceiver({ secret: 'k', windowMs: 1000, now: () => 1_000_000 });
  const env = prepareWebhookMessage({ eventId: 'e1', timestamp: 1_000_000, payload: {} }, { secret: 'k' });
  assert.equal(recv.accept({ ...env, signature: 'deadbeef' }).reason, 'bad_signature');
  // 过期用例必须用旧时间戳重新签名（签名覆盖时间戳），才能越过验签到达时间窗检查
  const oldEnv = prepareWebhookMessage({ eventId: 'e1', timestamp: 0, payload: {} }, { secret: 'k' });
  assert.equal(recv.accept(oldEnv).reason, 'expired');
  // 非数字时间戳：构造签名合法但时间戳类型错误的信封
  const weird = { ...env, timestamp: 'now' };
  weird.signature = signEnvelope(weird, 'k').signature;
  assert.equal(recv.accept(weird).reason, 'bad_timestamp');
});

test('接收方：同键不同签名（重签）仍被幂等键挡住', () => {
  const recv = createWebhookReceiver({ secret: 'k', windowMs: 300_000, now: () => 1_000_000 });
  const e1 = prepareWebhookMessage({ eventId: 'e1', timestamp: 1_000_000, payload: {} }, { secret: 'k' });
  const e2 = prepareWebhookMessage({ eventId: 'e1', timestamp: 1_001_000, payload: {} }, { secret: 'k' });
  assert.notEqual(e1.signature, e2.signature);
  assert.equal(recv.accept(e1).reason, 'processed');
  assert.equal(recv.accept(e2).reason, 'duplicate_key');
});

// ---------------------------------------------------------------- 仿真与确定性
test('事故复现：旧固定间隔策略小批次全部失败且三次聚窗', () => {
  const evs = makeBatch(20);
  const b = runPushBatch(evs, { seed: 1, mode: 'legacy' });
  assert.equal(b.sends, 60);
  assert.equal(b.deliveredCount, 0);
  assert.equal(b.deliveryRate, 0);
  assert.equal(b.allThreeInsideRate, 1);
});

test('整改策略：同批次 100% 送达且无三次聚窗，发送次数在 [N,3N]', () => {
  const evs = makeBatch(50);
  const b = runPushBatch(evs, { seed: 20261206, mode: 'remediated' });
  assert.equal(b.deliveryRate, 1);
  assert.equal(b.allThreeInside, 0);
  assert.ok(b.sends >= 50 && b.sends <= 150);
  assert.ok(b.latency.meanMs > 0);
});

test('确定性：同参数两次批次结果（发送数/逐事件尝试/哈希）完全一致', () => {
  const evs = makeBatch(100);
  const a = runPushBatch(evs, { seed: 42, mode: 'remediated' });
  const b = runPushBatch(makeBatch(100), { seed: 42, mode: 'remediated' });
  assert.equal(a.sends, b.sends);
  assert.deepEqual(a.attemptsPerEvent, b.attemptsPerEvent);
  assert.equal(a.traceHash, b.traceHash);
});

test('硬性要求：同一批事件重放两次给同样的发送次数', () => {
  const r = replaySameBatchTwice({ n: 300, seed: 20261206 });
  assert.equal(r.requirementMet, true);
  assert.equal(r.runA.sends, r.runB.sends);
  assert.equal(r.sendCountsEqual, true);
  assert.equal(r.attemptSequencesEqual, true);
  assert.equal(r.traceHashesEqual, true);
});

test('签名对照实验：复用签名在签名键缓存下零重复；重签产生 2 倍额外处理', () => {
  const e = runSignatureExperiment({ n: 50 });
  const row = (signing, partner) => e.matrix.find((m) => m.clientSigning === signing && m.partnerMode === partner);
  assert.equal(row('reuse', 'signature-keyed').duplicateRate, 0);
  assert.equal(row('reuse', 'signature-keyed').businessProcessings, 50);
  assert.equal(row('resign', 'signature-keyed').duplicateRate, 2);
  assert.equal(row('resign', 'signature-keyed').businessProcessings, 150);
  // 正确的幂等键优先流水线：即使重签也只处理一次
  assert.equal(row('resign', 'id-first').businessProcessings, 50);
});

test('架构选型：修复后推送延迟低于拉取，三种权重画像均选推送', () => {
  const c = compareArchitectures({ n: 200, seed: 20261206 });
  const push = c.modes.find((m) => m.id === 'push-retry-ack');
  const pull = c.modes.find((m) => m.id === 'pull');
  assert.equal(push.deliveryRate, 1);
  assert.equal(pull.deliveryRate, 1);
  assert.ok(push.meanLatencyMs < pull.meanLatencyMs);
  assert.equal(push.processedDuplicateRate, 0);
  assert.equal(c.binaryChoice, 'push-retry-ack');
  for (const p of c.weightProfiles) assert.equal(p.choice, 'push-retry-ack');
});

test('重合度分析给出题述 W/I 式子与实测聚类对照', () => {
  const o = overlapAnalysis({ n: 200, seed: 1 });
  assert.equal(o.heuristic_W_over_I, 6); // 12s / 2s
  assert.equal(o.measured.fixedPlanTripleInsideRate, 1);
  assert.equal(o.measured.backoffPlanTripleInsideRate, 0);
  assert.ok(o.measured.backoffThirdPointMeanMs > o.windowSeconds * 1000);
});

test('runAllSimulations 结构完整且可复跑', () => {
  const a = runAllSimulations();
  const b = runAllSimulations();
  assert.ok(a.incident.legacy.sends > 0);
  assert.ok(a.incident.remediated.deliveryRate === 1);
  assert.equal(a.replay.requirementMet, true);
  assert.equal(a.sensitivity.seeds.length, 5);
  assert.equal(a.sensitivity.windows.length, 3);
  assert.ok(a.businessAck.transportOnlyFalseDelivered > 0);
  assert.equal(JSON.stringify(a.replay.runA.attemptsPerEvent), JSON.stringify(b.replay.runA.attemptsPerEvent));
});

test('mulberry32：同种子同序列、不同种子不同', () => {
  const a = [mulberry32(1)(), mulberry32(1)()];
  const b = [mulberry32(1)(), mulberry32(1)()];
  const c = [mulberry32(2)(), mulberry32(2)()];
  assert.deepEqual(a, b);
  assert.notDeepEqual(a, c);
});

test('生产分发器端到端：记录历史且复用信封字段落日志', async () => {
  const d = createDispatcher({ maxAttempts: 2, backoff: fixedPolicy, sleep: noWait, secret: 'k' });
  const r = await d.deliver(
    { url: 'u', event: { eventId: 'e9', payload: {} } },
    async () => 500,
  );
  assert.equal(r.reason, 'exhausted');
  assert.equal(r.attempts, 2);
  const h = d.history();
  assert.equal(h.length, 2);
  assert.equal(h[0].idempotencyKey, 'whk:v1:default:event:e9');
  assert.ok(h[0].signature && h[0].signature === h[1].signature);
});
