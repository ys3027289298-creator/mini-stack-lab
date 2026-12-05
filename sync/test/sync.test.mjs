
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createVersionVector, mergeFields, mergeCartStates, cartEnvelopeWinner, createServerCart, createCachedCart, replayCartEvents } from '../src/sync.mjs';

test('递增', () => {
  const v = createVersionVector();
  v.bump('a');
  assert.equal(v.get().a, 1);
});
test('多次递增', () => {
  const v = createVersionVector();
  v.bump('a'); v.bump('a');
  assert.equal(v.get().a, 2);
});
test('合并取逐节点最大', () => {
  const v = createVersionVector({ a: 3, b: 1 });
  v.merge({ a: 1, b: 5 });
  assert.deepEqual(v.get(), { a: 3, b: 5 });
});
test('相同版本 equal', () => {
  const v = createVersionVector();
  assert.equal(v.compare({ a: 1 }, { a: 1 }), 'equal');
});
test('一方全大是 ahead', () => {
  const v = createVersionVector();
  assert.equal(v.compare({ a: 2 }, { a: 1 }), 'ahead');
});
test('一方全小是 behind', () => {
  const v = createVersionVector();
  assert.equal(v.compare({ a: 1 }, { a: 2 }), 'behind');
});
test('互有大小是并发冲突', () => {
  const v = createVersionVector();
  assert.equal(v.compare({ a: 2, b: 1 }, { a: 1, b: 2 }), 'concurrent');
});

test('后写覆盖', () => {
  const local = { n: { v: 1, at: 10 } };
  const remote = { n: { v: 2, at: 20 } };
  assert.equal(mergeFields(local, remote).n.v, 2);
});
test('同时刻按节点 id 定序', () => {
  const local = { n: { v: 1, at: 10, node: 'b' } };
  const remote = { n: { v: 2, at: 10, node: 'a' } };
  assert.equal(mergeFields(local, remote).n.v, 1);
});
test('单边字段保留', () => {
  assert.deepEqual(Object.keys(mergeFields({ a: { v: 1, at: 1 } }, { b: { v: 2, at: 2 } })).sort(), ['a', 'b']);
});
test('强制本地策略', () => {
  assert.equal(mergeFields({ a: { v: 1, at: 1 } }, { a: { v: 9, at: 9 } }, 'local').a.v, 1);
});
test('强制远端策略', () => {
  assert.equal(mergeFields({ a: { v: 1, at: 9 } }, { a: { v: 9, at: 1 } }, 'remote').a.v, 9);
});

// ---- 购物车多端同步：服务端为准、LWW、删除墓碑 ----
const live = (key, at, node, extra = {}) => ({ key, sku: key, qty: 1, priceCents: 3990, deleted: false, at, node, ...extra });
const tomb = (key, at, node) => ({ key, deleted: true, at, node });

test('mergeCartStates：时间戳新的覆盖旧的', () => {
  const merged = mergeCartStates({ x: live('x', 10, 'phone', { qty: 1 }) }, { x: live('x', 20, 'web', { qty: 3 }) });
  assert.equal(merged.x.at, 20);
  assert.equal(merged.x.qty, 3);
});

test('mergeCartStates：同时刻按节点 id 字典序定序', () => {
  const merged = mergeCartStates({ x: live('x', 10, 'b') }, { x: live('x', 10, 'a') });
  assert.equal(merged.x.node, 'b'); // 'b' >= 'a'，本地（b）胜
});

test('删除墓碑时间更晚时，旧的加购副本不会把商品加回来', () => {
  // 手机缓存里还有 t=10 加的 X；网页在 t=20 删掉了 X（墓碑）
  const merged = mergeCartStates({ x: live('x', 10, 'phone') }, { x: tomb('x', 20, 'web') });
  assert.equal(merged.x.deleted, true);
  const server = createServerCart();
  server.apply(merged.x);
  assert.deepEqual(server.lines(), []);
});

test('更早的墓碑不能压住更晚的重新加购', () => {
  const merged = mergeCartStates({ x: tomb('x', 10, 'web') }, { x: live('x', 30, 'phone') });
  assert.equal(merged.x.deleted, false);
  assert.equal(merged.x.at, 30);
});

test('服务端购物车：删除写墓碑、lines 过滤墓碑、state 保留墓碑', () => {
  const s = createServerCart();
  s.upsertLine({ key: 'a|', sku: 'a', qty: 1, priceCents: 3990 }, { at: 1, node: 'phone' });
  s.upsertLine({ key: 'b|', sku: 'b', qty: 2, priceCents: 100 }, { at: 2, node: 'phone' });
  s.removeLine('a|', { at: 3, node: 'web' });
  assert.deepEqual(s.lines().map((l) => l.key), ['b|']);
  assert.equal(s.state()['a|'].deleted, true);
  // 一台旧设备把 t=1 的旧加购推上来，LWW 下墓碑 t=3 仍然赢
  s.apply(live('a|', 1, 'phone'));
  assert.equal(s.get('a|').deleted, true);
  assert.deepEqual(s.lines().map((l) => l.key), ['b|']);
});

test('手机加购、网页拉取可见；网页删除后手机同步收敛为空', () => {
  const server = createServerCart();
  const phone = createCachedCart({ server, node: 'phone' });
  const web = createCachedCart({ server, node: 'web' });

  phone.addLine({ sku: 'x', qty: 1, priceCents: 3990 }, { at: 10 });
  assert.deepEqual(web.pull().map((l) => l.key), ['x|']); // 网页结算不再是空车

  web.removeLine('x|', { at: 20 });
  assert.deepEqual(server.lines(), []); // 服务端只剩墓碑
  const phoneAfter = phone.sync();
  assert.deepEqual(phoneAfter, []); // 手机缓存合入墓碑，X 消失
  assert.equal(phone.state()['x|'].deleted, true);
});

test('离线加购堆积，恢复后按序 flush 到服务端', () => {
  const server = createServerCart();
  const phone = createCachedCart({ server, node: 'phone', online: false });
  phone.addLine({ sku: 'y', qty: 1, priceCents: 100 }, { at: 5 });
  phone.addLine({ sku: 'z', qty: 1, priceCents: 200 }, { at: 6 });
  assert.equal(phone.pendingCount, 2);
  assert.deepEqual(server.lines(), []); // 离线期间服务端不知道
  phone.setOnline(true);
  const r = phone.flush();
  assert.equal(r.sent, 2);
  assert.deepEqual(server.lines().map((l) => l.key).sort(), ['y|', 'z|']);
});

test('离线期间另一台设备删了同一商品，恢复同步不会复活', () => {
  const server = createServerCart();
  const phone = createCachedCart({ server, node: 'phone', online: false });
  const web = createCachedCart({ server, node: 'web' });
  // 早先两端都有 X（t=1）
  server.upsertLine({ key: 'x|', sku: 'x', qty: 1, priceCents: 3990 }, { at: 1, node: 'phone' });
  phone.pull();
  // 手机离线后，网页删除 X（t=20）
  web.pull();
  web.removeLine('x|', { at: 20 });
  // 手机恢复并同步：拉到墓碑；手机没有积压对 X 的新修改
  phone.setOnline(true);
  assert.deepEqual(phone.sync(), []);
  assert.deepEqual(server.lines(), []);
});

test('反例对照：登录瞬间用旧本地全量覆盖会把已删除商品加回来', () => {
  // 正确路径：LWW + 墓碑
  const correct = mergeCartStates({ x: live('x', 10, 'phone') }, { x: tomb('x', 20, 'web') });
  assert.equal(correct.x.deleted, true);

  //  naive 路径：登录时直接拿手机本地旧购物车整份覆盖服务端（无墓碑、无时间合并）
  const naiveServerState = { x: live('x', 10, 'phone') }; // 整份覆盖
  assert.equal(naiveServerState.x.deleted, false);
  // 网页下次拉取，被删掉的 X 原样回来
  const webCache = mergeCartStates({}, naiveServerState);
  assert.deepEqual(Object.values(webCache).filter((e) => !e.deleted).map((e) => e.key), ['x']);
});

test('事件日志重放两次，服务端状态与有效行完全相同', () => {
  const events = [
    { type: 'add', key: 'a|', sku: 'a', qty: 1, priceCents: 3990, at: 1, node: 'phone' },
    { type: 'add', key: 'b|', sku: 'b', qty: 2, priceCents: 100, at: 2, node: 'phone' },
    { type: 'remove', key: 'a|', at: 3, node: 'web' },
    { type: 'add', key: 'c|', sku: 'c', qty: 1, priceCents: 50, at: 4, node: 'web' },
  ];
  const r1 = replayCartEvents(events);
  const r2 = replayCartEvents(events);
  assert.deepEqual(r2.state, r1.state);
  assert.deepEqual(r2.lines, r1.lines);
  assert.deepEqual(r1.lines.map((l) => l.key).sort(), ['b|', 'c|']);
  assert.equal(r1.state['a|'].deleted, true);
});

test('cartEnvelopeWinner 单边缺失时返回另一边', () => {
  assert.equal(cartEnvelopeWinner(null, tomb('x', 1, 'w')).deleted, true);
  assert.equal(cartEnvelopeWinner(live('x', 1, 'p'), null).key, 'x');
});
