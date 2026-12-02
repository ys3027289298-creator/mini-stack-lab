
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseQuery,
  project,
  aggregateErrors,
  complexity,
  queryDepth,
  queryStats,
  guardQuery,
  limitBand,
  validateLimits,
  DEFAULT_LIMITS,
  batchCount,
  batchedQueryCount,
  createBatchLoader,
  createWeightedRateLimiter,
  createRuntimeGuard,
  compareStrategies,
} from '../src/graphql.mjs';

test('解析字段', () => {
  assert.deepEqual(parseQuery('id name').map((s) => s.name), ['id', 'name']);
});
test('解析别名', () => {
  const s = parseQuery('a: b')[0];
  assert.equal(s.alias, 'a');
  assert.equal(s.name, 'b');
});
test('忽略 query 关键字', () => {
  assert.deepEqual(parseQuery('query id'), [{ name: 'id', alias: null, first: null, children: [] }]);
});
test('解析嵌套选择与 first 参数', () => {
  const [root] = parseQuery('users(first: 10) { id orders(first: 10) { id } }');
  assert.equal(root.name, 'users');
  assert.equal(root.first, 10);
  assert.deepEqual(root.children.map((c) => c.name), ['id', 'orders']);
  const orders = root.children.find((c) => c.name === 'orders');
  assert.equal(orders.first, 10);
  assert.deepEqual(orders.children.map((c) => c.name), ['id']);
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
test('复杂度随深度增（旧签名 parentCount 兼容）', () => {
  const s = parseQuery('a');
  assert.ok(complexity(s, 3) > complexity(s, 1));
});

test('嵌套列表是乘法：七层嵌套最内层解析 5000 次', () => {
  // 外层 10 × 内层 10，中间层缺省 1 条，最内层 first:50
  const text = 'a(first: 10){ b(first: 10){ c { d { e { f { g(first: 50){ id } } } } } } }';
  const sel = parseQuery(text);
  const stats = queryStats(sel);
  // 七个列表/对象层 + 最内层标量字段
  assert.equal(stats.depth, 8);
  // 手算各层：a=1、b=10、c~g 五层各 100（g 的 50 只作用于子级）、id 标量层 5000
  const innermost = 10 * 10 * 50;
  assert.equal(innermost, 5000);
  const expected = 1 + 10 + 100 * 5 + innermost;
  assert.equal(stats.complexity, expected);
  // 光看字段数只有 8 个，会严重低估
  const countNodes = (nodes) => nodes.reduce((n, x) => n + 1 + countNodes(x.children), 0);
  assert.equal(countNodes(sel), 8);
});

test('同一条查询重放两次，复杂度评分完全一致', () => {
  const text = 'users(first: 10){ id orders(first: 10){ id items(first: 50){ id } } }';
  const a = queryStats(parseQuery(text));
  const b = queryStats(parseQuery(text));
  assert.deepEqual(a, b);
  assert.deepEqual(guardQuery(parseQuery(text)), guardQuery(parseQuery(text)));
});

test('深度超限直接拒绝，原因是深度', () => {
  const sel = parseQuery('a { b { c { d { e { f { g } } } } } }');
  assert.equal(queryDepth(sel), 7);
  const r = guardQuery(sel, { ...DEFAULT_LIMITS, maxDepth: 5 });
  assert.equal(r.allowed, false);
  assert.deepEqual(r.reasons.map((x) => x.code), ['DEPTH_EXCEEDED']);
  assert.match(r.hint, /拆成多次查询/);
});

test('复杂度超限直接拒绝并提示拆分', () => {
  const sel = parseQuery('a(first: 100){ b(first: 100){ c } }');
  const r = guardQuery(sel, { ...DEFAULT_LIMITS, maxComplexity: 500 });
  assert.equal(r.allowed, false);
  assert.equal(r.reasons[0].code, 'COMPLEXITY_EXCEEDED');
  assert.match(r.hint, /拆成多次查询/);
});

test('正常查询放行', () => {
  const r = guardQuery(parseQuery('users(first: 10){ id name }'), DEFAULT_LIMITS);
  assert.equal(r.allowed, true);
  assert.deepEqual(r.reasons, []);
});

test('阈值容差带为正负两成', () => {
  assert.deepEqual(limitBand(100), { min: 80, max: 120 });
  const ok = validateLimits(DEFAULT_LIMITS);
  assert.ok(ok.every((c) => c.withinTolerance));
  const loose = validateLimits({ maxComplexity: 20000, maxDepth: 10, batchSize: 200 });
  assert.ok(loose.every((c) => !c.withinTolerance));
});

test('批量加载：批数与条数取整，层数乘批数即总查询次数', () => {
  assert.equal(batchCount(250, 100), 3);
  assert.equal(batchCount(200, 100), 2);
  assert.equal(batchCount(0, 100), 0);
  const sel = parseQuery('users { id orders { id items { id } } }');
  // 两个列表层各 250 个去重 id、批大小 100 → 3 + 3 = 6 次查询，与总条数无关
  const n = batchedQueryCount(
    sel,
    { 'root.users': 250, 'root.users.orders': 250 },
    100
  );
  assert.equal(n, 6);
});

test('批量加载器：同一 tick 的多个 id 合并成一次批处理', async () => {
  const calls = [];
  const loader = createBatchLoader(
    async (key, ids) => {
      calls.push(ids);
      return Object.fromEntries(ids.map((id) => [id, { id, key }]));
    },
    { batchSize: 100 }
  );
  const rows = await Promise.all(
    Array.from({ length: 250 }, (_, i) => loader.load('orders', i + 1))
  );
  assert.equal(rows.length, 250);
  assert.equal(rows[0].id, 1);
  assert.equal(calls.length, 3); // 250 个 id 合并为 3 个 IN 查询，而不是 250 次
  assert.deepEqual(calls.flat().length, 250);
});

test('复杂度加权限流：重查询耗尽预算，按请求数限流则权重相同', () => {
  let t = 0;
  const limiter = createWeightedRateLimiter({ capacity: 100, refillPerMs: 0.1, now: () => t });
  assert.equal(limiter(90).allowed, true);
  const heavy = limiter(20); // 重查询：权重 20，剩余 10 不够
  assert.equal(heavy.allowed, false);
  assert.equal(heavy.weight, 20);
  assert.equal(limiter(10).allowed, true); // 轻查询仍可通过
  t = 1000; // 时间推进后令牌回补
  assert.equal(limiter(100).allowed, true);
});

test('动态熔断：实际解析次数超预算立即跳闸', () => {
  const g = createRuntimeGuard({ budget: 5 });
  assert.equal(g.observe(3).state, 'running');
  assert.equal(g.observe(3).state, 'tripped');
  assert.equal(g.state, 'tripped');
  assert.equal(g.observe(1).state, 'tripped'); // 跳闸后短路
  g.reset();
  assert.equal(g.state, 'running');
});

test('静态分析与动态熔断按误拒率、拦截延迟排序', () => {
  const ranked = compareStrategies([
    { name: 'static', falseRejectRate: 0.05, interceptionMs: 0 },
    { name: 'dynamic', falseRejectRate: 0.01, interceptionMs: 20 },
    { name: 'hybrid', falseRejectRate: 0.01, interceptionMs: 5 },
  ]);
  assert.deepEqual(ranked.map((s) => s.name), ['hybrid', 'dynamic', 'static']);
});
