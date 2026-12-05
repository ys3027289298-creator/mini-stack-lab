import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FavoriteStore, duplicateRate } from '../src/store.mjs';
import { add } from '../src/favorite.mjs';

// 反例：应用层先查后写。两道请求拿同一份快照，都判「没有」，各加一条
test('先查后写在并发下产生重复', () => {
  const snapshot = []; // 两道请求同时读到的列表
  const r1 = add(snapshot, { id: 1 });
  const r2 = add(snapshot, { id: 1 });
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true); // 都成功了，合并后就是两条
  const merged = [...r1.list, ...r2.list].map((x) => ({ userId: 'u', itemId: x.id }));
  assert.equal(duplicateRate(merged), 0.5);
});

test('唯一约束：连点两次只写一条，第二次收到冲突反馈', () => {
  const s = new FavoriteStore();
  assert.equal(s.addFavorite('u', 1).ok, true);
  const dup = s.addFavorite('u', 1);
  assert.equal(dup.ok, false);
  assert.equal(dup.reason, 'conflict');
  assert.equal(dup.state, true); // 带上当前状态，前端据此刷新而不是静默
  assert.equal(s.count('u'), 1);
});

test('设置接口幂等：重复调用结果相同、不报错', () => {
  const s = new FavoriteStore();
  assert.deepEqual(s.setFavorite('u', 1, true), { ok: true, state: true, changed: true });
  assert.deepEqual(s.setFavorite('u', 1, true), { ok: true, state: true, changed: false });
  assert.deepEqual(s.setFavorite('u', 1, false), { ok: true, state: false, changed: true });
  assert.deepEqual(s.setFavorite('u', 1, false), { ok: true, state: false, changed: false });
  assert.equal(s.count('u'), 0);
});

test('切换接口容忍重复调用：同一 requestId 只执行一次', () => {
  const s = new FavoriteStore();
  const first = s.toggleFavorite('u', 1, { requestId: 'r1' });
  assert.equal(first.state, true);
  const retry = s.toggleFavorite('u', 1, { requestId: 'r1' });
  assert.equal(retry.state, true); // 不会被翻回去
  assert.equal(retry.deduped, true);
  assert.equal(s.count('u'), 1);
});

test('多端冲突：网页端旧快照的写入拿到显式冲突而非静默失败', () => {
  const s = new FavoriteStore();
  s.setFavorite('u', 1, true); // 手机上已收藏
  // 网页端还显示未收藏，用户点了一次，走的是「没有就加」
  const r = s.addFavorite('u', 1);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'conflict');
  assert.equal(r.state, true); // 前端据此提示「已收藏」并刷新，状态不再乱
  assert.equal(s.count('u'), 1);
});

test('同一串连点重放两次，收藏数相同', () => {
  const clicks = [
    (s) => s.toggleFavorite('u', 1, { requestId: 'a' }),
    (s) => s.toggleFavorite('u', 1, { requestId: 'a' }), // 重复提交
    (s) => s.toggleFavorite('u', 2, { requestId: 'b' }),
    (s) => s.setFavorite('u', 3, true),
    (s) => s.setFavorite('u', 3, true), // 幂等
    (s) => s.toggleFavorite('u', 1, { requestId: 'c' }), // 取消 1
  ];
  const replay = () => {
    const s = new FavoriteStore();
    for (const c of clicks) c(s);
    return s;
  };
  const s1 = replay();
  const s2 = replay();
  assert.equal(s1.count('u'), s2.count('u'));
  assert.equal(s1.count('u'), 2); // 2 和 3 在，1 被取消
  assert.deepEqual(
    s1.list('u').map((x) => x.itemId).sort(),
    s2.list('u').map((x) => x.itemId).sort(),
  );
});

test('重复率 = 重复条数 / 总收藏数', () => {
  const rows = [
    { userId: 'u', itemId: 1 },
    { userId: 'u', itemId: 1 },
    { userId: 'u', itemId: 2 },
    { userId: 'u', itemId: 3 },
  ];
  assert.equal(duplicateRate(rows), 1 / 4);
  assert.equal(duplicateRate([]), 0);
});
