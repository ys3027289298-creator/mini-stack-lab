
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveEnv, createProxy, contentHash, assetName } from '../src/buildproxy.mjs';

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
