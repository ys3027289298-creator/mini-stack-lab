
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSessionStore, createRefreshGate } from '../src/session.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('新建可校验', () => {
  const s = createSessionStore();
  assert.equal(s.validate(s.create('u1')).ok, true);
});
test('过期失效', () => {
  const c = clock();
  const s = createSessionStore({ now: c.now });
  const id = s.create('u1', { ttlMs: 100 });
  c.tick(200);
  assert.equal(s.validate(id).reason, 'expired');
});
test('不存在返回 not_found', () => {
  assert.equal(createSessionStore().validate('x').reason, 'not_found');
});
test('刷新后旧令牌失效', () => {
  const s = createSessionStore();
  const id = s.create('u1');
  const next = s.refresh(id);
  assert.equal(s.validate(id).ok, false);
  assert.equal(s.validate(next).ok, true);
});
test('过期令牌不能刷新', () => {
  const c = clock();
  const s = createSessionStore({ now: c.now });
  const id = s.create('u1', { ttlMs: 10 });
  c.tick(20);
  assert.equal(s.refresh(id), null);
});
test('按设备撤销', () => {
  const s = createSessionStore();
  s.create('u1', { device: 'web' });
  s.create('u1', { device: 'ios' });
  assert.equal(s.revokeDevice('u1', 'web'), 1);
  assert.deepEqual(s.devicesOf('u1'), ['ios']);
});
test('多设备列表去重', () => {
  const s = createSessionStore();
  s.create('u1', { device: 'web' });
  s.create('u1', { device: 'web' });
  assert.deepEqual(s.devicesOf('u1'), ['web']);
});
test('并发刷新只调用一次', async () => {
  let calls = 0;
  const gate = createRefreshGate(async () => { calls++; await new Promise(r => setTimeout(r, 5)); return 'new'; });
  const [a, b] = await Promise.all([gate.refresh('old'), gate.refresh('old')]);
  assert.equal(a, 'new'); assert.equal(b, 'new');
  assert.equal(calls, 1);
});
test('不同令牌独立刷新', async () => {
  let calls = 0;
  const gate = createRefreshGate(async (id) => { calls++; return `n_${id}`; });
  await Promise.all([gate.refresh('a'), gate.refresh('b')]);
  assert.equal(calls, 2);
});
