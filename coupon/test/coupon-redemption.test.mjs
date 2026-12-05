import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  lockTtlForPaymentTimeout,
  refundPolicyFor,
  REFUND_POLICY,
  DEFAULT_ISSUE_SCENARIO,
  createRedemption,
} from '../src/coupon.mjs';
import {
  createCouponBook,
  LOCK_POLICY,
  COUPON_POLICY,
  DEFAULT_MAX_PER_USER,
  withinTolerance,
  toleranceRange,
} from '../src/checkout.mjs';
import { DEFAULT_PAYMENT_TIMEOUT_MS } from '../../order/src/order.mjs';

const MIN = 60_000;

function clock() {
  const t = { v: 0 };
  return { now: () => t.v, tick: (ms) => { t.v += ms; } };
}

function bookAt(clk, extra = {}) {
  return createCouponBook({ now: clk.now, ...extra });
}

test('券锁时长 = 订单支付超时（30 分钟）', () => {
  assert.equal(DEFAULT_PAYMENT_TIMEOUT_MS, 30 * MIN);
  assert.equal(lockTtlForPaymentTimeout(DEFAULT_PAYMENT_TIMEOUT_MS), 30 * MIN);
  assert.equal(lockTtlForPaymentTimeout(0), null);
  assert.equal(lockTtlForPaymentTimeout(NaN), null);
  assert.equal(COUPON_POLICY.lockTtlMs, 30 * MIN);
});

test('三个结论的数值口径：锁定时机/锁超时/退款规则', () => {
  // 结论一：锁定时机 = 下单即锁
  assert.equal(LOCK_POLICY.lockAt, 'order_created');
  assert.equal(COUPON_POLICY.lockAt, 'order_created');
  // 结论二：锁超时与订单支付超时对齐
  assert.ok(withinTolerance(COUPON_POLICY.lockTtlMs, 30 * MIN));
  assert.deepEqual(toleranceRange(30 * MIN), [24 * MIN, 36 * MIN]);
  // 结论三：退款按发放场景
  assert.equal(refundPolicyFor('promo').refundable, false);
  assert.equal(refundPolicyFor('compensation').refundable, true);
  assert.equal(refundPolicyFor('unknown').refundable, false); // 未声明按保守口径
  assert.equal(COUPON_POLICY.refundRule.promo, 'not_returned');
  assert.equal(COUPON_POLICY.refundRule.compensation, 'returned');
});

test('三种做法按超发风险、体验排序：下单锁定胜出', () => {
  const rows = Object.entries(LOCK_POLICY.alternatives).map(([id, v]) => ({ id, ...v }));
  const uxRank = { low: 0, high: 1 };
  rows.sort((a, b) => (a.oversellRisk - b.oversellRisk) || (uxRank[a.uxCost] - uxRank[b.uxCost]));
  assert.equal(rows[0].id, 'lock_on_checkout');
  // 反例：只在支付时校验，并发下同一张券可通过多次
  assert.equal(LOCK_POLICY.alternatives.validate_only_on_pay.oversellRisk, 1);
  // 支付时原子扣减：不超发但体验代价高
  assert.equal(LOCK_POLICY.alternatives.atomic_deduct_on_pay.oversellRisk, 0);
  assert.equal(LOCK_POLICY.alternatives.atomic_deduct_on_pay.uxCost, 'high');
});

test('下单锁定后，同一张券不能再下一单', () => {
  const clk = clock();
  const b = bookAt(clk);
  b.issue({ id: 'c1', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10 });
  const first = b.checkout({ orderId: 'o1', userId: 'u1', amount: 100, couponId: 'c1' });
  assert.equal(first.ok, true);
  assert.equal(b.couponState('c1'), 'locked');
  const second = b.checkout({ orderId: 'o2', userId: 'u1', amount: 100, couponId: 'c1' });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'not_available');
});

test('锁定后校验查不到可用券：applicable 直接判 not_available', () => {
  const clk = clock();
  const b = bookAt(clk);
  b.issue({ id: 'c1', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10 });
  b.checkout({ orderId: 'o1', userId: 'u1', amount: 100, couponId: 'c1' });
  assert.equal(b.usable('c1', { amount: 100, now: clk.now() }).ok, false);
  assert.equal(b.usable('c1', { amount: 100, now: clk.now() }).reason, 'not_available');
});

test('下单重放幂等：同一订单同一券不重复锁', () => {
  const clk = clock();
  const b = bookAt(clk);
  b.issue({ id: 'c1', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10 });
  const a = b.checkout({ orderId: 'o1', userId: 'u1', amount: 100, couponId: 'c1' });
  const r = b.checkout({ orderId: 'o1', userId: 'u1', amount: 100, couponId: 'c1' });
  assert.equal(a.ok, true);
  assert.equal(r.ok, true);
  assert.equal(r.idempotent, true);
  assert.equal(b.events().filter((e) => e.type === 'checkout').length, 1);
});

test('支付成功：券从 locked 到 redeemed，且只核销一次', () => {
  const clk = clock();
  const b = bookAt(clk);
  b.issue({ id: 'c1', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10 });
  b.checkout({ orderId: 'o1', userId: 'u1', amount: 100, couponId: 'c1' });
  const pay1 = b.pay({ orderId: 'o1' });
  assert.equal(pay1.ok, true);
  assert.equal(pay1.couponState, 'redeemed');
  const pay2 = b.pay({ orderId: 'o1' });
  assert.equal(pay2.ok, true);
  assert.equal(pay2.idempotent, true);
  assert.equal(b.redemptionCount(), 1);
});

test('未支付超时：订单关单，同时释放券锁', () => {
  const clk = clock();
  const b = bookAt(clk);
  b.issue({ id: 'c1', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10 });
  b.checkout({ orderId: 'o1', userId: 'u1', amount: 100, couponId: 'c1' });
  assert.equal(b.couponState('c1'), 'locked');
  clk.tick(30 * MIN - 1000);
  assert.deepEqual(b.sweepTimeouts().closed, []);
  assert.equal(b.couponState('c1'), 'locked');
  clk.tick(1000); // 正好到支付超时
  assert.deepEqual(b.sweepTimeouts().closed, ['o1']);
  assert.equal(b.orderOf('o1').state, 'closed');
  assert.equal(b.couponState('c1'), 'available');
});

test('券锁到期时刻与订单关单时刻相同（不含任何漂移）', () => {
  const clk = clock();
  const b = bookAt(clk);
  b.issue({ id: 'c1', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10 });
  const r = b.checkout({ orderId: 'o1', userId: 'u1', amount: 100, couponId: 'c1' });
  assert.equal(r.lockExpiresAt, b.orderOf('o1').createdAt + DEFAULT_PAYMENT_TIMEOUT_MS);
  clk.tick(DEFAULT_PAYMENT_TIMEOUT_MS);
  // 同一时刻关单和释放：关完后券已可用
  b.sweepTimeouts();
  assert.equal(b.couponState('c1'), 'available');
});

test('超时释放后用户可以再下一单（券回到可用池）', () => {
  const clk = clock();
  const b = bookAt(clk);
  b.issue({ id: 'c1', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10 });
  b.checkout({ orderId: 'o1', userId: 'u1', amount: 100, couponId: 'c1' });
  clk.tick(DEFAULT_PAYMENT_TIMEOUT_MS);
  b.sweepTimeouts();
  const again = b.checkout({ orderId: 'o2', userId: 'u1', amount: 100, couponId: 'c1' });
  assert.equal(again.ok, true);
  b.pay({ orderId: 'o2' });
  assert.equal(b.redemptionCount(), 1);
});

test('用户主动取消：关单并释放券，不算核销', () => {
  const clk = clock();
  const b = bookAt(clk);
  b.issue({ id: 'c1', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10 });
  b.checkout({ orderId: 'o1', userId: 'u1', amount: 100, couponId: 'c1' });
  const r = b.close({ orderId: 'o1', why: 'cancelled' });
  assert.equal(r.ok, true);
  assert.equal(b.couponState('c1'), 'available');
  assert.equal(b.redemptionCount(), 0);
});

test('锁只属于那一单：别的单不能确认或释放它', () => {
  const clk = clock();
  const b = bookAt(clk);
  b.issue({ id: 'c1', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10 });
  b.checkout({ orderId: 'o1', userId: 'u1', amount: 100, couponId: 'c1' });
  const red = createRedemption({ id: 'c1' }, { now: clk.now });
  // 用独立的 redemption 实例演示归属校验（同一状态机的语义）
  const lock = red.lock({ orderId: 'o1', expiresAt: 0 });
  assert.equal(lock.ok, true);
  assert.equal(red.confirm('o2').reason, 'other_order');
  assert.equal(red.release({ orderId: 'o2' }).reason, 'other_order');
  assert.equal(red.state, 'locked');
});

test('每人限用一张：同一批次第二张券被拒', () => {
  const clk = clock();
  const b = bookAt(clk);
  b.issue({ id: 'c1', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10 });
  b.issue({ id: 'c2', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10 });
  assert.equal(b.checkout({ orderId: 'o1', userId: 'u1', amount: 100, couponId: 'c1' }).ok, true);
  // 未支付：c1 仍锁着，已占满每人一张的名额
  const second = b.checkout({ orderId: 'o2', userId: 'u1', amount: 100, couponId: 'c2' });
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'user_limit');
});

test('超时释放后名额也恢复', () => {
  const clk = clock();
  const b = bookAt(clk);
  b.issue({ id: 'c1', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10 });
  b.issue({ id: 'c2', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10 });
  b.checkout({ orderId: 'o1', userId: 'u1', amount: 100, couponId: 'c1' });
  clk.tick(DEFAULT_PAYMENT_TIMEOUT_MS);
  b.sweepTimeouts();
  const second = b.checkout({ orderId: 'o2', userId: 'u1', amount: 100, couponId: 'c2' });
  assert.equal(second.ok, true);
});

test('券不满足门槛：下单直接失败，订单也不创建', () => {
  const clk = clock();
  const b = bookAt(clk);
  b.issue({ id: 'c1', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10, minAmount: 200 });
  const r = b.checkout({ orderId: 'o1', userId: 'u1', amount: 100, couponId: 'c1' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'below_min');
  assert.equal(b.orderOf('o1'), null);
  assert.equal(b.couponState('c1'), 'available');
});

test('退款-活动券：不退，保持已核销', () => {
  const clk = clock();
  const b = bookAt(clk);
  b.issue({ id: 'c1', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10, issueScenario: 'promo' });
  b.checkout({ orderId: 'o1', userId: 'u1', amount: 100, couponId: 'c1' });
  b.pay({ orderId: 'o1' });
  const r = b.refund({ orderId: 'o1' });
  assert.equal(r.ok, true);
  assert.equal(r.couponReturned, false);
  assert.equal(r.couponState, 'redeemed');
  assert.equal(r.scenario, 'promo');
});

test('退款-补偿券：退回，用户可再用', () => {
  const clk = clock();
  const b = bookAt(clk);
  b.issue({ id: 'c1', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10, issueScenario: 'compensation' });
  b.checkout({ orderId: 'o1', userId: 'u1', amount: 100, couponId: 'c1' });
  b.pay({ orderId: 'o1' });
  const r = b.refund({ orderId: 'o1' });
  assert.equal(r.couponReturned, true);
  assert.equal(r.couponState, 'available');
  const reuse = b.checkout({ orderId: 'o2', userId: 'u1', amount: 100, couponId: 'c1' });
  assert.equal(reuse.ok, true);
});

test('退款规则由券的发放场景定，不由调用方随意覆盖为有利值', () => {
  // 未声明场景按保守口径（活动券，不退）
  assert.equal(DEFAULT_ISSUE_SCENARIO, 'promo');
  assert.equal(REFUND_POLICY.promo.refundable, false);
  assert.equal(REFUND_POLICY.compensation.refundable, true);
  const clk = clock();
  const b = bookAt(clk);
  b.issue({ id: 'c1', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10 }); // 未声明 -> promo
  b.checkout({ orderId: 'o1', userId: 'u1', amount: 100, couponId: 'c1' });
  b.pay({ orderId: 'o1' });
  assert.equal(b.refund({ orderId: 'o1' }).couponReturned, false);
});

test('并发下单：同一张券只有一单锁定成功', () => {
  const clk = clock();
  const b = bookAt(clk);
  b.issue({ id: 'c1', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10 });
  const results = ['o1', 'o2', 'o3', 'o4'].map((orderId) => b.checkout({ orderId, userId: 'u1', amount: 100, couponId: 'c1' }));
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(results.filter((r) => r.reason === 'not_available').length, 3);
  assert.equal(b.redemptionCount(), 0);
});

test('并发下单重放两次：核销次数相同（确定性）', () => {
  const scenario = [
    { orderId: 'o1', userId: 'u1', amount: 100, couponId: 'c1' },
    { orderId: 'o2', userId: 'u2', amount: 100, couponId: 'c1' },
    { orderId: 'o3', userId: 'u3', amount: 100, couponId: 'c1' },
    { orderId: 'o4', userId: 'u4', amount: 100, couponId: 'c1' },
  ];
  const run = () => {
    const clk = clock();
    const b = bookAt(clk);
    b.issue({ id: 'c1', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10 });
    const accepted = scenario.filter((s) => b.checkout(s).ok);
    for (const s of scenario) if (!accepted.some((a) => a.orderId === s.orderId)) b.pay({ orderId: s.orderId });
    for (const s of accepted) b.pay({ orderId: s.orderId });
    return { accepted: accepted.map((a) => a.orderId), count: b.redemptionCount(), states: b.events() };
  };
  const first = run();
  const second = run();
  assert.equal(first.count, second.count);
  assert.equal(first.count, 1);
  assert.deepEqual(first.accepted, second.accepted);
  assert.equal(first.states.length, second.states.length);
});

test('券锁不会比订单活得更久：锁到期的同时订单已关', () => {
  const clk = clock();
  const b = bookAt(clk);
  b.issue({ id: 'c1', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10 });
  b.checkout({ orderId: 'o1', userId: 'u1', amount: 100, couponId: 'c1' });
  clk.tick(DEFAULT_PAYMENT_TIMEOUT_MS + 1);
  b.sweepTimeouts();
  // 到期后不存在 locked 状态
  assert.equal(b.couponState('c1'), 'available');
  assert.equal(b.orderOf('o1').state, 'closed');
});

test('超时清扫不会误释放已被支付回调正常核销的券', () => {
  const clk = clock();
  const b = bookAt(clk);
  b.issue({ id: 'c1', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10 });
  b.checkout({ orderId: 'o1', userId: 'u1', amount: 100, couponId: 'c1' });
  clk.tick(10 * MIN);
  b.pay({ orderId: 'o1' }); // 提前支付
  clk.tick(DEFAULT_PAYMENT_TIMEOUT_MS); // 越过原支付超时
  b.sweepTimeouts();
  assert.equal(b.couponState('c1'), 'redeemed');
});

test('支付在锁到期后才到达：订单已关，不能把券算成核销', () => {
  const clk = clock();
  const b = bookAt(clk);
  b.issue({ id: 'c1', userId: 'u1', batchId: 'B1', type: 'reduce', value: 10 });
  b.checkout({ orderId: 'o1', userId: 'u1', amount: 100, couponId: 'c1' });
  clk.tick(DEFAULT_PAYMENT_TIMEOUT_MS);
  b.sweepTimeouts();
  const pay = b.pay({ orderId: 'o1' });
  assert.equal(pay.ok, false);
  assert.equal(pay.reason, 'illegal'); // closed 是终态，不再转 paid
  assert.equal(b.couponState('c1'), 'available');
  assert.equal(b.redemptionCount(), 0);
});
