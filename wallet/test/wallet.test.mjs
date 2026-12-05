
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWallet, reconcile } from '../src/wallet.mjs';

test('初始为零', () => {
  assert.equal(createWallet().balance.total, 0);
});
test('入账增加可用', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  assert.equal(w.balance.available, 100);
});
test('非法金额拒绝', () => {
  assert.equal(createWallet().credit(-1, 'r').reason, 'bad_amount');
});
test('冻结从可用扣除', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  w.freeze(30, 'r2');
  assert.equal(w.balance.available, 70);
});
test('冻结不改变总额', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  w.freeze(30, 'r2');
  assert.equal(w.balance.total, 100);
});
test('余额不足不能冻结', () => {
  const w = createWallet();
  w.credit(10, 'r1');
  assert.equal(w.freeze(20, 'r2').reason, 'insufficient');
});
test('解冻回到可用', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  w.freeze(30, 'r2');
  w.unfreeze(30, 'r3');
  assert.equal(w.balance.available, 100);
});
test('解冻超过冻结额拒绝', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  assert.equal(w.unfreeze(10, 'r2').reason, 'insufficient_frozen');
});
test('结算扣掉冻结额', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  w.freeze(30, 'r2');
  w.settle(30, 'r3');
  assert.equal(w.balance.frozen, 0);
  assert.equal(w.balance.available, 70);
});
test('结算超过冻结额拒绝', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  assert.equal(w.settle(10, 'r2').reason, 'insufficient_frozen');
});
test('同一单号只处理一次', () => {
  const w = createWallet();
  let n = 0;
  w.applyOnce('x', () => { n++; w.credit(10, 'x'); });
  const r = w.applyOnce('x', () => { n++; });
  assert.equal(n, 1);
  assert.equal(r.replay, true);
});
test('流水记录完整', () => {
  const w = createWallet();
  w.credit(10, 'r1');
  assert.equal(w.history().length, 1);
});
test('对账一致', () => {
  assert.equal(reconcile(100, 100).ok, true);
});
test('对账不一致给出差额', () => {
  assert.equal(reconcile(100, 90).diff, -10);
});
