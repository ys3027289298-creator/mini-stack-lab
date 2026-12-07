
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { entry, balance, trial, append } from '../src/ledger.mjs';

test('借贷相等平衡', () => {
  assert.equal(entry([{ side: 'debit', amount: 100 }, { side: 'credit', amount: 100 }]).ok, true);
});
test('借贷不等不平衡', () => {
  assert.equal(entry([{ side: 'debit', amount: 100 }, { side: 'credit', amount: 90 }]).ok, false);
});
test('差额被给出', () => {
  assert.equal(entry([{ side: 'debit', amount: 100 }, { side: 'credit', amount: 90 }]).diff, 1000);
});
test('资产类借方增加', () => {
  assert.equal(balance([{ side: 'debit', amount: 100 }], 'asset'), 100);
});
test('负债类贷方增加', () => {
  assert.equal(balance([{ side: 'credit', amount: 100 }], 'liability'), 100);
});
test('试算平衡', () => {
  assert.equal(trial([{ debit: 100 }, { credit: 100 }]).ok, true);
});
test('试算不平衡', () => {
  assert.equal(trial([{ debit: 100 }, { credit: 90 }]).ok, false);
});
test('平衡的分录可追加', () => {
  assert.equal(append([], { lines: [{ side: 'debit', amount: 1 }, { side: 'credit', amount: 1 }] }).ok, true);
});
test('不平衡的分录被拒', () => {
  assert.equal(append([], { lines: [{ side: 'debit', amount: 1 }] }).reason, 'unbalanced');
});
test('序号递增', () => {
  const r = append([{}], { lines: [{ side: 'debit', amount: 1 }, { side: 'credit', amount: 1 }] });
  assert.equal(r.book[1].seq, 2);
});
