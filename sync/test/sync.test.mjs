
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createVersionVector, mergeFields } from '../src/sync.mjs';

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
