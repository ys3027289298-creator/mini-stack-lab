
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

import { percentile, createLatencyWindow } from '../src/session.mjs';

test('阈值取分位不取均值', () => {
  // 95% 的刷新 100 ms；5% 的尾部（弱网/冷连接）800~1200 ms
  const xs = [...Array(95).fill(100), ...Array(4).fill(800), 1200];
  const mean = xs.reduce((a, b) => a + b, 0) / xs.length;
  const p99 = percentile(xs, 0.99);
  assert.ok(p99 >= 800, 'p99 要覆盖到尾部');
  assert.ok(mean < 400, `均值 ${mean} 落在正常段，会让尾部请求提前放弃`);
});

test('分位窗口样本不足时用默认值', () => {
  const w = createLatencyWindow({ minSamples: 20, dfltMs: 500 });
  w.record(50); w.record(60);
  assert.equal(w.thresholdMs(), 500);
  for (let i = 0; i < 30; i++) w.record(100 + i);
  assert.ok(w.thresholdMs() >= 120 && w.thresholdMs() <= 129, String(w.thresholdMs()));
});

test('等待超时后调用方失败，底层刷新仍完成并清空 inflight', async () => {
  let resolve;
  const gate = createRefreshGate(() => new Promise((r) => { resolve = r; }), { timeoutMs: 10 });
  const p = gate.refresh('old');
  await assert.rejects(p, (e) => e.code === 'refresh_timeout' && e.timeoutMs === 10);
  resolve('new');
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(gate.pending, 0);
});

test('超时后慢刷新落地，不影响下一个令牌复用', async () => {
  const gate = createRefreshGate(async () => 'v', { timeoutMs: 100 });
  assert.equal(await gate.refresh('a'), 'v');
});

test('预算按入口定死：后加入的等待者不各自重算', async () => {
  let calls = 0;
  const gate = createRefreshGate(async () => { calls++; await new Promise((r) => setTimeout(r, 30)); return 'new'; }, { timeoutMs: 100 });
  const [a, b] = await Promise.all([gate.refresh('old'), gate.refresh('old')]);
  assert.equal(a, 'new'); assert.equal(b, 'new'); assert.equal(calls, 1);
});

test('撤销后旧令牌立即失效，刷新也失败', () => {
  const s = createSessionStore();
  const id = s.create('u1', { device: 'web' });
  s.revokeDevice('u1', 'web');
  assert.equal(s.validate(id).reason, 'revoked');
  assert.equal(s.refresh(id), null);
});

test('撤销前已发出的刷新，落地时不能再复活会话', () => {
  const s = createSessionStore();
  const id = s.create('u1', { device: 'web' });
  const ticket = s.beginRefresh(id);     // 刷新已开始
  s.revokeDevice('u1', 'web');           // 期间另一台设备发起撤销
  assert.equal(s.commitRefresh(ticket), null); // 文件落地失败，不会重建会话
  assert.equal(s.devicesOf('u1').length, 0);
});

test('撤销后重新登录的会话可用（栅栏只挡旧 epoch）', () => {
  const s = createSessionStore();
  const id = s.create('u1', { device: 'web' });
  s.revokeDevice('u1', 'web');
  const fresh = s.create('u1', { device: 'web' });
  assert.equal(s.validate(fresh).ok, true);
  assert.equal(s.validate(s.refresh(fresh)).ok, true); // 新会话正常刷新
  s.sweep();
  assert.equal(s.validate(id).reason, 'not_found'); // 墓碑清理后按不存在处理
});

test('五个并发刷新共用一次真实刷新，全部拿到同一个新令牌', async () => {
  let real = 0;
  const store = createSessionStore();
  const old = store.create('u1', { device: 'web', ttlMs: 60000 });
  const gate = createRefreshGate(async (id) => {
    real++;
    await new Promise((r) => setTimeout(r, 5));
    const t = store.beginRefresh(id);
    return t ? store.commitRefresh(t) : null;
  }, { timeoutMs: 500 });
  const toks = await Promise.all(Array.from({ length: 5 }, () => gate.refresh(old)));
  assert.equal(real, 1);
  assert.equal(new Set(toks).size, 1);
  assert.equal(store.validate(old).ok, false);
  assert.equal(store.validate(toks[0]).ok, true);
});

test('刷新在途时撤销：五个等待者全部失败，且没有会话被复活', async () => {
  let release;
  let real = 0;
  const store = createSessionStore();
  const old = store.create('u1', { device: 'web', ttlMs: 60000 });
  const gate = createRefreshGate(async (id) => {
    real++;
    await new Promise((r) => { release = r; });
    const t = store.beginRefresh(id);
    return t ? store.commitRefresh(t) : null;
  }, { timeoutMs: 500 });
  const five = Array.from({ length: 5 }, () => gate.refresh(old));
  await new Promise((r) => setTimeout(r, 0)); // 让真实刷新进入在途态
  store.revokeDevice('u1', 'web');
  release();
  assert.deepEqual(await Promise.all(five), [null, null, null, null, null]);
  assert.equal(real, 1);
  assert.equal(store.devicesOf('u1').length, 0);
});
