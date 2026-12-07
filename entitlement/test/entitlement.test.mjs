
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { grant, consume, prune, inherit } from '../src/entitlement.mjs';

test('授予新权益', () => {
  assert.equal(grant([], { id: 'a', total: 1 }).ok, true);
});
test('重复授予被拒', () => {
  assert.equal(grant([{ id: 'a' }], { id: 'a' }).reason, 'exists');
});
test('初始已用为零', () => {
  assert.equal(grant([], { id: 'a' }).list[0].used, 0);
});
test('消耗成功', () => {
  assert.equal(consume([{ id: 'a', total: 5, used: 0 }], 3, 0).ok, true);
});
test('消耗记录已用量', () => {
  assert.equal(consume([{ id: 'a', total: 5, used: 0 }], 3, 0).list[0].used, 3);
});
test('不够时剩余额', () => {
  assert.equal(consume([{ id: 'a', total: 2, used: 0 }], 5, 0).left, 3);
});
test('优先扣快到期的', () => {
  const r = consume([{ id: 'long', total: 10, used: 0, expiresAt: 999 }, { id: 'soon', total: 5, used: 0, expiresAt: 10 }], 3, 0);
  assert.equal(r.list.find((x) => x.id === 'soon').used, 3);
});
test('过期的不能用', () => {
  assert.equal(consume([{ id: 'a', total: 5, used: 0, expiresAt: 1 }], 1, 100).ok, false);
});
test('过期的进过期集合', () => {
  assert.equal(prune([{ id: 'a', expiresAt: 1 }], 100).expired.length, 1);
});
test('未过期的进可用集合', () => {
  assert.equal(prune([{ id: 'a', expiresAt: 999 }], 100).active.length, 1);
});
test('继承不超过父账户余量', () => {
  assert.equal(inherit({ id: 'p', total: 10, used: 8 }, { want: 5 }).available, 2);
});
test('继承受子账户需求限制', () => {
  assert.equal(inherit({ id: 'p', total: 10, used: 0 }, { want: 3 }).available, 3);
});
