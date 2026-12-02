
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSafeTarget, detectLoop, follow, statusFor } from '../src/redirect.mjs';

test('站内相对路径安全', () => {
  assert.equal(isSafeTarget('/home', []), true);
});
test('协议相对地址被拒', () => {
  assert.equal(isSafeTarget('//evil.com/x', ['a.com']), false);
});
test('白名单域名安全', () => {
  assert.equal(isSafeTarget('https://a.com/x', ['a.com']), true);
});
test('子域安全', () => {
  assert.equal(isSafeTarget('https://x.a.com', ['a.com']), true);
});
test('非白名单被拒', () => {
  assert.equal(isSafeTarget('https://evil.com', ['a.com']), false);
});
test('空目标被拒', () => {
  assert.equal(isSafeTarget('', ['a.com']), false);
});

test('无环', () => {
  assert.equal(detectLoop(['a', 'b', 'c']).loop, false);
});
test('有环被告出', () => {
  assert.equal(detectLoop(['a', 'b', 'a']).loop, true);
});

test('正常链通过', () => {
  assert.equal(follow(['a', 'b']).final, 'b');
});
test('环被拒', () => {
  assert.equal(follow(['a', 'b', 'a']).reason, 'loop');
});
test('跳数过多被拒', () => {
  assert.equal(follow(['a', 'b', 'c', 'd', 'e', 'f'], { maxHops: 3 }).reason, 'too_many_hops');
});

test('永久跳转 301', () => {
  assert.equal(statusFor({ permanent: true }), 301);
});
test('临时跳转 302', () => {
  assert.equal(statusFor({ permanent: false }), 302);
});
test('保留方法的临时跳转 307', () => {
  assert.equal(statusFor({ permanent: false, preserveMethod: true }), 307);
});
