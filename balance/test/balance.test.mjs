
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { available, freeze, settle, consistent } from '../src/balance.mjs';

test('可用等于总额减冻结', () => {
  assert.equal(available({ total: 100, frozen: 30 }).value, 70);
});
test('冻结不为负', () => {
  assert.equal(available({ total: 10, frozen: 99 }).value, 0);
});
test('可冻结', () => {
  assert.equal(freeze({ total: 100 }, 30).ok, true);
});
test('冻结后可用减少', () => {
  assert.equal(available(freeze({ total: 100 }, 30).account).value, 70);
});
test('超过可用拒绝', () => {
  assert.equal(freeze({ total: 10 }, 30).reason, 'not_enough');
});
test('非正数拒绝', () => {
  assert.equal(freeze({ total: 100 }, 0).reason, 'bad_amount');
});
test('支付成功扣总额', () => {
  assert.equal(settle({ total: 100, frozen: 30 }, 30, true).account.total, 70);
});
test('支付失败只解冻', () => {
  assert.equal(settle({ total: 100, frozen: 30 }, 30, false).account.total, 100);
});
test('流水一致', () => {
  assert.equal(consistent({ total: 100 }, 100).ok, true);
});
test('流水不一致给差额', () => {
  assert.equal(consistent({ total: 100 }, 90).diff, 10);
});
