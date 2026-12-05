
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTree, flattenDeep, paginateRoots, mask } from '../src/comment.mjs';

const list = [
  { id: 1, parentId: null, text: 'a' },
  { id: 2, parentId: 1, text: 'b' },
  { id: 3, parentId: 2, text: 'c' },
  { id: 4, parentId: null, text: 'd' },
];
test('根级两条', () => {
  assert.equal(buildTree(list).length, 2);
});
test('子评论挂到父上', () => {
  assert.equal(buildTree(list)[0].children[0].id, 2);
});
test('三层嵌套', () => {
  const t = buildTree(list);
  assert.equal(t[0].children[0].children[0].id, 3);
});
test('展开带深度', () => {
  const f = flattenDeep(buildTree(list), { maxDepth: 3 });
  assert.equal(f.find((c) => c.id === 3).depth, 2);
});
test('超深度标记折叠', () => {
  const f = flattenDeep(buildTree(list), { maxDepth: 1 });
  assert.ok(f.some((c) => c.collapsed));
});
test('分页取第一页', () => {
  const r = paginateRoots(buildTree(list), 1, 1);
  assert.equal(r.items.length, 1);
  assert.equal(r.pages, 2);
});
test('页码超范围夹住', () => {
  assert.equal(paginateRoots(buildTree(list), 9, 1).page, 2);
});
test('每页为零安全', () => {
  assert.deepEqual(paginateRoots(buildTree(list), 1, 0).items, []);
});
test('敏感词打码长度不变', () => {
  const m = mask('这是坏词啊', ['坏词']);
  assert.equal(m.length, 5);
  assert.ok(!m.includes('坏词'));
});
test('无敏感词原样', () => {
  assert.equal(mask('正常内容', ['坏词']), '正常内容');
});
