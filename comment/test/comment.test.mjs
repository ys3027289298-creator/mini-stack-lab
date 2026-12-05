
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTree, flattenDeep, paginateRoots, mask,
  encodeCursor, decodeCursor, pageComments, loadReplies, rankCursorStrategies } from '../src/comment.mjs';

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

// —— 游标分页 ——
const comments = [
  { id: 1, parentId: null, at: 100, text: 'r1' },
  { id: 2, parentId: 1, at: 110, text: 'c1' },
  { id: 3, parentId: 1, at: 105, text: 'c2' },
  { id: 4, parentId: null, at: 200, text: 'r2' },
  { id: 5, parentId: null, at: 300, text: 'r3' },
  { id: 6, parentId: null, at: 400, text: 'r4' },
];
const ids = (r) => r.items.map((c) => c.id);

test('游标分页不重复不漏', () => {
  const seen = [];
  let cursor = null;
  while (true) {
    const r = pageComments(comments, { cursor, perPage: 2 });
    seen.push(...ids(r));
    if (!r.hasMore) break;
    cursor = r.nextCursor;
  }
  assert.deepEqual(seen.sort((a, b) => a - b), [1, 4, 5, 6]);
});

test('翻页与刷新由游标区分', () => {
  const refresh = pageComments(comments, { perPage: 2 });
  assert.equal(refresh.mode, 'refresh');
  const first = pageComments(comments, { perPage: 2 });
  const next = pageComments(comments, { cursor: first.nextCursor, perPage: 2 });
  assert.equal(next.mode, 'page');
});

test('翻页时插入新评论不重复', () => {
  const first = pageComments(comments, { perPage: 2 });
  // 两次请求之间进来一条更新的评论
  const live = [...comments, { id: 7, parentId: null, at: 500, text: 'r5' }];
  const second = pageComments(live, { cursor: first.nextCursor, perPage: 2 });
  assert.deepEqual(ids(first).concat(ids(second)), [6, 5, 4, 1]);
});

test('刷新能看到新评论', () => {
  const before = pageComments(comments, { perPage: 2 });
  const live = [...comments, { id: 7, parentId: null, at: 500, text: 'r5' }];
  const after = pageComments(live, { perPage: 2 });
  assert.deepEqual(ids(after), [7, 6]);
  assert.notDeepEqual(ids(before), ids(after));
});

test('时间相同用 id 做第二排序键，翻页仍唯一', () => {
  const same = [
    { id: 10, parentId: null, at: 100, text: 'a' },
    { id: 11, parentId: null, at: 100, text: 'b' },
    { id: 12, parentId: null, at: 100, text: 'c' },
  ];
  const p1 = pageComments(same, { perPage: 2 });
  const p2 = pageComments(same, { cursor: p1.nextCursor, perPage: 2 });
  assert.deepEqual(ids(p1).concat(ids(p2)), [12, 11, 10]);
});

test('回复默认不带正文只带计数', () => {
  const r = pageComments(comments, { perPage: 10 });
  const root1 = r.items.find((c) => c.id === 1);
  assert.equal(root1.replyCount, 2);
  assert.equal(root1.replies, undefined);
});

test('按需取回复，按时间正序', () => {
  const r = loadReplies(comments, [1]);
  assert.deepEqual(r.get(1).map((c) => c.id), [3, 2]);
});

test('同时展示时回复按正序挂载', () => {
  const r = pageComments(comments, { perPage: 10, withReplies: true });
  const root1 = r.items.find((c) => c.id === 1);
  assert.deepEqual(root1.replies.map((c) => c.id), [3, 2]);
});

test('同一批数据重放两次结果一致', () => {
  const a = pageComments(comments, { cursor: encodeCursor({ id: 5, at: 300 }), perPage: 2 });
  const b = pageComments(comments, { cursor: encodeCursor({ id: 5, at: 300 }), perPage: 2 });
  assert.deepEqual(a, b);
});

test('非法游标报错而不是当刷新', () => {
  assert.throws(() => pageComments(comments, { cursor: 'not-a-cursor' }), RangeError);
  assert.throws(() => decodeCursor('bm90LWN1cnNvcg'), RangeError);
});

test('游标策略按唯一性与语义排序', () => {
  const ranked = rankCursorStrategies();
  assert.equal(ranked[0].name, 'time+id');
  assert.equal(ranked.at(-1).name, 'time');
});

test('偏移分页在插入时重复（保留作对照）', () => {
  const page1 = paginateRoots([...comments].sort((a, b) => b.at - a.at), 1, 2);
  const live = [...comments, { id: 7, parentId: null, at: 500, text: 'r5' }].sort((a, b) => b.at - a.at);
  const page2 = paginateRoots(live, 2, 2);
  const dup = page1.items.filter((c) => page2.items.some((d) => d.id === c.id));
  assert.ok(dup.length > 0);
});

test('字符串主键也能做游标', () => {
  const str = [
    { id: 'c', parentId: null, at: 1 },
    { id: 'b', parentId: null, at: 1 },
    { id: 'a', parentId: null, at: 1 },
  ];
  const p1 = pageComments(str, { perPage: 2 });
  const p2 = pageComments(str, { cursor: p1.nextCursor, perPage: 2 });
  assert.deepEqual(ids(p1).concat(ids(p2)), ['c', 'b', 'a']);
});
