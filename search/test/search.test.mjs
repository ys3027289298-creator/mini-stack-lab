
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseQuery, snippet, paginate, emptyState } from '../src/search.mjs';

test('普通词', () => {
  assert.deepEqual(parseQuery('hello world').plain, ['hello', 'world']);
});
test('加号表示必须包含', () => {
  assert.deepEqual(parseQuery('+must').must, ['must']);
});
test('减号表示排除', () => {
  assert.deepEqual(parseQuery('-bad').exclude, ['bad']);
});
test('混合解析', () => {
  const r = parseQuery('a +b -c');
  assert.deepEqual([r.plain, r.must, r.exclude], [['a'], ['b'], ['c']]);
});
test('空查询标记', () => {
  assert.equal(parseQuery('  ').empty, true);
});
test('单个减号当普通词', () => {
  assert.deepEqual(parseQuery('-').plain, ['-']);
});

test('命中给片段', () => {
  const s = snippet('the quick brown fox', 'quick');
  assert.ok(s.includes('quick'));
});
test('前后超长加省略号', () => {
  const s = snippet('a'.repeat(100) + 'term' + 'b'.repeat(100), 'term', { radius: 5 });
  assert.ok(s.startsWith('…') && s.endsWith('…'));
});
test('未命中返回 null', () => {
  assert.equal(snippet('abc', 'z'), null);
});

test('分页换算', () => {
  const p = paginate(100, 2, 10);
  assert.equal(p.from, 10);
  assert.equal(p.to, 20);
});
test('页数取上界', () => {
  assert.equal(paginate(25, 1, 10).pages, 3);
});
test('超范围页夹住', () => {
  assert.equal(paginate(25, 99, 10).page, 3);
});
test('零每页安全', () => {
  assert.equal(paginate(10, 1, 0).pages, 0);
});

test('空查询为空态', () => {
  assert.equal(emptyState('', 0), 'idle');
});
test('无结果', () => {
  assert.equal(emptyState('x', 0), 'no_result');
});
test('有结果', () => {
  assert.equal(emptyState('x', 3), 'ready');
});
