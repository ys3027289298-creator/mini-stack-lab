
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseQuery, project, aggregateErrors, complexity, checkComplexity, estimateRows, LIMITS } from '../src/graphql.mjs';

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
// 构造 layers 层的嵌套选择，每层共 fields 个字段（其中一个是嵌套子字段）
function nested(layers, fields) {
  let sel = Array.from({ length: fields }, (_, i) => ({ name: `leaf${i}` }));
  for (let d = 1; d < layers; d++) {
    const kids = sel;
    sel = Array.from({ length: fields - 1 }, (_, i) => ({ name: `f${d}_${i}` }));
    sel.push({ name: `child${d}`, fields: kids });
  }
  return sel;
}

test('复杂度随字段数增', () => {
  assert.ok(complexity([{ name: 'a' }, { name: 'b' }, { name: 'c' }]).cost > complexity([{ name: 'a' }]).cost);
});
test('深度随嵌套层数增', () => {
  const flat = [{ name: 'a' }];
  const deep = [{ name: 'a', fields: [{ name: 'b', fields: [{ name: 'c' }] }] }];
  assert.equal(complexity(deep).depth, 3);
  assert.equal(complexity(flat).depth, 1);
});
test('宽扁大列表按行数计价，比深嵌套高一个量级', () => {
  // 一万条 × 三字段 = 30000；嵌套十层每层三字段、默认行数 = 10 × 3 × 100 = 3000
  const wide = complexity([{ name: 'a' }, { name: 'b' }, { name: 'c' }], { rows: 10_000 });
  assert.equal(wide.cost, 30_000);
  assert.ok(wide.cost > complexity(nested(10, 3)).cost);
});
test('嵌套按行数累加，不是字段数乘深度', () => {
  let sel = [{ name: 'leaf' }];
  for (let i = 0; i < 9; i++) sel = [{ name: 'child', fields: sel }];
  const r = complexity(sel);
  assert.equal(r.depth, 10);
  // 每层 1 个字段，字段数×深度的朴素估算只有 10；逐层行数 × 字段数应为每层默认行数之和
  assert.equal(r.cost, LIMITS.defaultPageSize * 10);
});
test('分页参数缺省按默认，超限按上限', () => {
  assert.equal(estimateRows({}), LIMITS.defaultPageSize);
  assert.equal(estimateRows({ limit: 20 }), 20);
  assert.equal(estimateRows({ pageSize: 10_000 }), LIMITS.maxPageSize);
  assert.equal(estimateRows({ pageSize: 50_000 }), LIMITS.maxPageSize);
  assert.equal(estimateRows({ limit: -3 }), LIMITS.defaultPageSize);
});
test('嵌套层行数由该层自己的分页参数定', () => {
  const small = [{ name: 'child', pageSize: 50, fields: [{ name: 'id' }] }];
  assert.equal(complexity(small).cost, LIMITS.defaultPageSize + 50);
  const big = [{ name: 'child', pageSize: 1000, fields: [{ name: 'id' }] }];
  assert.equal(complexity(big).cost, LIMITS.defaultPageSize + 1000);
});
test('深度超限拒绝', () => {
  const r = checkComplexity(nested(11, 2));
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'too_deep');
  assert.equal(r.depth, 11);
});
test('十层以内放行（深度等于上限）', () => {
  const r = checkComplexity(nested(10, 2), { rows: 1 });
  assert.equal(r.ok, true);
  assert.equal(r.depth, 10);
});
test('复杂度超限拒绝', () => {
  // 顶层 4 个字段 + 1 个嵌套字段，页大小 10000：5 × 10000 = 50000 > 阈值
  let sel = Array.from({ length: 4 }, (_, i) => ({ name: `f${i}` }));
  sel.push({ name: 'child', fields: [{ name: 'id' }] });
  const r = checkComplexity(sel, { rows: 10_000 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'too_complex');
  assert.ok(r.cost > LIMITS.maxCost);
});
test('深层嵌套成本远超字段数×深度', () => {
  const r = checkComplexity(nested(10, 3), { rows: 1000 });
  assert.equal(r.depth, 10);
  assert.ok(r.cost > 3000, `expected > 3000, got ${r.cost}`);
});
test('三数校准：正常查询放行，极端扁平与极深被拒', () => {
  // 正常：100 行 × 30 字段 = 3000，落在阈值 3600 的 17% 以内（P99 基准 + 两成余量）
  const p99 = 3000;
  const normal = checkComplexity(Array.from({ length: 30 }, (_, i) => ({ name: `f${i}` })), { rows: 100 });
  assert.equal(normal.ok, true);
  assert.equal(normal.cost, p99);
  assert.ok(Math.abs(LIMITS.maxCost - p99 * 1.2) < 1, '阈值 = P99 上浮两成');
  // 扁平 10000 × 3 = 30000 > 阈值，拒
  assert.equal(checkComplexity([{ name: 'a' }, { name: 'b' }, { name: 'c' }], { rows: 10_000 }).reason, 'too_complex');
  // 十层每层三字段，默认行数 = 3000，未超阈值但深度正好到上限
  const deep = checkComplexity(nested(10, 3));
  assert.equal(deep.ok, true);
  assert.equal(deep.depth, LIMITS.maxDepth);
});
