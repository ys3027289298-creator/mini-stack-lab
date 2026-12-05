
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applicable, discount, best, allocate, roundHalfUpCents, percentOffCents, discountCents, applicableCents, bestCents } from '../src/coupon.mjs';

test('过了有效期不可用', () => {
  assert.equal(applicable({ expiredAt: 10 }, { now: 20, amount: 100 }).reason, 'expired');
});
test('低于门槛不可用', () => {
  assert.equal(applicable({ minAmount: 200 }, { amount: 100, now: 0 }).reason, 'below_min');
});
test('范围不符不可用', () => {
  assert.equal(applicable({ scope: ['a'] }, { scope: 'b', amount: 100, now: 0 }).reason, 'scope');
});
test('不可叠加时已有券则不适用', () => {
  assert.equal(applicable({ stackable: false }, { amount: 100, now: 0, applied: ['x'] }).reason, 'no_stack');
});
test('满足条件可用', () => {
  assert.equal(applicable({}, { amount: 100, now: 0 }).ok, true);
});
test('满减不超过订单金额', () => {
  assert.equal(discount({ type: 'reduce', value: 500 }, 100), 100);
});
test('满减正常', () => {
  assert.equal(discount({ type: 'reduce', value: 30 }, 100), 30);
});
test('折扣按比例', () => {
  assert.equal(discount({ type: 'percent', value: 0.8 }, 100), 20);
});
test('折扣有封顶', () => {
  assert.equal(discount({ type: 'percent', value: 0.5, maxOff: 10 }, 100), 10);
});
test('未知类型不优惠', () => {
  assert.equal(discount({ type: 'x' }, 100), 0);
});
test('可叠加时优惠累加', () => {
  const r = best([{ id: 'a', type: 'reduce', value: 10 }, { id: 'b', type: 'reduce', value: 30 }], { amount: 100, now: 0 });
  assert.equal(r.off, 40);
});
test('不可叠加时只能单用', () => {
  const r = best([
    { id: 'a', type: 'reduce', value: 10, stackable: false },
    { id: 'b', type: 'reduce', value: 30, stackable: false },
  ], { amount: 100, now: 0 });
  assert.equal(r.off, 30);
  assert.equal(r.ids.length, 1);
});
test('互斥组只能选一个', () => {
  const r = best([
    { id: 'a', type: 'reduce', value: 10, group: 'g' },
    { id: 'b', type: 'reduce', value: 30, group: 'g' },
  ], { amount: 100, now: 0 });
  assert.equal(r.ids.length, 1);
});
test('可叠加时都算上', () => {
  const r = best([
    { id: 'a', type: 'reduce', value: 10 },
    { id: 'b', type: 'reduce', value: 20 },
  ], { amount: 100, now: 0 });
  assert.equal(r.off, 30);
});
test('不适用券被排除', () => {
  const r = best([{ id: 'a', type: 'reduce', value: 50, minAmount: 500 }], { amount: 100, now: 0 });
  assert.equal(r.off, 0);
});
test('分摊按比例', () => {
  const r = allocate(30, [{ amount: 100 }, { amount: 200 }]);
  assert.deepEqual(r.map((x) => x.share), [10, 20]);
});
test('总额为零安全', () => {
  assert.equal(allocate(30, [{ amount: 0 }])[0].share, 0);
});

// ---- 分单位计算：修复「购物车按分算、优惠在元上中途取整」的价差 ----
test('四舍五入到分：半分进位', () => {
  assert.equal(roundHalfUpCents(0.5), 1);
  assert.equal(roundHalfUpCents(20.4), 20);
  assert.equal(roundHalfUpCents(20.6), 21);
});
test('题目原式：39.9 元八折，优惠 798 分、应付 3192 分', () => {
  const priceCents = 3990; // 39.9 元
  const off = percentOffCents(priceCents, 0.8); // 支付比例 0.8 => 优惠率 0.2
  assert.equal(off, 798); // 优惠 7.98 元
  assert.equal(priceCents - off, 3192); // 应付 31.92 元
});
test('discountCents 百分比与题目式子一致', () => {
  assert.equal(discountCents({ type: 'percent', value: 0.8 }, 3990), 798);
  assert.equal(discountCents({ type: 'percent', payRate: 0.8 }, 100), 20);
});
test('旧的角上取整会把 7.98 抹成 8.00，每件少算 2 分', () => {
  // 旧路径：优惠在元上算完直接取到角（10 分）
  const buggyOffCents = Math.round((3990 * 0.2) / 10) * 10;
  assert.equal(buggyOffCents, 800); // 798 -> 800
  assert.equal(3990 - buggyOffCents, 3190); // 31.90，而不是 31.92
  assert.equal(3192 - (3990 - buggyOffCents), 2); // 每件差 2 分
});
test('分单位满减用 offCents 且不超过金额', () => {
  assert.equal(discountCents({ type: 'reduce', offCents: 30 }, 100), 30);
  assert.equal(discountCents({ type: 'reduce', offCents: 500 }, 100), 100);
});
test('分单位折扣有封顶', () => {
  assert.equal(discountCents({ type: 'percent', value: 0.5, maxOffCents: 10 }, 100), 10);
});
test('分单位未知类型不优惠', () => {
  assert.equal(discountCents({ type: 'x' }, 100), 0);
});
test('分单位门槛不可用', () => {
  assert.equal(applicableCents({ minAmountCents: 20000 }, { amountCents: 10000, now: 0 }).reason, 'below_min');
  assert.equal(applicableCents({}, { amountCents: 10000, now: 0 }).ok, true);
});
test('bestCents 单选八折券给出题目金额', () => {
  const r = bestCents([{ id: 'c8', type: 'percent', value: 0.8 }], { amountCents: 3990, now: 0 });
  assert.equal(r.offCents, 798);
  assert.deepEqual(r.ids, ['c8']);
  assert.deepEqual(r.steps, [{ id: 'c8', offCents: 798 }]);
});
test('bestCents 可叠加券优惠累加', () => {
  const r = bestCents(
    [{ id: 'a', type: 'reduce', offCents: 100 }, { id: 'b', type: 'reduce', offCents: 300 }],
    { amountCents: 1000, now: 0 },
  );
  assert.equal(r.offCents, 400);
  assert.deepEqual(r.ids, ['a', 'b']);
});
test('bestCents 不可叠加时只取最优单券', () => {
  const r = bestCents(
    [
      { id: 'a', type: 'reduce', offCents: 100, stackable: false },
      { id: 'b', type: 'reduce', offCents: 300, stackable: false },
    ],
    { amountCents: 1000, now: 0 },
  );
  assert.equal(r.offCents, 300);
  assert.deepEqual(r.ids, ['b']);
});
test('bestCents 重放两次结果相同', () => {
  const coupons = [
    { id: 'c8', type: 'percent', value: 0.8 },
    { id: 'r5', type: 'reduce', offCents: 500 },
    { id: 'g', type: 'percent', value: 0.5, group: 'g' },
    { id: 'g2', type: 'reduce', offCents: 200, group: 'g' },
  ];
  const a = bestCents(coupons, { amountCents: 12345, now: 0 });
  const b = bestCents(coupons, { amountCents: 12345, now: 0 });
  assert.deepEqual(b, a);
});
