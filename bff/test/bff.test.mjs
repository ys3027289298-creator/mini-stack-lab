
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregate, createBreaker,
  chooseLayer, cacheKey, pageCacheKey, planTtl, gapWithinTolerance, createTtlCache,
  aggregateConsistent, createBff,
} from '../src/bff.mjs';

test('全部成功', async () => {
  const r = await aggregate({ a: async () => 1, b: async () => 2 });
  assert.deepEqual(r.data, { a: 1, b: 2 });
  assert.equal(r.ok, true);
});
test('部分失败不影响其他', async () => {
  const r = await aggregate({ a: async () => 1, b: async () => { throw new Error('x'); } });
  assert.equal(r.data.a, 1);
  assert.equal(r.ok, false);
});
test('超时的源被记录', async () => {
  const r = await aggregate({
    a: async () => 1,
    slow: () => new Promise((res) => setTimeout(() => res(2), 200)),
  }, { timeoutMs: 20 });
  assert.ok(r.data.a);
  assert.ok(r.errors.slow);
});
test('空来源返回空', async () => {
  const r = await aggregate({});
  assert.equal(r.ok, true);
  assert.deepEqual(r.data, {});
});

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('熔断初始 closed', () => {
  assert.equal(createBreaker().state, 'closed');
});
test('连续失败后打开', async () => {
  const b = createBreaker({ threshold: 2 });
  for (let i = 0; i < 2; i++) await assert.rejects(() => b.run(async () => { throw new Error('x'); }));
  assert.equal(b.state, 'open');
});
test('打开后直接短路', async () => {
  const b = createBreaker({ threshold: 1 });
  await assert.rejects(() => b.run(async () => { throw new Error('x'); }));
  const r = await b.run(async () => 'should not run');
  assert.equal(r.shorted, true);
});
test('冷却后放行探测', async () => {
  const c = clock();
  const b = createBreaker({ threshold: 1, cooldownMs: 100, now: c.now });
  await assert.rejects(() => b.run(async () => { throw new Error('x'); }));
  c.tick(150);
  const r = await b.run(async () => 'ok');
  assert.equal(r.value, 'ok');
  assert.equal(b.state, 'closed');
});
test('成功一次重置计数', async () => {
  const b = createBreaker({ threshold: 2 });
  await assert.rejects(() => b.run(async () => { throw new Error('x'); }));
  await b.run(async () => 'ok');
  await assert.rejects(() => b.run(async () => { throw new Error('x'); }));
  assert.equal(b.state, 'closed');
});

// ---------- 聚合层的边界 ----------
test('单来源直接前端请求', () => {
  assert.equal(chooseLayer({ sourceCount: 1, trafficShare: 1 }).layer, 'direct');
});
test('低访问量不做 BFF', () => {
  const d = chooseLayer({ sourceCount: 3, trafficShare: 0.01, minShare: 0.05 });
  assert.equal(d.layer, 'direct');
  assert.equal(d.reason, 'low_traffic');
});
test('多来源且访问量够就上 BFF', () => {
  assert.equal(chooseLayer({ sourceCount: 3, trafficShare: 0.3 }).layer, 'bff');
});
test('边界非法参数返回 null', () => {
  assert.equal(chooseLayer({ sourceCount: -1 }), null);
});

// ---------- 缓存键 ----------
test('键与字段顺序无关', () => {
  const a = { page: 'detail', params: { id: 1, tab: 'a' }, config: { x: 1, y: 2 } };
  const b = { config: { y: 2, x: 1 }, params: { tab: 'a', id: 1 }, page: 'detail' };
  assert.equal(cacheKey(a), cacheKey(b));
});
test('同一配置重算两次同键', () => {
  const mk = () => ({ page: 'detail', params: { id: 7 }, config: { sources: ['a', 'b'] } });
  assert.equal(cacheKey(mk()), cacheKey(mk()));
  assert.equal(pageCacheKey(mk()), pageCacheKey(mk()));
});
test('参数变化换键', () => {
  assert.notEqual(cacheKey({ page: 'd', params: { id: 1 } }), cacheKey({ page: 'd', params: { id: 2 } }));
});
test('不同页面换键', () => {
  assert.notEqual(cacheKey({ page: 'detail' }), cacheKey({ page: 'list' }));
});
test('数组顺序影响键', () => {
  assert.notEqual(cacheKey({ a: [1, 2] }), cacheKey({ a: [2, 1] }));
});
test('NaN 与 Infinity 归一成 null', () => {
  assert.equal(cacheKey({ a: NaN }), cacheKey({ a: Infinity }));
});
test('undefined 字段不参与键', () => {
  assert.equal(cacheKey({ a: 1 }), cacheKey({ a: 1, b: undefined }));
});
test('函数字段不参与键', () => {
  assert.equal(cacheKey({ a: 1 }), cacheKey({ a: 1, fn: () => {} }));
});
test('循环引用不炸且稳定', () => {
  const c = { a: 1 }; c.self = c;
  assert.equal(cacheKey(c), cacheKey(c));
});

// ---------- 两级 TTL ----------
test('变化越快差值越大', () => {
  const slow = planTtl({ downstreamTtlMs: 1000, changeIntervalMs: 100 });
  const fast = planTtl({ downstreamTtlMs: 1000, changeIntervalMs: 400 });
  assert.ok(fast.gapMs > slow.gapMs);
});
test('BFF TTL 明显短于下游', () => {
  const r = planTtl({ downstreamTtlMs: 100, changeIntervalMs: 20 });
  assert.ok(r.gapMs >= 20); // 至少两成
  assert.ok(r.bffTtlMs < r.downstreamTtlMs);
  assert.equal(r.bffTtlMs, 80);
});
test('差值不超过下游 TTL 的八成', () => {
  const r = planTtl({ downstreamTtlMs: 100, changeIntervalMs: 95 });
  assert.equal(r.gapMs, 80);
  assert.equal(r.bffTtlMs, 20);
});
test('滞后变化被夹到两成下限', () => {
  const r = planTtl({ downstreamTtlMs: 100, changeIntervalMs: 5 });
  assert.equal(r.gapMs, 20);
  assert.equal(r.clamped, true);
});
test('两个 TTL 都为正且 BFF 更短', () => {
  const r = planTtl({ downstreamTtlMs: 1000, changeIntervalMs: 300 });
  assert.ok(r.bffTtlMs > 0);
  assert.ok(r.bffTtlMs < r.downstreamTtlMs);
  assert.equal(r.bffTtlMs + r.gapMs, r.downstreamTtlMs);
});
test('非法参数返回 null', () => {
  assert.equal(planTtl({ downstreamTtlMs: 0, changeIntervalMs: 10 }), null);
  assert.equal(planTtl({ downstreamTtlMs: 100 }), null);
});
test('误差两成内判定合格', () => {
  assert.equal(gapWithinTolerance(120, 100, 0.2), true);
  assert.equal(gapWithinTolerance(80, 100, 0.2), true);
  assert.equal(gapWithinTolerance(125, 100, 0.2), false);
});
test('默认两成容差', () => {
  assert.equal(gapWithinTolerance(118, 100), true);
  assert.equal(gapWithinTolerance(130, 100), false);
});
test('目标为 0 视为无误差', () => {
  assert.equal(gapWithinTolerance(10, 0, 0.2), true);
});

// ---------- TTL 缓存 ----------
test('写入后命中', () => {
  const c = clock();
  const cache = createTtlCache({ now: c.now });
  cache.set('k', 'v', 100);
  assert.equal(cache.get('k').value, 'v');
});
test('到期未命中', () => {
  const c = clock();
  const cache = createTtlCache({ now: c.now });
  cache.set('k', 'v', 100);
  c.tick(100);
  assert.equal(cache.get('k').reason, 'expired');
});
test('未写入返回 miss', () => {
  assert.equal(createTtlCache().get('k').reason, 'miss');
});
test('容量满淘汰最旧', () => {
  const cache = createTtlCache({ maxEntries: 2 });
  cache.set('a', 1, 100); cache.set('b', 2, 100); cache.set('c', 3, 100);
  assert.equal(cache.size, 2);
  assert.equal(cache.get('a').hit, false);
});
test('非法 TTL 不写入', () => {
  assert.equal(createTtlCache().set('k', 'v', 0), false);
});

// ---------- 一致性降级 ----------
test('支持一致性读的来源收到时间戳', async () => {
  let seen;
  const r = await aggregateConsistent({
    a: { supportsConsistentRead: true, fetch: async (ctx) => { seen = ctx.asOf; return { value: 1, asOf: ctx.asOf }; } },
  }, { asOf: 100 });
  assert.equal(seen, 100);
  assert.equal(r.data.a, 1);
  assert.equal(r.consistency.consistent, true);
});
test('不支持的下游被标记而不是假装一致', async () => {
  const r = await aggregateConsistent({
    a: { supportsConsistentRead: true, fetch: async () => ({ value: 1, asOf: 100 }) },
    b: { supportsConsistentRead: false, fetch: async () => 2 },
  }, { asOf: 100, toleranceMs: 0 });
  assert.equal(r.ok, true);
  assert.equal(r.consistency.consistent, false);
  assert.deepEqual(r.consistency.unsupported, ['b']);
  assert.deepEqual(r.consistency.inconsistent, ['b']);
});
test('超出容差的时间差被标 skew', async () => {
  const r = await aggregateConsistent({
    a: { supportsConsistentRead: true, fetch: async () => ({ value: 1, asOf: 100 }) },
    b: { supportsConsistentRead: true, fetch: async () => ({ value: 2, asOf: 130 }) },
  }, { asOf: 100, toleranceMs: 10 });
  assert.equal(r.consistency.degraded, true);
  assert.equal(r.consistency.skewMs, 30);
  assert.ok(r.consistency.marks.some((m) => m.key === 'b' && m.reason === 'skew'));
});
test('容差内视为一致', async () => {
  const r = await aggregateConsistent({
    a: { supportsConsistentRead: true, fetch: async () => ({ value: 1, asOf: 100 }) },
    b: { supportsConsistentRead: true, fetch: async () => ({ value: 2, asOf: 105 }) },
  }, { asOf: 100, toleranceMs: 10 });
  assert.equal(r.consistency.consistent, true);
});
test('支持一致性读但没回显时间点被标 unverified', async () => {
  const r = await aggregateConsistent({
    a: { supportsConsistentRead: true, fetch: async () => 1 },
  });
  assert.equal(r.consistency.consistent, false);
  assert.equal(r.consistency.marks[0].reason, 'unverified');
});
test('不回显时间点不拿本地时钟冒充', async () => {
  let t = 0;
  const r = await aggregateConsistent({
    a: { supportsConsistentRead: true, fetch: async () => { t += 5; return 1; } },
    b: { supportsConsistentRead: true, fetch: async () => ({ value: 2, asOf: 100 }) },
  }, { asOf: 100, now: () => t });
  // a 的 fetchedAt 差 5，但若拿本地时钟当数据时间就会误判 skew；这里应标 unverified
  assert.equal(r.consistency.marks.find((m) => m.key === 'a').reason, 'unverified');
  assert.equal(r.consistency.skewMs, 0);
});
test('部分失败记为降级', async () => {
  const r = await aggregateConsistent({
    a: async () => 1,
    b: async () => { throw new Error('x'); },
  });
  assert.equal(r.data.a, 1);
  assert.equal(r.ok, false);
  assert.equal(r.consistency.degraded, true);
});
test('超时来源带标记', async () => {
  const r = await aggregateConsistent({
    slow: () => new Promise((res) => setTimeout(() => res(1), 200)),
  }, { timeoutMs: 20 });
  assert.ok(r.errors.slow);
  assert.equal(r.consistency.sources.slow.failed, true);
});

// ---------- 组合 ----------
test('BFF 页面命中缓存', async () => {
  let calls = 0;
  const bff = createBff({
    page: 'detail', sources: { a: async () => (calls++, 1), b: async () => 2 },
    downstreamTtlMs: 100, changeIntervalMs: 20,
  });
  const r1 = await bff.fetch({ id: 1 });
  const r2 = await bff.fetch({ id: 1 });
  assert.equal(r1.cache.hit, false);
  assert.equal(r2.cache.hit, true);
  assert.equal(calls, 1);
  assert.equal(r2.layer, 'bff');
});
test('不同参数不走同一缓存', async () => {
  const bff = createBff({
    page: 'detail', sources: { a: async () => 1, b: async () => 2 },
    downstreamTtlMs: 100, changeIntervalMs: 20,
  });
  await bff.fetch({ id: 1 });
  const r = await bff.fetch({ id: 2 });
  assert.equal(r.cache.hit, false);
});
test('缓存过期后重新取', async () => {
  const c = clock();
  let calls = 0;
  const bff = createBff({
    page: 'detail', sources: { a: async () => (calls++, 1), b: async () => 2 },
    downstreamTtlMs: 100, changeIntervalMs: 20, now: c.now,
  });
  await bff.fetch();
  c.tick(80);
  const r = await bff.fetch();
  assert.equal(r.cache.hit, false);
  assert.equal(calls, 2);
});
test('低访问量页面不缓存', async () => {
  const bff = createBff({
    page: 'low', sources: { a: async () => 1, b: async () => 2 },
    downstreamTtlMs: 100, changeIntervalMs: 20, trafficShare: 0.01,
  });
  const r = await bff.fetch();
  assert.equal(r.layer, 'direct');
  assert.equal(r.cache.ttlMs, null);
});
test('一致性读绕过页面缓存', async () => {
  const bff = createBff({
    page: 'detail', sources: { a: async () => 1, b: async () => 2 },
    downstreamTtlMs: 100, changeIntervalMs: 20,
  });
  await bff.fetch();
  const r = await bff.fetch({}, { asOf: 50 });
  assert.equal(r.cache.hit, false);
  assert.equal(r.cache.reason, 'consistent_read');
});
test('部分失败不写入缓存', async () => {
  const bff = createBff({
    page: 'detail', sources: { a: async () => 1, b: async () => { throw new Error('x'); } },
    downstreamTtlMs: 100, changeIntervalMs: 20,
  });
  await bff.fetch();
  const r = await bff.fetch();
  assert.equal(r.cache.hit, false);
  assert.equal(bff.cacheSize, 0);
});
test('失效接口清掉页面键', async () => {
  const bff = createBff({
    page: 'detail', sources: { a: async () => 1, b: async () => 2 },
    downstreamTtlMs: 100, changeIntervalMs: 20,
  });
  const params = { id: 1 };
  await bff.fetch(params);
  assert.equal(bff.cacheSize, 1);
  bff.invalidate(params);
  assert.equal(bff.cacheSize, 0);
});
test('页面键可独立重算', () => {
  const bff = createBff({ page: 'detail', sources: { a: async () => 1, b: async () => 2 }, config: { v: 1 } });
  assert.equal(bff.keyFor({ id: 1 }), bff.keyFor({ id: 1 }));
  assert.equal(bff.keyFor({ id: 1 }), pageCacheKey({
    page: 'detail', params: { id: 1 }, config: { v: 1 }, sources: ['b', 'a'],
  }));
});
