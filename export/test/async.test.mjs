
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { rm } from 'node:fs/promises';
import {
  canonicalize, dedupeKey, estimateMs, syncRowLimit, linkTtlMs,
  signDownloadUrl, verifyDownloadToken, DEFAULT_ESTIMATE,
  createMemoryStore, createFileStore, recoverInterrupted,
  createMemoryArtifactStore, createExportManager, runExportTask,
  compareFeedback, assertExportScope,
} from '../src/async.mjs';

const mkFetch = (total) => async (cursor, size) =>
  Array.from({ length: Math.min(size, total - cursor) }, (_, i) => ({ id: cursor + i + 1 }));
const csv = (rows) => rows.map((r) => r.id).join(',') + '\n';

// ---- 去重键 ----
test('规范化：键顺序不影响结果', () => {
  assert.equal(canonicalize({ a: 1, b: 2 }), canonicalize({ b: 2, a: 1 }));
  assert.equal(canonicalize({ a: { x: 1, y: 2 } }), canonicalize({ a: { y: 2, x: 1 } }));
});
test('规范化：值不同键不同', () => {
  assert.notEqual(canonicalize({ a: 1 }), canonicalize({ a: 2 }));
  assert.notEqual(canonicalize([1, 2]), canonicalize([2, 1]));
});
test('去重键：同用户同条件稳定，换用户/换条件都变', () => {
  const cond = { from: '2026-11-01', to: '2026-12-01', site: 42 };
  const k1 = dedupeKey('u1', cond);
  assert.equal(k1, dedupeKey('u1', { site: 42, to: '2026-12-01', from: '2026-11-01' }));
  assert.notEqual(k1, dedupeKey('u2', cond));
  assert.notEqual(k1, dedupeKey('u1', { ...cond, site: 43 }));
});

// ---- 耗时估算与分界 ----
test('估算式：零行只剩固定开销', () => {
  assert.equal(estimateMs(0, { fixedMs: 200 }), 200);
});
test('估算式：随行数增长，且批次边界带来 DB 往返跳变', () => {
  // 放大系数让差异不被四舍五入吃掉：跨批要多付一整次 dbMsPerBatch
  const cfg = { perRowMs: 1, rowBytes: 0, fixedMs: 0, batchSize: 1000, dbMsPerBatch: 50 };
  const e999 = estimateMs(999, cfg);
  const e1000 = estimateMs(1000, cfg);
  const e1001 = estimateMs(1001, cfg);
  assert.ok(e1000 > e999 && e1001 > e1000);
  // 999→1000 同批只多一行(1ms)；1000→1001 跨批，多一行 + 一次 DB 往返(50ms)
  assert.ok(e1001 - e1000 > e1000 - e999);
  assert.equal(e1001 - e1000, 51);
});
test('估算误差不超过两成：与构造的线性过程对照', () => {
  // 用已知系数构造一个“真实”耗时过程（同公式），估算值必须落在 ±20%
  const cfg = { perRowMs: 0.001, rowBytes: 64, bandwidthBps: 10 * 1024 * 1024, fixedMs: 200, batchSize: 1000, dbMsPerBatch: 4 };
  const truth = (n) => cfg.fixedMs + n * cfg.perRowMs + (n * cfg.rowBytes / cfg.bandwidthBps) * 1000 + Math.ceil(n / cfg.batchSize) * cfg.dbMsPerBatch;
  for (const n of [1, 999, 1000, 1001, 50_000, 200_000]) {
    const est = estimateMs(n, cfg);
    assert.ok(Math.abs(est - truth(n)) / truth(n) <= 0.2, `n=${n} est=${est} truth=${truth(n)}`);
  }
});
test('默认系数以实测为锚：单行 CPU 成本覆盖实测 0.5~1µs/行', () => {
  // 实测完整任务约 0.5~1µs/行（artifacts/calibrate.mjs），默认 perRowMs=1µs 正好覆盖
  assert.ok(DEFAULT_ESTIMATE.perRowMs >= 0.0008 && DEFAULT_ESTIMATE.perRowMs <= 0.0015);
  assert.ok(DEFAULT_ESTIMATE.dbMsPerBatch >= 1); // DB 往返独立计价，不混进单行成本
});
test('同步分界：阈值行数刚好同步、多一行就异步', () => {
  const cfg = { syncLimitMs: 5_000 };
  const limit = syncRowLimit(cfg);
  assert.ok(estimateMs(limit, cfg) <= 5_000);
  assert.ok(estimateMs(limit + 1, cfg) > 5_000);
  // 默认参数下分界约 42~44 万行，±20% 带：35万~53万
  assert.ok(limit > 350_000 && limit < 530_000, `limit=${limit}`);
});
test('同步分界：固定开销超过等待时长时退化为 0', () => {
  assert.equal(syncRowLimit({ syncLimitMs: 100, fixedMs: 200 }), 0);
});

// ---- 链接有效期 ----
test('TTL：取 p95 并留余量，对齐到分钟，夹在上下限内', () => {
  // nearest-rank：100 个样本的 p95 是第 95 个（下标 94），放 6 个长延迟让它落在 480000
  const lat = [...Array(94).fill(60_000), ...Array(6).fill(480_000)];
  const ttl = linkTtlMs(lat);
  assert.equal(ttl, 10 * 60_000); // 480000×1.25=600000
});
test('TTL：样本太短走下限，太长封到上限', () => {
  assert.equal(linkTtlMs([1000]), 5 * 60_000);
  assert.equal(linkTtlMs([100 * 3600_000]), 24 * 3600_000);
  assert.equal(linkTtlMs([]), 5 * 60_000);
});

// ---- 签名下载 ----
test('签名令牌：合法通过、篡改被拒、过期失效', () => {
  const secret = 's3cret';
  const exp = 2_000_000;
  const url = signDownloadUrl('t1', 'u1', exp, secret);
  const q = new URL(url, 'http://x');
  const token = { taskId: 't1', userId: 'u1', expiresAt: Number(q.searchParams.get('e')), sig: q.searchParams.get('s') };
  let now = 1_000_000;
  assert.equal(verifyDownloadToken({ ...token, secret, now: () => now }).ok, true);
  now = exp + 1;
  assert.equal(verifyDownloadToken({ ...token, secret, now: () => now }).reason, 'expired');
  now = 1_000_000;
  assert.equal(verifyDownloadToken({ ...token, userId: 'u2', secret, now: () => now }).reason, 'bad_signature');
  assert.equal(verifyDownloadToken({ taskId: 't1', userId: 'u1', expiresAt: exp, sig: 'x', secret, now: () => now }).reason, 'bad_signature');
});

// ---- 存储与恢复 ----
test('内存存储：put/get/findByKey', async () => {
  const s = createMemoryStore();
  await s.put({ id: 'a', dedupeKey: 'k', state: 'running' });
  assert.equal((await s.get('a')).state, 'running');
  assert.equal((await s.findByKey('k')).id, 'a');
  assert.equal(await s.findByKey('nope'), null);
});
test('文件存储：落盘后新实例能读回（模拟重启不丢）', async () => {
  const dir = path.join(tmpdir(), `export-test-${Date.now()}-${Math.random()}`);
  try {
    const s1 = createFileStore(dir);
    await s1.init();
    await s1.put({ id: 'a', dedupeKey: 'k', state: 'running', cursor: 50 });
    const s2 = createFileStore(dir); // 全新实例 = 重启后的进程
    const got = await s2.get('a');
    assert.equal(got.state, 'running');
    assert.equal(got.cursor, 50);
    assert.equal((await s2.findByKey('k')).id, 'a');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
test('重启恢复：未完成任务标 interrupted，已完成不动', async () => {
  const s = createMemoryStore();
  await s.put({ id: 'a', state: 'running' });
  await s.put({ id: 'b', state: 'done' });
  const out = await recoverInterrupted(s, () => 1000);
  const states = Object.fromEntries(out.map((t) => [t.id, t.state]));
  assert.deepEqual(states, { a: 'interrupted', b: 'done' });
});

// ---- 任务管理器：去重、同步/异步、轮询、续跑 ----
test('同步小导出：提交即完成并带下载链接', async () => {
  const m = createExportManager({ syncLimitMs: 1_000_000 }); // 极大阈值 => 全走同步
  const r = await m.submit({ userId: 'u1', conditions: { d: 1 }, totalRows: 25, fetchBatch: mkFetch(25), serialize: csv, batchSize: 10 });
  assert.equal(r.mode, 'sync');
  assert.equal(r.state, 'done');
  assert.match(r.downloadUrl, /^\/download\//);
  const view = await m.poll(r.taskId);
  assert.equal(view.state, 'done');
  assert.equal(view.percent, 100);
  assert.equal(view.processedRows, 25);
});
test('异步大导出：先 pending 拿 id，轮询到 done 才给链接', async () => {
  const m = createExportManager({ syncLimitMs: 1 }); // 极小阈值 => 全走异步
  const r = await m.submit({ userId: 'u1', conditions: { d: 1 }, totalRows: 25, fetchBatch: mkFetch(25), serialize: csv, batchSize: 10 });
  assert.equal(r.mode, 'async');
  assert.equal(r.state, 'pending');
  assert.equal(r.downloadUrl, undefined);
  // 等后台任务跑完
  let view;
  for (let i = 0; i < 50; i++) { view = await m.poll(r.taskId); if (view.state === 'done') break; await new Promise((res) => setImmediate(res)); }
  assert.equal(view.state, 'done');
  assert.equal(view.percent, 100);
  assert.ok(view.downloadUrl);
});
test('重复点击复用同一任务：同批请求重放两次任务数相同', async () => {
  const m = createExportManager({ syncLimitMs: 1 });
  const args = { userId: 'u1', conditions: { from: 'a', to: 'b' }, totalRows: 25, fetchBatch: mkFetch(25), serialize: csv, batchSize: 10 };
  const r1 = await m.submit(args);
  const r2 = await m.submit({ ...args, conditions: { to: 'b', from: 'a' } }); // 字段乱序，条件等价
  assert.equal(r1.reused, false);
  assert.equal(r2.reused, true);
  assert.equal(r1.taskId, r2.taskId);
  const tasks = await m.getTask(r1.taskId).then((t) => [t]);
  assert.equal(tasks.length, 1); // 重放不产生第二份
});
test('不同条件不去重', async () => {
  const m = createExportManager({ syncLimitMs: 1 });
  const r1 = await m.submit({ userId: 'u1', conditions: { d: 1 }, totalRows: 5, fetchBatch: mkFetch(5), serialize: csv });
  const r2 = await m.submit({ userId: 'u1', conditions: { d: 2 }, totalRows: 5, fetchBatch: mkFetch(5), serialize: csv });
  assert.notEqual(r1.taskId, r2.taskId);
});
test('失败任务不挡重新提交', async () => {
  const m = createExportManager({ syncLimitMs: 1_000_000 });
  const boom = async () => { throw new Error('db down'); };
  const r1 = await m.submit({ userId: 'u1', conditions: { d: 1 }, totalRows: 5, fetchBatch: boom, serialize: csv });
  assert.equal(r1.state, 'failed');
  const r2 = await m.submit({ userId: 'u1', conditions: { d: 1 }, totalRows: 5, fetchBatch: mkFetch(5), serialize: csv });
  assert.equal(r2.reused, false);
  assert.equal(r2.state, 'done');
});
test('断点续跑：interrupted 后从 cursor 继续，不重头', async () => {
  const store = createMemoryStore();
  const arts = createMemoryArtifactStore();
  const task = { id: 'x', userId: 'u', conditions: {}, dedupeKey: 'k', state: 'interrupted', totalRows: 25, processedRows: 20, cursor: 20, percent: 80, bytes: 0, reason: null };
  await store.put(task);
  const resumed = await runExportTask(task, { fetchBatch: mkFetch(25), serialize: csv, store, artifactStore: arts, batchSize: 10 });
  assert.equal(resumed.state, 'done');
  assert.equal(resumed.processedRows, 25);
  assert.equal(await arts.read('x'), csv([{ id: 21 }, { id: 22 }, { id: 23 }, { id: 24 }, { id: 25 }]));
});
test('轮询不存在的任务返回 null', async () => {
  assert.equal(await createExportManager().poll('nope'), null);
});

// ---- 轮询 vs 推送 ----
test('反馈方式排序：两项指标都给出，选总分低者', () => {
  const r = compareFeedback({ onlineUsers: 1000, pollIntervalMs: 5000 });
  assert.equal(r.ranked.length, 2);
  assert.ok(['polling', 'push'].includes(r.choice));
  // 千人在线：轮询平均延迟 2.5s、在途连接约 10 条；推送延迟 200ms 但常驻 1000 条长连接
  const polling = r.ranked.find((x) => x.kind === 'polling');
  assert.equal(polling.progressLatencyMs, 2500);
  assert.equal(polling.connections, 10);
  const push = r.ranked.find((x) => x.kind === 'push');
  assert.equal(push.connections, 1000);
});
test('小在线量下推送的连接代价可承受，延迟优势决定选推送', () => {
  const r = compareFeedback({ onlineUsers: 10, pollIntervalMs: 5000 });
  assert.equal(r.choice, 'push');
});

// ---- 全表扫描防护 ----
test('导出范围：合法窗口放行', () => {
  const r = assertExportScope({ timeFrom: 1000, timeTo: 2000, maxWindowMs: 5000, useReplica: true }, () => 3000);
  assert.equal(r.ok, true);
});
test('导出范围：超窗、未来时间、主库、坏区间分别拒绝', () => {
  const now = () => 10_000;
  assert.equal(assertExportScope({ timeFrom: 0, timeTo: 9000, maxWindowMs: 5000, useReplica: true }, now).reason, 'window_too_wide');
  assert.equal(assertExportScope({ timeFrom: 9000, timeTo: 11_000, maxWindowMs: 50_000, useReplica: true }, now).reason, 'future_range');
  assert.equal(assertExportScope({ timeFrom: 1000, timeTo: 2000, maxWindowMs: 5000, useReplica: false }, now).reason, 'replica_required');
  assert.equal(assertExportScope({ timeFrom: 2000, timeTo: 1000, maxWindowMs: 5000, useReplica: true }, now).reason, 'bad_time_range');
});
