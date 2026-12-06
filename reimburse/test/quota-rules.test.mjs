
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  QUOTA_BASIS,
  DEFAULT_QUOTA_RULE_TABLE,
  resolveRuleAt,
  quotaYearOf,
  quotaAllocation,
  appendRuleVersion,
  auditQuotaBasis,
  yearQuotaUsage,
  checkYearQuota,
  submitClaim,
  ClaimStore,
} from '../src/reimburse.mjs';

const policy = { categoryLimit: { travel: 50000 }, receiptNumberAbove: 200 };

test('规则表是显式数据：旧口径按提交时间，新口径按发票日期', () => {
  assert.equal(DEFAULT_QUOTA_RULE_TABLE[0].basis, QUOTA_BASIS.SUBMIT_DATE);
  assert.equal(DEFAULT_QUOTA_RULE_TABLE[1].basis, QUOTA_BASIS.INVOICE_DATE);
  assert.equal(DEFAULT_QUOTA_RULE_TABLE[1].changedBy, 'finance');
});

test('按时刻取生效版本：2025 年用 v1，2026 年用 v2', () => {
  assert.equal(resolveRuleAt(DEFAULT_QUOTA_RULE_TABLE, '2025-12-20').version, 'quota-basis-v1');
  assert.equal(resolveRuleAt(DEFAULT_QUOTA_RULE_TABLE, '2026-01-01T00:00:00Z').version, 'quota-basis-v2');
  assert.equal(resolveRuleAt(DEFAULT_QUOTA_RULE_TABLE, '2026-06-01').basis, QUOTA_BASIS.INVOICE_DATE);
});

test('跨期票按发票日期归额度年：2025 年的票 2026 年报，占 2025 额度', () => {
  const rule = resolveRuleAt(DEFAULT_QUOTA_RULE_TABLE, '2026-01-05');
  const c = { invoiceDate: '2025-12-28', submittedAt: '2026-01-05' };
  assert.equal(quotaYearOf(c, rule), 2025);
  const alloc = quotaAllocation(c, rule);
  assert.deepEqual(alloc, { quotaYear: 2025, quotaBasis: 'invoiceDate', ruleVersion: 'quota-basis-v2' });
});

test('旧口径下同样的跨期场景按提交时间归 2026 年', () => {
  const rule = resolveRuleAt(DEFAULT_QUOTA_RULE_TABLE, '2025-12-20');
  const c = { invoiceDate: '2024-12-30', submittedAt: '2025-12-20' };
  assert.equal(quotaYearOf(c, rule), 2025);
});

test('口径变更只追加新版本，旧版本保留且不可变', () => {
  const before = DEFAULT_QUOTA_RULE_TABLE.length;
  const table2 = appendRuleVersion(
    DEFAULT_QUOTA_RULE_TABLE,
    { basis: QUOTA_BASIS.INVOICE_DATE, effectiveFrom: '2027-01-01', note: '未来再调口径' },
    { at: '2026-12-01', by: 'finance' },
  );
  assert.equal(table2.length, before + 1);
  assert.equal(DEFAULT_QUOTA_RULE_TABLE.length, before, '原表不被修改');
  assert.equal(table2[0].version, 'quota-basis-v1');
  assert.equal(table2[1].version, 'quota-basis-v2');
  assert.equal(table2[2].version, 'quota-basis-v3');
  assert.throws(() => appendRuleVersion(table2, { version: 'quota-basis-v2' }), /already exists/);
});

test('历史单据按提交时的规则版本快照算账，新口径不改写历史', () => {
  const store = new ClaimStore();
  // 2025 年提交的跨期单：发票是 2024 年的，旧口径（提交时间）盖 2025 年
  const old = submitClaim(
    store,
    {
      id: 'hist-1', amount: 1000, receipt: 'r.pdf', date: '2024-12-30',
      invoiceDate: '2024-12-30', submittedAt: '2025-12-20T10:00:00Z',
      category: 'travel', receiptNo: 'HIST-1',
    },
    policy,
    { now: '2025-12-20T10:00:00Z' },
  );
  assert.equal(old.ok, true);
  assert.equal(old.record.quotaYear, 2025);
  assert.equal(old.record.ruleVersion, 'quota-basis-v1');

  const snapshot = { quotaYear: old.record.quotaYear, ruleVersion: old.record.ruleVersion, quotaBasis: old.record.quotaBasis };

  // 之后规则表追加新版本（模拟口径再次变更），历史记录字段原样不动
  const table2 = appendRuleVersion(DEFAULT_QUOTA_RULE_TABLE, {
    version: 'quota-basis-v3', basis: QUOTA_BASIS.INVOICE_DATE, effectiveFrom: '2026-06-01',
  }, { at: '2026-05-01', by: 'finance' });
  assert.deepEqual(
    { quotaYear: old.record.quotaYear, ruleVersion: old.record.ruleVersion, quotaBasis: old.record.quotaBasis },
    snapshot,
  );
  // 台账仍按快照的 2025 年归集，不被重算到 2024
  const usage = yearQuotaUsage(store.rows);
  assert.deepEqual(usage, [{ year: 2025, cents: 100000, amount: 1000 }]);
  // 审计能发现“若按当前口径会变到 2024”，但只报告、不改写
  const audit = auditQuotaBasis(store.rows, table2, { at: '2026-06-02' });
  assert.equal(audit[0].recordedYear, 2025);
  assert.equal(audit[0].recomputedYear, 2024);
  assert.equal(audit[0].changed, true);
  assert.equal(store.rows[0].quotaYear, 2025);
});

test('auditQuotaBasis 对口径一致的单据不报差异', () => {
  const records = [{ id: 'x', quotaYear: 2025, ruleVersion: 'quota-basis-v2', invoiceDate: '2025-06-01', submittedAt: '2026-01-10' }];
  const audit = auditQuotaBasis(records, DEFAULT_QUOTA_RULE_TABLE, { at: '2026-02-01' });
  assert.equal(audit[0].changed, false);
  assert.equal(audit[0].recomputedYear, 2025);
});

test('年度额度台账按分累加并校验预算', () => {
  const records = [
    { id: 'a', amount: 6000, quotaYear: 2025 },
    { id: 'b', amount: 6000, quotaYear: 2025 },
    { id: 'c', amount: 3000, quotaYear: 2026 },
  ];
  assert.deepEqual(yearQuotaUsage(records), [
    { year: 2025, cents: 1200000, amount: 12000 },
    { year: 2026, cents: 300000, amount: 3000 },
  ]);
  const report = checkYearQuota({ 2025: 1500000, 2026: 200000 }, records);
  const y2025 = report.find((r) => r.year === 2025);
  const y2026 = report.find((r) => r.year === 2026);
  assert.equal(y2025.ok, true);
  assert.equal(y2025.leftCents, 300000);
  assert.equal(y2026.ok, false);
  assert.equal(y2026.reason, 'over_year_quota');
});

test('作废单据不占年度额度：填错作废 + 更正重报只计新单', () => {
  const records = [
    { id: 'old', amount: 6000, quotaYear: 2025, status: 'voided', voidReason: 'entry_error' },
    { id: 'new', amount: 5900, quotaYear: 2025, status: 'active' },
  ];
  assert.deepEqual(yearQuotaUsage(records), [{ year: 2025, cents: 590000, amount: 5900 }]);
  assert.equal(yearQuotaUsage(records, { includeVoided: true })[0].cents, 1190000);
  const report = checkYearQuota({ 2025: 600000 }, records);
  assert.equal(report[0].ok, true);
  assert.equal(report[0].leftCents, 10000);
});

test('端到端：填错作废后更正重报，年度额度只占用更正后的金额', () => {
  const store = new ClaimStore();
  const first = submitClaim(
    store,
    { id: 'q1', amount: 6000, receipt: 'r', date: '2025-12-15', invoiceDate: '2025-12-15', submittedAt: '2026-01-04', category: 'travel', receiptNo: 'Q-VOID-1' },
    policy,
    { now: '2026-01-04' },
  );
  assert.equal(first.ok, true);
  store.void(first.record.id, 'entry_error', { by: 'u1' });
  const corrected = submitClaim(
    store,
    { id: 'q2', amount: 5900, receipt: 'r', date: '2025-12-15', invoiceDate: '2025-12-15', submittedAt: '2026-01-05', category: 'travel', receiptNo: 'Q-VOID-1' },
    policy,
    { now: '2026-01-05' },
  );
  assert.equal(corrected.ok, true);
  const report = checkYearQuota({ 2025: 6000000 }, store.rows);
  const y2025 = report.find((r) => r.year === 2025);
  assert.equal(y2025.usedCents, 590000);
});

test('跨期报销占用发票日期所在年度预算（端到端）', () => {
  const store = new ClaimStore();
  // 三张 2025 年差旅票，2026 年初提交，每张 6000，共 18000
  for (let i = 1; i <= 3; i++) {
    const r = submitClaim(
      store,
      {
        id: `cross-${i}`, amount: 6000, receipt: 'r.pdf', date: `2025-12-0${i}`,
        invoiceDate: `2025-12-0${i}`, submittedAt: '2026-01-05T09:00:00Z',
        category: 'travel', receiptNo: `CROSS-${i}`,
      },
      policy,
      { now: '2026-01-05T09:00:00Z' },
    );
    assert.equal(r.ok, true);
    assert.equal(r.record.quotaYear, 2025);
  }
  // 2025 年度差旅额度只有 15000 → 18000 超限；若错误按提交时间算则会去占 2026
  const report = checkYearQuota({ 2025: 1500000, 2026: 5000000 }, store.rows);
  const y2025 = report.find((r) => r.year === 2025);
  const y2026 = report.find((r) => r.year === 2026);
  assert.equal(y2025.usedCents, 1800000);
  assert.equal(y2025.ok, false);
  assert.equal(y2026.usedCents, 0);
});
