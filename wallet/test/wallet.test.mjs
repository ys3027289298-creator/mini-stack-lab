
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWallet, reconcile } from '../src/wallet.mjs';

// —— 统一释放：入参只有订单号与成败 ——

test('结算后冻结清零、总额减少', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  w.hold('o1', 30);
  w.release('o1', true);
  assert.deepEqual(w.balance, { available: 70, frozen: 0, total: 70 });
});
test('解冻后可用恢复', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  w.hold('o1', 30);
  w.release('o1', false);
  assert.deepEqual(w.balance, { available: 100, frozen: 0, total: 100 });
});
test('同一订单重放两次余额相同', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  w.hold('o1', 30);
  const first = w.release('o1', false);
  const second = w.release('o1', false);
  assert.equal(first.ok, true);
  assert.equal(second.replay, true);
  assert.deepEqual(w.balance, { available: 100, frozen: 0, total: 100 });
  // 同一种处理重放两次，可用余额必须一样
  assert.equal(first.available, second.available);
});
test('结算重放两次不重复扣总额', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  w.hold('o1', 30);
  w.release('o1', true);
  w.release('o1', true);
  assert.deepEqual(w.balance, { available: 70, frozen: 0, total: 70 });
});
test('退款路径：退回与解冻不会各写一遍', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  w.hold('o1', 40);
  w.release('o1', false);            // 支付失败 → 解冻，钱回可用
  w.hold('o1r', 40);                 // 退款前重新冻结
  w.release('o1r', false);           // 退款 → 退回后解冻，同样走这一处
  assert.deepEqual(w.balance, { available: 100, frozen: 0, total: 100 });
});
test('成败相反的释放被拒绝，冻结不会变负', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  w.hold('o1', 30);
  w.release('o1', false);
  const r = w.release('o1', true);
  assert.equal(r.reason, 'conflict');
  assert.deepEqual(w.balance, { available: 100, frozen: 0, total: 100 });
});
test('未知订单释放被拒绝', () => {
  assert.equal(createWallet().release('nope', false).reason, 'unknown_order');
});
test('同号不同额冻结冲突', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  w.hold('o1', 10);
  assert.equal(w.hold('o1', 20).reason, 'order_conflict');
});
test('同号同额重复冻结幂等', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  w.hold('o1', 10);
  const r = w.hold('o1', 10);
  assert.equal(r.replay, true);
  assert.equal(w.balance.frozen, 10);
});

// —— 存储层约束 ——

test('两笔冻结互不干扰，逐笔释放', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  w.hold('a', 30);
  w.hold('b', 30);
  w.release('b', true);
  w.release('a', true);
  assert.deepEqual(w.balance, { available: 40, frozen: 0, total: 40 });
});
test('解冻超过冻结额在存储层被回滚', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  w.hold('o1', 10);
  // 底层通用接口仍守住不小于零
  assert.equal(w.unfreeze(20, 'x').reason, 'insufficient_frozen');
  assert.deepEqual(w.balance, { available: 90, frozen: 10, total: 100 });
});
test('冻结不足时整笔不动', () => {
  const w = createWallet();
  w.credit(10, 'r1');
  const before = w.balance;
  const rowsBefore = w.history().length;
  assert.equal(w.freeze(20, 'r2').reason, 'insufficient');
  assert.deepEqual(w.balance, before);
  assert.equal(w.history().length, rowsBefore);
});
test('存储层拦下越界写入时流水也不落', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  w.hold('o1', 30);
  w.settle(30, 'manual'); // 另一条回调先把冻结消费掉
  const before = w.balance;
  const rowsBefore = w.history().length;
  const r = w.release('o1', true);
  assert.equal(r.reason, 'negative_balance');
  assert.deepEqual(w.balance, before);
  assert.equal(w.history().length, rowsBefore);
});
test('恒等式在每一步都成立', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  assert.deepEqual(w.balance, { available: 100, frozen: 0, total: 100 });
  w.hold('o1', 30);
  assert.deepEqual(w.balance, { available: 70, frozen: 30, total: 100 });
  w.release('o1', false);
  assert.deepEqual(w.balance, { available: 100, frozen: 0, total: 100 });
});

// —— 带符号流水与对账 ——

test('结算写冻结与总额两条负向流水', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  w.hold('o1', 30);
  w.release('o1', true);
  const settleRows = w.history().filter((l) => l.kind === 'settle');
  assert.equal(settleRows.length, 2);
  assert.ok(settleRows.every((l) => l.amount === -30));
});
test('对账用代数和：负向流水要参与相减', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  w.hold('o1', 30);
  w.release('o1', true);
  const r = w.reconcile();
  assert.equal(r.ok, true);
  assert.equal(r.total.flows, 70);
  assert.equal(r.frozen.flows, 0);
});
test('按绝对值求和的对账会把负数当正数', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  w.hold('o1', 30);
  w.release('o1', true);
  const abs = w.history().filter((l) => l.bucket === 'total').reduce((a, l) => a + Math.abs(l.amount), 0);
  assert.notEqual(abs, w.balance.total);
});
test('含解冻的完整流程对账仍平', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  w.hold('o1', 30);
  w.release('o1', false);
  w.hold('o2', 20);
  w.release('o2', true);
  assert.equal(w.reconcile().ok, true);
});

// —— 展示顺序 ——

test('三个数同时展示', () => {
  const w = createWallet();
  w.credit(100, 'r1');
  w.hold('o1', 30);
  const d = w.display();
  assert.deepEqual(Object.keys(w.balance).sort(), ['available', 'frozen', 'total']);
  assert.deepEqual(d.map((x) => x.key), ['available', 'frozen', 'total']);
});
test('可用排在第一位', () => {
  assert.equal(createWallet().display()[0].key, 'available');
});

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
