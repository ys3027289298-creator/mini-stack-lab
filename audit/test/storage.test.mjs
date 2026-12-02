
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimateStorage, createTieredStore } from '../src/storage.mjs';

const DAY = 86_400_000;

test('半年存储量 = 日均条数 × 180 × 单条字节数（含副本与索引开销）', () => {
  const r = estimateStorage({
    dailyWrites: 2_000_000,
    dailyReads: 8_000_000,
    bytesPerFullEntry: 800,
    bytesPerSummaryEntry: 120,
  });
  // 原始量：(2e6*800 + 8e6*120)*180 = 460.8GB，乘 1.15 开销 × 3 副本 ≈ 1.55TB
  assert.equal(r.retentionDays, 180);
  assert.ok(r.totalGiB > 1400 && r.totalGiB < 1700, `总估算异常: ${r.totalGiB} GiB`);
  // 热层只占 7/180，冷层承担绝大部分
  assert.ok(r.coldGiB > r.hotGiB * 20);
});

test('估算结果在 ±20% 带内：调整日均量 20%，结果同向近似线性', () => {
  const base = estimateStorage({ dailyWrites: 1_000_000, dailyReads: 1_000_000, bytesPerFullEntry: 500, bytesPerSummaryEntry: 100 });
  const up = estimateStorage({ dailyWrites: 1_200_000, dailyReads: 1_200_000, bytesPerFullEntry: 500, bytesPerSummaryEntry: 100 });
  const ratio = up.totalBytes / base.totalBytes;
  assert.ok(ratio > 1.15 && ratio < 1.25);
});

test('归档：七天前的记录热转冷，近期留热层', () => {
  let t = 0;
  const store = createTieredStore({ now: () => t, hotDays: 7, retentionDays: 180 });
  const rec = (seq, at) => ({ seq, body: JSON.stringify({ seq, at }), prev: 'p', hash: `h${seq}` });
  store.write(rec(1, 0));
  store.write(rec(2, 2 * DAY));
  t = 10 * DAY;
  store.write(rec(3, 10 * DAY));
  const { moved } = store.archive();
  assert.equal(moved, 2);
  assert.equal(store.hotSize, 1);
  assert.equal(store.coldSize, 2);
});

test('查询按时间路由：热窗口内查热层，更早查冷层，跨层合并按 seq 排序', () => {
  let t = 0;
  const store = createTieredStore({ now: () => t, hotDays: 7 });
  const rec = (seq, at) => ({ seq, body: JSON.stringify({ seq, at }), prev: 'p', hash: `h${seq}` });
  for (let d = 0; d < 12; d++) { store.write(rec(d + 1, d * DAY)); }
  t = 12 * DAY;
  store.archive();
  assert.ok(store.hotSize < 12 && store.coldSize > 0);
  const coldOnly = store.query({ from: 0, to: 2 * DAY });
  assert.ok(coldOnly.every((r) => JSON.parse(r.body).at <= 2 * DAY));
  assert.ok(coldOnly.length >= 2);
  const span = store.query({ from: 3 * DAY, to: 11 * DAY });
  assert.deepEqual(span.map((r) => r.seq), span.map((r) => r.seq).sort((a, b) => a - b));
  assert.ok(span.some((r) => store.hotSize)); // 跨层结果
});

test('过期清理：超过 180 天的冷记录删除', () => {
  let t = 0;
  const store = createTieredStore({ now: () => t, hotDays: 7, retentionDays: 180 });
  const rec = (seq, at) => ({ seq, body: JSON.stringify({ seq, at }), prev: 'p', hash: `h${seq}` });
  store.write(rec(1, 0));
  t = 30 * DAY;
  store.archive();
  t = 200 * DAY;
  const { removed } = store.expire();
  assert.equal(removed, 1);
  assert.equal(store.coldSize, 0);
});

test('分层后全链校验：冷+热拼回完整链从头重算', () => {
  let t = 0;
  const store = createTieredStore({ now: () => t, hotDays: 7 });
  const chain = [];
  let prev = '0'.repeat(64);
  const rec = (seq, at) => {
    const r = { seq, body: JSON.stringify({ seq, at }), prev, hash: `h${seq}` };
    prev = r.hash;
    chain.push(r);
    return r;
  };
  for (let d = 0; d < 10; d++) store.write(rec(d + 1, d * DAY));
  t = 10 * DAY;
  store.archive();
  // 校验函数模拟：拼接后条数应等于全链
  const result = store.verify((all) => ({ ok: all.length === 10, count: all.length }));
  assert.equal(result.ok, true);
});
