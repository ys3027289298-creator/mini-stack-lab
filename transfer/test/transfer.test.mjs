
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createAccount,
  createTransferBook,
  requestKey,
  scanIntervalFor,
  reconcileTransfers,
  TERMINAL,
} from '../src/transfer.mjs';

// 把账户包一层，模拟「已落库但应答超时」和「写入/回滚失败」
function wrap(base, { onApply } = {}) {
  return {
    id: base.id,
    get balance() { return base.balance; },
    has: (...a) => base.has(...a),
    lookup: (...a) => base.lookup(...a),
    ledger: () => base.ledger(),
    apply(args) {
      const hook = onApply?.(args);
      if (hook === 'timeout_after_commit') {
        base.apply(args);
        return { ok: false, reason: 'timeout' };
      }
      if (hook) return { ok: false, reason: hook };
      return base.apply(args);
    },
  };
}

function setup({ payerBalance = 1000, payerHook, payeeHook, bookOpts = {} } = {}) {
  const book = createTransferBook({ acceptableDelayMs: 120000, ...bookOpts });
  const payer = wrap(createAccount({ id: 'payer', balance: payerBalance }), { onApply: payerHook });
  const payee = wrap(createAccount({ id: 'payee' }), { onApply: payeeHook });
  return { book, payer, payee };
}

// 让一笔停在中间状态：收款方写入失败，付款方的回滚也失败
function stuckSetup(bookOpts) {
  let creditFails = true;
  let undoFails = true;
  const s = setup({
    bookOpts,
    payeeHook: () => (creditFails ? 'db_timeout' : null),
    payerHook: (args) => (undoFails && args.undo ? 'db_timeout' : null),
  });
  s.heal = () => { creditFails = false; undoFails = false; };
  return s;
}

test('正常转账两边同成', () => {
  const { book, payer, payee } = setup();
  const r = book.transfer({ userId: 'u1', opId: 'op1', amount: 100, from: payer, to: payee });
  assert.equal(r.ok, true);
  assert.equal(r.state, 'done');
  assert.equal(payer.balance, 900);
  assert.equal(payee.balance, 100);
});

test('付款方余额不足时两边都没动', () => {
  const { book, payer, payee } = setup({ payerBalance: 10 });
  const r = book.transfer({ userId: 'u1', opId: 'op1', amount: 100, from: payer, to: payee });
  assert.equal(r.ok, false);
  assert.equal(r.state, 'reverted');
  assert.equal(payer.balance, 10);
  assert.equal(payee.balance, 0);
});

test('收款方写入失败，付款方回滚，不留单边账', () => {
  const { book, payer, payee } = setup({ payeeHook: () => 'db_timeout' });
  const r = book.transfer({ userId: 'u1', opId: 'op1', amount: 100, from: payer, to: payee });
  assert.equal(r.state, 'reverted');
  assert.equal(payer.balance, 1000);
  assert.equal(payee.balance, 0);
});

test('收款方落库成功但应答超时，按实际记账判为已到账', () => {
  const { book, payer, payee } = setup({ payeeHook: () => 'timeout_after_commit' });
  const r = book.transfer({ userId: 'u1', opId: 'op1', amount: 100, from: payer, to: payee });
  // 只看 apply 的返回值会误判失败，实际两边都落了账
  assert.equal(r.ok, true);
  assert.equal(r.state, 'done');
  assert.equal(payer.balance, 900);
  assert.equal(payee.balance, 100);
});

test('付款方应答超时但已落账，另一条边失败时按实际记账回滚', () => {
  const { book, payer, payee } = setup({
    payerHook: () => 'timeout_after_commit',
    payeeHook: () => 'db_timeout',
  });
  const r = book.transfer({ userId: 'u1', opId: 'op1', amount: 100, from: payer, to: payee });
  assert.equal(r.state, 'reverted');
  assert.equal(payer.balance, 1000);
  assert.equal(payee.balance, 0);
});

test('回滚失败时留在中间状态，补偿任务恢复后收尾', () => {
  const { book, payer, payee, heal } = stuckSetup();
  const r = book.transfer({ userId: 'u1', opId: 'op1', amount: 100, from: payer, to: payee });
  assert.equal(r.pending, true);
  assert.equal(book.pendingCount, 1);
  assert.equal(payer.balance, 900); // 扣了，回滚还没成

  heal();
  const s = book.sweep({ force: true });
  assert.equal(s.actions[0].state, 'reverted');
  assert.equal(book.pendingCount, 0);
  assert.equal(payer.balance, 1000);
  assert.equal(payee.balance, 0);
});

test('补偿任务可重复执行，不会重复回滚', () => {
  const { book, payer, payee, heal } = stuckSetup();
  book.transfer({ userId: 'u1', opId: 'op1', amount: 100, from: payer, to: payee });
  heal();
  book.sweep({ force: true });
  const before = payer.balance;
  book.sweep({ force: true });
  assert.equal(payer.balance, before);
  assert.equal(book.sweep({ force: true }).actions.length, 0);
});

test('补偿和正常流程同时跑也不重复动钱', () => {
  const { book, payer, payee, heal } = stuckSetup();
  book.transfer({ userId: 'u1', opId: 'op1', amount: 100, from: payer, to: payee });
  // 还没恢复，补偿反复扫也不能二次扣款
  book.sweep({ force: true });
  book.sweep({ force: true });
  assert.equal(payer.balance, 900);
  heal();
  book.sweep({ force: true });
  book.sweep({ force: true });
  assert.equal(payer.balance, 1000);
  assert.equal(payee.balance, 0);
});

test('未到扫描间隔不补偿，到点才补偿', () => {
  let t = 0;
  const { book, payer, payee, heal } = stuckSetup({ now: () => t, acceptableDelayMs: 10000 });
  book.transfer({ userId: 'u1', opId: 'op1', amount: 100, from: payer, to: payee });
  assert.equal(book.pendingCount, 1);

  heal();
  t = 0;
  assert.equal(book.sweep().actions.length, 0); // 间隔 5000，刚创建不该扫
  t = 4000;
  assert.equal(book.sweep().actions.length, 0);
  t = 5000;
  assert.equal(book.sweep().actions.length, 1);
  assert.equal(book.pendingCount, 0);
});

test('扫描间隔由可接受到账延迟定出', () => {
  assert.equal(scanIntervalFor(120000), 60000);
  assert.equal(scanIntervalFor(1000), 500);
  assert.throws(() => scanIntervalFor(0), RangeError);
});

test('同一笔重放两次给同样的到账结果', () => {
  const { book, payer, payee } = setup();
  const a = book.transfer({ userId: 'u1', opId: 'op1', amount: 100, from: payer, to: payee });
  const b = book.transfer({ userId: 'u1', opId: 'op1', amount: 100, from: payer, to: payee });
  assert.equal(b.state, a.state);
  assert.equal(b.replay, true);
  assert.equal(payer.balance, 900);
  assert.equal(payee.balance, 100);
});

test('失败的那笔重放也给同样的结果，不会补扣一次', () => {
  const { book, payer, payee } = setup({ payeeHook: () => 'db_timeout' });
  book.transfer({ userId: 'u1', opId: 'op1', amount: 100, from: payer, to: payee });
  const b = book.transfer({ userId: 'u1', opId: 'op1', amount: 100, from: payer, to: payee });
  assert.equal(b.state, 'reverted');
  assert.equal(b.replay, true);
  assert.equal(payer.balance, 1000);
  assert.equal(payee.balance, 0);
});

test('中间状态还没终态时重放不重复走流程', () => {
  const { book, payer, payee } = stuckSetup();
  const a = book.transfer({ userId: 'u1', opId: 'op1', amount: 100, from: payer, to: payee });
  assert.equal(a.pending, true);
  const b = book.transfer({ userId: 'u1', opId: 'op1', amount: 100, from: payer, to: payee });
  assert.equal(b.reason, 'in_flight');
  assert.equal(payer.balance, 900); // 回滚未成，没有再动
  assert.equal(payee.balance, 0);
});

test('去重键由用户标识加操作唯一号组成', () => {
  assert.equal(requestKey({ userId: 'u1', opId: 'op1' }), 'u1:op1');
  assert.equal(requestKey({ userId: 'u2', opId: 'op1' }), 'u2:op1');
  assert.equal(requestKey({ userId: 'u1' }), null);
  assert.equal(requestKey({ opId: 'op1' }), null);
});

test('唯一号缺失直接拒绝，不能退化成服务端生成', () => {
  const { book, payer, payee } = setup();
  const r = book.transfer({ userId: 'u1', amount: 100, from: payer, to: payee });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'missing_op_id');
  assert.equal(book.size, 0);
});

test('客户端同一个唯一号两次点击只算一笔', () => {
  const { book, payer, payee } = setup();
  book.transfer({ userId: 'u1', opId: 'op1', amount: 100, from: payer, to: payee });
  book.transfer({ userId: 'u1', opId: 'op1', amount: 100, from: payer, to: payee });
  assert.equal(payee.balance, 100);
});

test('不同用户用同一个唯一号仍是两笔', () => {
  const { book, payer, payee } = setup();
  book.transfer({ userId: 'u1', opId: 'op1', amount: 100, from: payer, to: payee });
  const b = book.transfer({ userId: 'u2', opId: 'op1', amount: 50, from: payer, to: payee });
  assert.equal(b.ok, true);
  assert.equal(payee.balance, 150);
});

test('对账逐笔比，总额碰巧相等也能查出单边账', () => {
  const payer = [
    { root: 't1', op: 'debit', amount: 100 }, // 单边：收款方没有
    { root: 't3', op: 'debit', amount: 100 },
  ];
  const payee = [
    { root: 't2', op: 'credit', amount: 100 }, // 单边：付款方没有
    { root: 't3', op: 'credit', amount: 100 },
  ];
  // 两边总额碰巧相等
  assert.equal(payer.reduce((a, e) => a + e.amount, 0), payee.reduce((a, e) => a + e.amount, 0));
  const diffs = reconcileTransfers(payer, payee);
  assert.equal(diffs.length, 2);
  assert.equal(diffs.find((d) => d.key === 't1').type, 'missing_credit');
  assert.equal(diffs.find((d) => d.key === 't2').type, 'missing_debit');
});

test('对账两边逐笔一致时无差异', () => {
  const payer = [{ root: 't1', op: 'debit', amount: 100 }];
  const payee = [{ root: 't1', op: 'credit', amount: 100 }];
  assert.deepEqual(reconcileTransfers(payer, payee), []);
});

test('对账把回滚那条边算进去后两边相等', () => {
  const payer = [
    { root: 't1', op: 'debit', amount: 100 },
    { root: 't1', op: 'credit', amount: 100 }, // 回滚
  ];
  const payee = [];
  assert.deepEqual(reconcileTransfers(payer, payee), []);
});

test('对账金额差按最小单位报出', () => {
  const diffs = reconcileTransfers(
    [{ root: 't1', op: 'debit', amount: 100.5 }],
    [{ root: 't1', op: 'credit', amount: 100 }],
  );
  assert.equal(diffs[0].type, 'amount');
  assert.equal(diffs[0].payerCents - diffs[0].payeeCents, 50);
});

test('终态集合只含完成与回滚', () => {
  assert.deepEqual([...TERMINAL].sort(), ['done', 'reverted']);
  assert.equal(TERMINAL.has('pending'), false);
});
