
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregate, createBreaker } from '../src/bff.mjs';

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
