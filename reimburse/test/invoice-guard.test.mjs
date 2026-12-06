
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  duplicate,
  checkInvoiceNo,
  normalizeVoidReason,
  voidClaim,
  unlockInvoice,
  isInvoiceOccupied,
  occupancyKey,
  findDuplicateInvoiceGroups,
  ClaimStore,
  UniqueConstraintViolation,
  submitClaim,
  VOID_REASON,
} from '../src/reimburse.mjs';

const policy = { categoryLimit: { travel: 50000 }, receiptNumberAbove: 200 };

function claim(over = {}) {
  return {
    id: 'c1',
    amount: 6000,
    receipt: 'invoice.pdf',
    date: '2025-12-10',
    invoiceDate: '2025-12-10',
    submittedAt: '2026-01-02T09:00:00Z',
    category: 'travel',
    receiptNo: 'INV-1',
    submitterId: 'u1',
    approverId: 'boss1',
    ...over,
  };
}

test('未作废记录占用发票号，判重为 true', () => {
  assert.equal(duplicate([{ receiptNo: 'N1' }], { receiptNo: 'N1' }), true);
  assert.equal(checkInvoiceNo([{ id: 'r1', receiptNo: 'N1' }], { receiptNo: 'N1' }).reason, 'duplicate_invoice');
});

test('不同发票号不判重', () => {
  assert.equal(duplicate([{ receiptNo: 'N1' }], { receiptNo: 'N2' }), false);
});

test('填错作废（entry_error）释放发票号，允许同票重报', () => {
  const voided = voidClaim(
    { id: 'r1', receiptNo: 'N1', status: 'active' },
    { reason: VOID_REASON.ENTRY_ERROR, by: 'u1' },
  );
  assert.equal(voided.ok, true);
  assert.equal(voided.released, true);
  assert.equal(voided.requiresManualUnlock, false);
  assert.equal(voided.record.status, 'voided');
  assert.equal(isInvoiceOccupied(voided.record), false);
  assert.equal(duplicate([voided.record], { receiptNo: 'N1' }), false);
  const check = checkInvoiceNo([voided.record], { receiptNo: 'N1' });
  assert.equal(check.ok, true);
  assert.equal(check.released, true);
});

test('中文“金额填错”原因归一到 entry_error 并自动释放', () => {
  assert.equal(normalizeVoidReason('金额填错'), VOID_REASON.ENTRY_ERROR);
  const r = voidClaim({ receiptNo: 'N9' }, { reason: '填错' });
  assert.equal(r.released, true);
});

test('疑似重复/其他原因作废锁定发票号，判重仍拦截', () => {
  for (const reason of [VOID_REASON.DUPLICATE_SUSPECT, VOID_REASON.OTHER, '某个未知原因']) {
    const r = voidClaim({ id: 'r2', receiptNo: 'N2' }, { reason, by: 'audit' });
    assert.equal(r.ok, true);
    assert.equal(r.released, false, `原因 ${reason} 不应自动释放`);
    assert.equal(r.requiresManualUnlock, true);
    assert.equal(isInvoiceOccupied(r.record), true);
    assert.equal(duplicate([r.record], { receiptNo: 'N2' }), true);
    const check = checkInvoiceNo([r.record], { receiptNo: 'N2' });
    assert.equal(check.ok, false);
    assert.equal(check.reason, 'invoice_locked_pending_unlock');
  }
});

test('锁定作废经人工解锁后发票号释放', () => {
  const store = new ClaimStore();
  const first = submitClaim(store, claim({ id: 'a', receiptNo: 'LOCK-1' }), policy);
  assert.equal(first.ok, true);
  const voided = store.void(first.record.id, VOID_REASON.DUPLICATE_SUSPECT, { by: 'auditor' });
  assert.equal(voided.requiresManualUnlock, true);
  assert.equal(store.findOccupant('LOCK-1')?.id, first.record.id);
  const unlocked = store.unlock(first.record.id, { by: 'finance-lead', reason: 'review_passed' });
  assert.equal(unlocked.ok, true);
  assert.equal(store.findOccupant('LOCK-1'), null);
  assert.equal(occupancyKey(unlocked.record), null);
  const retry = submitClaim(store, claim({ id: 'b', receiptNo: 'LOCK-1' }), policy);
  assert.equal(retry.ok, true);
  assert.equal(store.rows.length, 2);
});

test('ClaimStore 唯一约束直接拒绝同号第二条', () => {
  const store = new ClaimStore();
  store.insert(claim({ id: 'a', receiptNo: 'UQ-1' }));
  assert.throws(
    () => store.insert(claim({ id: 'b', receiptNo: 'UQ-1' })),
    (e) => e instanceof UniqueConstraintViolation && e.code === 'UNIQUE_CONSTRAINT_VIOLATION' && e.existingId === 'a',
  );
  assert.equal(store.rows.length, 1);
  assert.deepEqual(store.indexEntries(), [['receiptNo:UQ-1', 'a']]);
});

test('无发票号的记录不进唯一索引', () => {
  const store = new ClaimStore();
  store.insert({ id: 'a', amount: 10, receipt: 'r', date: '2026-01-01', category: 'meal' });
  store.insert({ id: 'b', amount: 20, receipt: 'r', date: '2026-01-01', category: 'meal' });
  assert.equal(store.rows.length, 2);
  assert.equal(store.indexEntries().length, 0);
});

test('并行提交：两个批次应用层查重双双落空，唯一约束拦住第二条', async () => {
  const store = new ClaimStore();
  const a = claim({ id: 'batchA-1', receiptNo: 'RACE-1' });
  const b = claim({ id: 'batchB-1', receiptNo: 'RACE-1' });

  // 复刻叙述中的竞态：两个批次各自先查一遍库，此时都查不到对方
  assert.equal(store.findOccupant('RACE-1'), null);
  assert.equal(store.findOccupant('RACE-1'), null);

  // 模拟“查完之后、落库之前”的并行窗口：两个协程都在检查后让出事件循环
  async function racingInsert(row) {
    if (store.findOccupant(row.receiptNo)) return { ok: false, stage: 'app-check' };
    await new Promise((resolve) => setImmediate(resolve));
    try {
      store.insert(row);
      return { ok: true, id: row.id };
    } catch (e) {
      return { ok: false, stage: 'constraint', code: e.code };
    }
  }

  const results = await Promise.all([racingInsert(a), racingInsert(b)]);
  const winners = results.filter((r) => r.ok);
  const losers = results.filter((r) => !r.ok);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assert.equal(losers[0].stage, 'constraint');
  assert.equal(losers[0].code, 'UNIQUE_CONSTRAINT_VIOLATION');
  assert.equal(store.rows.filter((r) => r.receiptNo === 'RACE-1').length, 1);
});

test('submitClaim 同步连点两次（防重复点击失效场景）第二条被拦', () => {
  const store = new ClaimStore();
  const first = submitClaim(store, claim({ id: 'click-1' }), policy);
  const second = submitClaim(store, claim({ id: 'click-2' }), policy);
  assert.equal(first.ok, true);
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'duplicate_invoice');
  assert.equal(store.rows.length, 1);
});

test('submitClaim 端到端：校验通过、盖口径快照、落库', () => {
  const store = new ClaimStore();
  const r = submitClaim(store, claim({ id: 'e2e-1' }), policy, { now: '2026-01-02T09:00:00Z' });
  assert.equal(r.ok, true);
  assert.equal(r.record.status, 'active');
  assert.equal(r.record.quotaYear, 2025); // 2025 年发票在 2026 年提交，按发票日期归 2025
  assert.equal(r.record.quotaBasis, 'invoiceDate');
  assert.equal(r.record.ruleVersion, 'quota-basis-v2');
});

test('submitClaim 校验失败不落库', () => {
  const store = new ClaimStore();
  const r = submitClaim(store, claim({ id: 'bad', amount: 999999, receiptNo: 'X' }), policy);
  assert.equal(r.ok, false);
  assert.equal(r.stage, 'validate');
  assert.ok(r.errors.some((e) => e.reason === 'over_category_limit'));
  assert.equal(store.rows.length, 0);
});

test('submitClaim 自批被拦截（提交人=审批人）', () => {
  const store = new ClaimStore();
  const r = submitClaim(store, claim({ id: 'self-1', submitterId: 'u1', approverId: 'u1' }), policy);
  assert.equal(r.ok, false);
  assert.equal(r.stage, 'approval');
  assert.equal(r.reason, 'self_approval');
  assert.equal(store.rows.length, 0);
});

test('填错作废后同票可经 submitClaim 重新提交', () => {
  const store = new ClaimStore();
  const first = submitClaim(store, claim({ id: 'fix-1', receiptNo: 'FIX-1', amount: 6000 }), policy);
  assert.equal(first.ok, true);
  const v = store.void(first.record.id, VOID_REASON.ENTRY_ERROR, { by: 'u1' });
  assert.equal(v.released, true);
  const corrected = submitClaim(
    store,
    claim({ id: 'fix-2', receiptNo: 'FIX-1', amount: 5800, date: '2025-12-10', invoiceDate: '2025-12-10' }),
    policy,
  );
  assert.equal(corrected.ok, true);
  assert.equal(corrected.record.amount, 5800);
});

test('锁定作废期间同票提交被拒并提示人工解锁', () => {
  const store = new ClaimStore();
  const first = submitClaim(store, claim({ id: 'lock-1', receiptNo: 'LOCK-2' }), policy);
  store.void(first.record.id, VOID_REASON.DUPLICATE_SUSPECT, { by: 'audit' });
  const retry = submitClaim(store, claim({ id: 'lock-2', receiptNo: 'LOCK-2' }), policy);
  assert.equal(retry.ok, false);
  assert.equal(retry.reason, 'invoice_locked_pending_unlock');
  // 解锁后才能报
  store.unlock(first.record.id, { by: 'finance-lead' });
  const after = submitClaim(store, claim({ id: 'lock-3', receiptNo: 'LOCK-2' }), policy);
  assert.equal(after.ok, true);
});

test('年底审计复盘：三张差旅票两个批次重复报 18000，第二批全部被拦', () => {
  const store = new ClaimStore();
  const invoices = [
    ['TRAVEL-2025-001', 6000],
    ['TRAVEL-2025-002', 6000],
    ['TRAVEL-2025-003', 6000],
  ];
  const batchA = invoices.map(([no, amount], i) =>
    submitClaim(
      store,
      claim({ id: `batchA-${i + 1}`, receiptNo: no, amount }),
      policy,
      { now: '2026-01-02T09:00:00Z' },
    ),
  );
  assert.ok(batchA.every((r) => r.ok), '第一批三张正常入账');

  // 同一张发票出现在第二个批次（审计发现的重复报送）
  const batchB = invoices.map(([no, amount], i) =>
    submitClaim(
      store,
      claim({ id: `batchB-${i + 1}`, receiptNo: no, amount, submittedAt: '2026-01-03T09:00:00Z' }),
      policy,
      { now: '2026-01-03T09:00:00Z' },
    ),
  );
  assert.ok(batchB.every((r) => !r.ok && r.reason === 'duplicate_invoice'), '第二批三张全部被唯一性规则拦截');
  assert.equal(store.rows.length, 3);
  const blockedAmount = batchB.reduce((sum, _r, i) => sum + invoices[i][1], 0);
  assert.equal(blockedAmount, 18000);
});

test('审计核对：从修复前存量单据中分组出三笔重复发票，多报金额合计 18000', () => {
  // 修复前两个批次都已落库，每张票对应两条 active 记录（审计发现的既成事实）
  const legacy = [];
  const invoices = [
    ['TRAVEL-2025-001', 6000],
    ['TRAVEL-2025-002', 6000],
    ['TRAVEL-2025-003', 6000],
  ];
  for (const [no, amount] of invoices) {
    legacy.push({ id: `batchA-${no}`, receiptNo: no, amount, status: 'active' });
    legacy.push({ id: `batchB-${no}`, receiptNo: no, amount, status: 'active' });
  }
  const groups = findDuplicateInvoiceGroups(legacy);
  assert.equal(groups.length, 3);
  assert.deepEqual(groups.map((g) => g.receiptNo), invoices.map(([no]) => no));
  assert.ok(groups.every((g) => g.count === 2));
  // 每组多出来的一条就是被重复报销的部分：3 × 6000 = 18000
  const duplicatedAmount = groups.reduce(
    (sum, g) => sum + g.records.slice(1).reduce((s, r) => s + r.amount, 0),
    0,
  );
  assert.equal(duplicatedAmount, 18000);
});

test('审计核对：填错作废的旧单 + 更正新单同票不构成重复组', () => {
  const records = [
    { id: 'old', receiptNo: 'N-FIX', amount: 6000, status: 'voided', voidReason: 'entry_error' },
    { id: 'new', receiptNo: 'N-FIX', amount: 5900, status: 'active' },
    { id: 'solo', receiptNo: 'N-SOLO', amount: 100, status: 'active' },
  ];
  assert.deepEqual(findDuplicateInvoiceGroups(records), []);
});

test('审计核对：锁定作废与新提交同票仍被列为重复占用', () => {
  const records = [
    { id: 'locked', receiptNo: 'N-LOCK', amount: 6000, status: 'voided', voidReason: 'duplicate_suspect' },
    { id: 'new', receiptNo: 'N-LOCK', amount: 6000, status: 'active' },
  ];
  const groups = findDuplicateInvoiceGroups(records);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].count, 2);
});
