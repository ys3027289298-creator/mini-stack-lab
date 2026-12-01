
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseQuery, project, aggregateErrors, complexity } from '../src/graphql.mjs';

test('解析字段', () => {
  assert.deepEqual(parseQuery('id name').map((s) => s.name), ['id', 'name']);
});
test('解析别名', () => {
  const s = parseQuery('a: b')[0];
  assert.equal(s.alias, 'a');
  assert.equal(s.name, 'b');
});
test('忽略 query 关键字', () => {
  assert.deepEqual(parseQuery('query id'), [{ name: 'id', alias: null }]);
});
test('投影命中', () => {
  const r = project(parseQuery('id name'), { id: 1, name: 'x', extra: 9 });
  assert.deepEqual(r.data, { id: 1, name: 'x' });
  assert.equal(r.errors.length, 0);
});
test('别名生效', () => {
  const r = project(parseQuery('uid: id'), { id: 7 });
  assert.equal(r.data.uid, 7);
});
test('缺字段记错误', () => {
  const r = project(parseQuery('id nope'), { id: 1 });
  assert.equal(r.errors[0].path, 'nope');
});
test('错误按路径聚合', () => {
  const r = aggregateErrors([
    { path: 'a.b', message: 'x' },
    { path: 'a.b', message: 'y' },
  ]);
  assert.equal(r.length, 1);
  assert.deepEqual(r[0].messages, ['x', 'y']);
});
test('错误按路径排序', () => {
  const r = aggregateErrors([{ path: 'z' }, { path: 'a' }]);
  assert.equal(r[0].path, 'a');
});
test('复杂度随字段数增', () => {
  assert.ok(complexity(parseQuery('a b c')) > complexity(parseQuery('a')));
});
test('复杂度随深度增', () => {
  const s = parseQuery('a');
  assert.ok(complexity(s, 3) > complexity(s, 1));
});
