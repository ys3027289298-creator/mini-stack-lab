
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveEnv, createProxy, contentHash, assetName,
  selectEnvironment, pickTrustedOrigin, rewriteRequestHeaders,
  rewriteSetCookie, rewriteSetCookieAll, estimateRewriteCost, compareSwitchMethods,
} from '../src/buildproxy.mjs';

test('布尔与数字被转换', () => {
  assert.deepEqual(resolveEnv({ a: 'true', b: '42', c: 'x' }), { a: true, b: 42, c: 'x' });
});
test('空串被忽略', () => {
  assert.deepEqual(resolveEnv({ a: '' }), {});
});
test('默认值被保留', () => {
  assert.equal(resolveEnv({}, { defaults: { port: 3000 } }).port, 3000);
});
test('显式值覆盖默认', () => {
  assert.equal(resolveEnv({ port: '8080' }, { defaults: { port: 3000 } }).port, 8080);
});
test('字符串 false 转布尔', () => {
  assert.equal(resolveEnv({ debug: 'false' }).debug, false);
});

const proxy = createProxy([
  { prefix: '/api', target: 'http://backend' },
  { prefix: '/api/v2', target: 'http://v2' },
]);
test('最长前缀优先', () => {
  assert.equal(proxy.match('/api/v2/users').target, 'http://v2/users');
});
test('短前缀兜底', () => {
  assert.equal(proxy.match('/api/users').target, 'http://backend/users');
});
test('未匹配返回 null', () => {
  assert.equal(proxy.match('/static/a.js'), null);
});
test('前缀本身命中', () => {
  assert.equal(proxy.match('/api').target, 'http://backend');
});
test('规则列表按长度排序', () => {
  assert.deepEqual(proxy.list(), ['/api/v2', '/api']);
});

test('相同内容指纹相同', () => {
  assert.equal(contentHash('abc'), contentHash('abc'));
});
test('不同内容指纹不同', () => {
  assert.notEqual(contentHash('abc'), contentHash('abd'));
});
test('产物名插入指纹', () => {
  assert.match(assetName('app.js', 'x'), /^app\.[0-9a-f]{12}\.js$/);
});
test('无扩展名也能处理', () => {
  assert.match(assetName('LICENSE', 'x'), /^LICENSE\.[0-9a-f]{12}$/);
});

// ---- 多环境切换 ----
const config = {
  defaultEnv: 'test',
  environments: {
    test: { target: 'https://api.test.example.com', trustedOrigins: ['https://test.example.com'] },
    staging: { target: 'https://api.staging.example.com', trustedOrigins: ['https://staging.example.com'] },
  },
};

test('默认选配置里的 defaultEnv', () => {
  assert.equal(selectEnvironment(config).name, 'test');
});
test('环境变量覆盖默认', () => {
  assert.equal(selectEnvironment(config, { envVar: 'staging' }).name, 'staging');
});
test('启动参数优先级最高', () => {
  assert.equal(selectEnvironment(config, { arg: 'test', envVar: 'staging' }).name, 'test');
});
test('未知环境报错并列出可选项', () => {
  assert.throws(() => selectEnvironment(config, { arg: 'prod' }), /未知环境 "prod".*staging, test/);
});
test('同一份配置选两次给同样的转发目标', () => {
  assert.deepEqual(selectEnvironment(config, { envVar: 'staging' }), selectEnvironment(config, { envVar: 'staging' }));
});

// ---- 请求头改写 ----
const env = {
  target: 'https://api.test.example.com',
  trustedOrigins: ['https://test.example.com', 'https://other.example.com'],
  rewriteHeaders: { 'x-risk-token': 'dev-local' },
};

test('信任源优先取与目标同域的', () => {
  assert.equal(pickTrustedOrigin(env), 'https://test.example.com');
});
test('目标不在白名单时取列表首项', () => {
  assert.equal(pickTrustedOrigin({ target: 'https://api.unknown.com', trustedOrigins: ['https://a.com'] }), 'https://a.com');
});
test('Origin 和 Referer 被改写为信任源', () => {
  const { headers, rewritten } = rewriteRequestHeaders(
    { origin: 'http://localhost:5173', referer: 'http://localhost:5173/page' }, env);
  assert.equal(headers.origin, 'https://test.example.com');
  assert.equal(headers.referer, 'https://test.example.com/');
  assert.deepEqual(rewritten, ['origin', 'referer', 'x-risk-token']);
});
test('防盗链接口保留原 Referer', () => {
  const { headers } = rewriteRequestHeaders(
    { origin: 'http://localhost:5173', referer: 'http://localhost:5173/page' }, env, { preserveReferer: true });
  assert.equal(headers.referer, 'http://localhost:5173/page');
});
test('超预算时只改必要的几条', () => {
  const { rewritten, trimmed } = rewriteRequestHeaders(
    { origin: 'http://localhost:5173', referer: 'http://localhost:5173/page' },
    env, { budgetMs: 0.1, perRewriteMs: 0.05 }); // 3 条 × 0.05 = 0.15 > 0.1
  assert.deepEqual(rewritten, ['origin', 'referer']);
  assert.deepEqual(trimmed, ['x-risk-token']);
});
test('预算够就全改', () => {
  const { trimmed } = rewriteRequestHeaders(
    { origin: 'http://localhost:5173', referer: 'http://localhost:5173/page' },
    env, { budgetMs: 1, perRewriteMs: 0.05 });
  assert.deepEqual(trimmed, []);
});

// ---- Set-Cookie 重写 ----
test('domain 和 path 被重写，其余属性保留', () => {
  const out = rewriteSetCookie('sid=abc; Domain=.example.com; Path=/api; HttpOnly; SameSite=Lax');
  assert.equal(out, 'sid=abc; Domain=localhost; Path=/; HttpOnly; SameSite=Lax');
});
test('缺 domain/path 时补上', () => {
  const out = rewriteSetCookie('sid=abc; HttpOnly');
  assert.equal(out, 'sid=abc; HttpOnly; Domain=localhost; Path=/');
});
test('批量重写多条 cookie', () => {
  const out = rewriteSetCookieAll(['a=1; Domain=.x.com; Path=/v1', 'b=2']);
  assert.equal(out[0], 'a=1; Domain=localhost; Path=/');
  assert.equal(out[1], 'b=2; Domain=localhost; Path=/');
});

// ---- 改写耗时模型 ----
test('耗时 = 条数 × 单条耗时', () => {
  assert.equal(estimateRewriteCost(3, 2, 0.05), 0.25);
});

// ---- 切换方式对照 ----
test('按切换耗时与误配风险排序，配置文件热加载胜出', () => {
  const ranked = compareSwitchMethods();
  assert.deepEqual(ranked.map((m) => m.method), ['config-file', 'cli-arg', 'env-var']);
  assert.equal(ranked[0].restart, false);
});
test('排序结果是确定性的', () => {
  assert.deepEqual(compareSwitchMethods(), compareSwitchMethods());
});
