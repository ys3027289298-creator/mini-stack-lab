
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  conflictReason,
  hasConflict,
  applicable,
  totalDiscount,
  overDeduct,
  best,
  campaignConflicts,
  idempotencyKey,
  ClaimStore,
  UniqueConstraintViolation,
  budgetLeaks,
  reconcile,
  thresholdFor,
  dailyReconcile,
  createDiffTable,
  CLAIM,
} from '../src/coupon.mjs';

/* ---------- 第一层：减免顺序（取小只在合并后做一次） ---------- */

test('合并后统一取小，不超过订单金额', () => {
  const cs = [
    { id: 'a', type: 'reduce', value: 60 },
    { id: 'b', type: 'reduce', value: 60 },
  ];
  assert.equal(totalDiscount(cs, 90), 90);
});

test('先取小再合并会多减：等于合并面额减订单金额', () => {
  // 事故单形态：面额 60 + 60 = 120，订单 90，多减 30 元
  const cs = [
    { id: 'a', type: 'reduce', value: 60 },
    { id: 'b', type: 'reduce', value: 60 },
  ];
  assert.equal(overDeduct(cs, 90), 30);
  assert.equal(overDeduct([{ type: 'reduce', value: 30 }], 90), 0);
});

test('最优组合也只取小一次', () => {
  const r = best(
    [
      { id: 'a', type: 'reduce', value: 60 },
      { id: 'b', type: 'reduce', value: 60 },
    ],
    { amount: 90, now: 0 },
  );
  assert.equal(r.off, 90);
  assert.equal(r.payable, 0);
});

test('折扣券合并后同样封顶', () => {
  const cs = [
    { id: 'a', type: 'percent', value: 0.5 },
    { id: 'b', type: 'percent', value: 0.5 },
  ];
  // 各按原价算 50 + 50 = 100，恰好不超过 100
  assert.equal(totalDiscount(cs, 100), 100);
  assert.equal(totalDiscount(cs, 90), 90);
  assert.equal(overDeduct(cs, 90), 0);
});

/* ---------- 第二层：互斥漏掉活动编号 ---------- */

test('不同类别但同活动编号互斥', () => {
  const a = { id: 1, category: 'full', campaignId: 'C1', type: 'reduce', value: 10 };
  const b = { id: 2, category: 'discount', campaignId: 'C1', type: 'reduce', value: 20 };
  assert.equal(conflictReason(a, b), 'same_campaign');
  assert.equal(hasConflict([a, b]), true);
});

test('同类别不同活动仍然互斥', () => {
  const a = { id: 1, category: 'full', campaignId: 'C1' };
  const b = { id: 2, category: 'full', campaignId: 'C2' };
  assert.equal(conflictReason(a, b), 'same_category');
});

test('互斥组与类别仍作为兜底判据', () => {
  assert.equal(conflictReason({ group: 'g' }, { group: 'g' }), 'same_group');
  assert.equal(conflictReason({ id: 1 }, { id: 2 }), null);
});

test('提交已有同活动券时不可再叠加', () => {
  const c = { category: 'discount', campaignId: 'C1' };
  assert.equal(applicable(c, { amount: 100, now: 0, appliedCampaigns: ['C1'] }).reason, 'same_campaign');
});

test('提交已有互斥类别券时不可再叠加', () => {
  const c = { category: 'full', campaignId: 'C2' };
  const applied = [{ id: 'x', category: 'full', campaignId: 'C1' }];
  assert.equal(applicable(c, { amount: 100, now: 0, applied }).reason, 'same_category');
});

test('按活动编号分组能扫出漏校验的组合', () => {
  const groups = campaignConflicts([
    { id: 1, category: 'full', campaignId: 'C1' },
    { id: 2, category: 'discount', campaignId: 'C1' },
    { id: 3, category: 'full', campaignId: 'C2' },
    { id: 4, campaignId: null },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].campaignId, 'C1');
  assert.deepEqual(groups[0].categories, ['full', 'discount']);
  assert.equal(groups[0].count, 2);
});

test('同活动的券只能选一张', () => {
  const r = best(
    [
      { id: 'a', type: 'reduce', value: 60, category: 'full', campaignId: 'C1' },
      { id: 'b', type: 'reduce', value: 60, category: 'discount', campaignId: 'C1' },
    ],
    { amount: 100, now: 0 },
  );
  assert.deepEqual(r.ids, ['a']);
  assert.equal(r.off, 60);
});

/* ---------- 第三层：发券幂等 ---------- */

test('幂等键由用户加活动组成', () => {
  assert.equal(idempotencyKey('u1', 'C1'), 'u1:C1');
  assert.equal(idempotencyKey(null, 'C1'), null);
});

test('同一用户同一活动重复领取只成功一次', () => {
  const store = new ClaimStore();
  const first = store.claim({ userId: 'u1', campaignId: 'C1', value: 10 });
  const second = store.claim({ userId: 'u1', campaignId: 'C1', value: 10 });
  assert.equal(first.ok, true);
  assert.equal(second.replay, true);
  assert.equal(store.size, 1);
});

test('唯一键重复写入抛约束冲突（并发兜底）', () => {
  const store = new ClaimStore();
  store.insert({ userId: 'u1', campaignId: 'C1', value: 10 });
  assert.throws(
    () => store.insert({ userId: 'u1', campaignId: 'C1', value: 10 }),
    (err) => err instanceof UniqueConstraintViolation && err.code === 'UNIQUE_CONSTRAINT_VIOLATION',
  );
});

test('不同用户同一活动各自可领', () => {
  const store = new ClaimStore();
  assert.equal(store.claim({ userId: 'u1', campaignId: 'C1', value: 10 }).ok, true);
  assert.equal(store.claim({ userId: 'u2', campaignId: 'C1', value: 10 }).ok, true);
  assert.equal(store.size, 2);
});

/* ---------- 第三层：预算先扣后发 ---------- */

test('预算扣减发生在发券之前', () => {
  const store = new ClaimStore({ campaigns: [{ campaignId: 'C1', budget: 100 }] });
  const r = store.claim({ userId: 'u1', campaignId: 'C1', value: 60 });
  assert.equal(r.ok, true);
  const events = store.log().map((e) => e.type);
  assert.deepEqual(events, ['budget_deduct', 'issue']);
});

test('扣不到预算就不发券', () => {
  const store = new ClaimStore({ campaigns: [{ campaignId: 'C1', budget: 100 }] });
  store.claim({ userId: 'u1', campaignId: 'C1', value: 60 });
  const r = store.claim({ userId: 'u2', campaignId: 'C1', value: 60 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'budget_exhausted');
  assert.equal(r.left, 40);
  assert.equal(store.size, 1);
  assert.equal(store.budgetOf('C1').used, 60);
});

test('重复领取不重复扣预算', () => {
  const store = new ClaimStore({ campaigns: [{ campaignId: 'C1', budget: 100 }] });
  store.claim({ userId: 'u1', campaignId: 'C1', value: 50 });
  store.claim({ userId: 'u1', campaignId: 'C1', value: 50 });
  assert.equal(store.budgetOf('C1').used, 50);
  assert.equal(store.budgetOf('C1').left, 50);
});

test('发券成功但预算没扣的日志能被扫出来', () => {
  const leaked = Array.from({ length: 12 }, (_, i) => ({ type: 'issue', key: `u${i}:C1` }));
  assert.equal(budgetLeaks(leaked).length, 12);
  const ok = [{ type: 'budget_deduct', key: 'u1:C1' }, { type: 'issue', key: 'u1:C1' }];
  assert.equal(budgetLeaks(ok).length, 0);
});

/* ---------- 第四层：对账 ---------- */

test('对账等式：发放 = 核销 + 未用 + 作废', () => {
  const r = reconcile({ issued: 8000, redeemed: 5000, unused: 2000, voided: 1000 });
  assert.equal(r.ok, true);
  assert.equal(r.diff, 0);
});

test('缺口 800 张能被等式发现', () => {
  const r = reconcile({ issued: 8000, redeemed: 5000, unused: 2000, voided: 200 });
  assert.equal(r.ok, false);
  assert.equal(r.diff, 800);
});

test('核销、作废后的口径', () => {
  const store = new ClaimStore();
  store.claim({ userId: 'u1', campaignId: 'C1', value: 10 });
  store.claim({ userId: 'u2', campaignId: 'C1', value: 10 });
  store.claim({ userId: 'u3', campaignId: 'C1', value: 10 });
  store.redeem('u1', 'C1');
  store.voidCoupon('u2', 'C1', 'other');
  const s = store.summary('C1');
  assert.deepEqual(s, { issued: 3, redeemed: 1, unused: 1, voided: 1 });
  assert.equal(reconcile(s).ok, true);
});

test('阈值随活动规模变化', () => {
  assert.equal(thresholdFor(8000), 40);
  assert.equal(thresholdFor(100), 1);
  assert.equal(thresholdFor(0), 1);
  assert.equal(thresholdFor(8000, { ratio: 0.1 }), 800);
});

test('每日对账写差异表并只对超阈值告警', () => {
  const table = createDiffTable();
  const r = dailyReconcile(
    [
      { campaignId: 'C1', scale: 8000, issued: 8000, redeemed: 5000, unused: 2000, voided: 200 },
      { campaignId: 'C2', scale: 100, issued: 100, redeemed: 50, unused: 49, voided: 1 },
    ],
    { day: '2026-12-07', write: table },
  );
  assert.equal(r.rows.length, 2);
  assert.equal(r.rows[0].diff, 800);
  assert.equal(r.rows[0].alert, true);
  assert.equal(r.rows[1].alert, false);
  assert.deepEqual(r.alerts.map((x) => x.campaignId), ['C1']);
  assert.equal(table.all().length, 2);
  assert.equal(table.alerts().length, 1);
});
