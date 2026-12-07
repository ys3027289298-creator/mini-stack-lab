
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { entry, balance, trial, append, check, post, importBatch, reverse, withinLookback, lockRate, convert, addAccount, report, replay } from '../src/ledger.mjs';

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

// ---- 审计整改 ----

const sup = { role: 'supervisor', currentPeriod: '2026-12' };

test('数据层校验：差额超过 0.01 就拒', () => {
  assert.equal(check([{ side: 'debit', amount: 100 }, { side: 'credit', amount: 99.99 }]), true);
  assert.equal(check([{ side: 'debit', amount: 100 }, { side: 'credit', amount: 99.98 }]), false);
});
test('非主管不能记账', () => {
  const e = { lines: [{ side: 'debit', amount: 1 }, { side: 'credit', amount: 1 }] };
  assert.equal(post([], e, { ...sup, role: 'clerk' }).reason, 'forbidden');
});
test('批量导入走同一通路，不平整批拒', () => {
  const good = { lines: [{ side: 'debit', amount: 1 }, { side: 'credit', amount: 1 }] };
  const bad = { lines: [{ side: 'debit', amount: 1 }] };
  const r = importBatch([], [good, bad], sup);
  assert.equal(r.ok, false);
  assert.equal(r.book.length, 0); // 不留半截
  assert.equal(importBatch([], [good, good], sup).book.length, 2);
});
test('红字冲销：相反方向加正数', () => {
  const e = { seq: 1, lines: [{ side: 'debit', amount: 1000 }] };
  const r = reverse(e);
  assert.equal(r.lines[0].side, 'credit');
  assert.equal(r.lines[0].amount, 1000);
  assert.equal(r.reversalOf, 1);
});
test('冲销后余额归零', () => {
  const e = { lines: [{ account: '100101', side: 'debit', amount: 1000 }, { account: '600101', side: 'credit', amount: 1000 }] };
  const posted = post([], e, sup).book;
  const withRev = post(posted, reverse(posted[0]), sup).book;
  assert.equal(replay(withRev, '100101', 'asset'), 0);
});
test('期间可回溯 12 个月，超出被拒', () => {
  const e = { period: '2026-01', lines: [{ side: 'debit', amount: 1 }, { side: 'credit', amount: 1 }] };
  assert.equal(post([], e, sup).ok, true);
  assert.equal(post([], { ...e, period: '2025-11' }, sup).reason, 'period-out-of-range');
  assert.equal(post([], { ...e, period: '2027-01' }, sup).reason, 'period-out-of-range');
  assert.equal(withinLookback('2025-12', '2026-12'), true);
});
test('汇率锁定 6 位精度，不随更新变化', () => {
  assert.equal(lockRate(7.123456789), 7.123457);
  const e = { lines: [{ side: 'debit', amount: 100, currency: 'USD' }, { side: 'credit', amount: 100, currency: 'USD' }] };
  const book = post([], e, { ...sup, rates: { USD: 7.1 } }).book;
  assert.equal(book[0].lines[0].rate, 7.1);
  // 汇率表更新后重算，结果不变
  assert.equal(convert(book[0].lines[0]), 710);
});
test('同一笔业务重算给同样的结果', () => {
  const line = { side: 'debit', amount: 100, rate: 7.123457 };
  assert.equal(convert(line), convert(line));
});
test('新增科目必须同时登记映射', () => {
  const coa = { accounts: {}, mapping: {} };
  assert.equal(addAccount(coa, '10010', '现金', '货币资金').reason, 'bad-code');
  assert.equal(addAccount(coa, '100101', '现金').reason, 'missing-mapping');
  const r = addAccount(coa, '100101', '现金', '货币资金');
  assert.equal(r.coa.mapping['100101'], '货币资金');
});
test('没进映射表的科目在报表里看不到', () => {
  const coa = { accounts: {}, mapping: {} };
  const withMap = addAccount(coa, '100101', '现金', '货币资金').coa;
  const book = [{ lines: [
    { account: '100101', side: 'debit', amount: 100 },
    { account: '999999', side: 'credit', amount: 100 }, // 未登记映射
  ] }];
  const r = report(book, withMap);
  assert.equal(r['货币资金'], 100);
  assert.equal(Object.keys(r).length, 1);
});
test('同一批分录重放两次给同样的余额', () => {
  const entries = [
    { lines: [{ account: '100101', side: 'debit', amount: 100, currency: 'USD' }, { account: '600101', side: 'credit', amount: 100, currency: 'USD' }] },
    { lines: [{ account: '100101', side: 'debit', amount: 50 }, { account: '600101', side: 'credit', amount: 50 }] },
  ];
  const book = importBatch([], entries, { ...sup, rates: { USD: 7.123457 } }).book;
  assert.equal(replay(book, '100101', 'asset'), replay(book, '100101', 'asset'));
  assert.equal(replay(book, '100101', 'asset'), 762.35);
});
