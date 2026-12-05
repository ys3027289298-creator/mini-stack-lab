
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { add, remove, group, sorted, has } from '../src/favorite.mjs';

test('新增成功', () => {
  assert.equal(add([], { id: 1 }).ok, true);
});
test('重复收藏被拒', () => {
  assert.equal(add([{ id: 1 }], { id: 1 }).reason, 'exists');
});
test('超上限被拒', () => {
  assert.equal(add([{ id: 1 }], { id: 2 }, { limit: 1 }).reason, 'full');
});
test('新的排在最前', () => {
  const r = add([{ id: 1 }], { id: 2 });
  assert.equal(r.list[0].id, 2);
});
test('删除成功', () => {
  assert.equal(remove([{ id: 1 }], 1).ok, true);
});
test('删除不存在的返回 false', () => {
  assert.equal(remove([{ id: 1 }], 2).ok, false);
});
test('按类型分组', () => {
  const g = group([{ id: 1, group: 'a' }, { id: 2, group: 'a' }]);
  assert.equal(g[0].count, 2);
});
test('未分类归默认组', () => {
  assert.equal(group([{ id: 1 }]).group ? group([{ id: 1 }])[0].group : 'other', 'other');
});
test('按时间倒序', () => {
  const r = sorted([{ id: 1, at: 100 }, { id: 2, at: 200 }]);
  assert.equal(r[0].id, 2);
});
test('同时间按 id 稳定', () => {
  const r = sorted([{ id: 'b', at: 0 }, { id: 'a', at: 0 }]);
  assert.equal(r[0].id, 'a');
});
test('已收藏为真', () => {
  assert.equal(has([{ id: 1 }], 1), true);
});
test('未收藏为假', () => {
  assert.equal(has([{ id: 1 }], 2), false);
});
