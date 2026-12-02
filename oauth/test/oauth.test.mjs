
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFlow, checkScope, parseTokenResponse } from '../src/oauth.mjs';

test('state 可用', () => {
  const f = createFlow();
  assert.equal(f.consumeState(f.issueState('/home')).redirect, '/home');
});
test('state 只能用一次', () => {
  const f = createFlow();
  const s = f.issueState('/home');
  f.consumeState(s);
  assert.equal(f.consumeState(s).reason, 'unknown_state');
});
test('过期 state 失效', () => {
  let t = 0;
  const f = createFlow({ now: () => t, ttlMs: 100 });
  const s = f.issueState('/x');
  t = 200;
  assert.equal(f.consumeState(s).reason, 'expired');
});
test('未知 state 被拒', () => {
  assert.equal(createFlow().consumeState('nope').reason, 'unknown_state');
});

test('PKCE 校验通过', () => {
  const f = createFlow();
  const v = 'verifier-abc';
  assert.equal(f.verifyPkce(v, f.challenge(v)), true);
});
test('PKCE 不匹配失败', () => {
  const f = createFlow();
  assert.equal(f.verifyPkce('a', f.challenge('b')), false);
});

test('范围全支持', () => {
  assert.equal(checkScope('read write', ['read', 'write']).ok, true);
});
test('有越权范围被拒', () => {
  const r = checkScope('read admin', ['read']);
  assert.equal(r.ok, false);
  assert.deepEqual(r.denied, ['admin']);
});
test('部分授予', () => {
  assert.deepEqual(checkScope('read admin', ['read']).granted, ['read']);
});
test('空范围合法', () => {
  assert.equal(checkScope('', ['read']).ok, true);
});

test('合法响应', () => {
  assert.equal(parseTokenResponse({ access_token: 'a', token_type: 'Bearer' }).ok, true);
});
test('缺 access_token 报错', () => {
  assert.ok(parseTokenResponse({}).issues.includes('no_access_token'));
});
test('token_type 不对报错', () => {
  assert.ok(parseTokenResponse({ access_token: 'a', token_type: 'bearer' }).issues.includes('bad_token_type'));
});
test('缺 expires_in 用默认', () => {
  assert.equal(parseTokenResponse({ access_token: 'a', token_type: 'Bearer' }).expiresIn, 3600);
});
