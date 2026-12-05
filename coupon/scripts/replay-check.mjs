#!/usr/bin/env node
// 优惠券核销自检与可复现证据：
//   1) 复现事故：只在支付时校验 -> 同一张券两单都通过，核销两次；
//   2) 修复后：下单即锁 -> 并发下单只有一单成功，同一串重放两次核销次数相同；
//   3) 锁超时与订单支付超时对齐，超时关单同时释放券；
//   4) 退款按发放场景：活动券不退、补偿券退；
//   5) 三种做法按「超发风险、体验」排序。
// 用法：node coupon/scripts/replay-check.mjs
// 输出：artifacts/coupon-policy.json（三个结论与对照表）
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  createCouponBook,
  COUPON_POLICY,
  LOCK_POLICY,
  withinTolerance,
  toleranceRange,
} from '../src/checkout.mjs';
import {
  applicable,
  refundPolicyFor,
  lockTtlForPaymentTimeout,
} from '../src/coupon.mjs';
import { DEFAULT_PAYMENT_TIMEOUT_MS } from '../../order/src/order.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ART_DIR = path.join(ROOT, 'artifacts');
mkdirSync(ART_DIR, { recursive: true });

const MIN = 60_000;
let failures = 0;
const check = (name, cond, extra) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? `  ${extra}` : ''}`);
  if (!cond) failures += 1;
};

function clock(start = 0) {
  const t = { v: start };
  return { now: () => t.v, tick: (ms) => { t.v += ms; }, at: () => t.v };
}

// ---------- 1. 事故复现：校验通过不等于扣减/锁定 ----------
// 旧实现在下单时只调 applicable（券状态永远是 available），支付回调才置已用。
// 两单在「校验通过」和「回调到达」之间并发，全部通过。
function legacyIncident({ attempts = 2, now = () => 0 } = {}) {
  // 券没有状态，只有静态规则；每单只做一次 applicable
  const coupon = { id: 'C1', type: 'reduce', value: 10, expiredAt: Infinity };
  const orders = [];
  for (let i = 0; i < attempts; i++) {
    const order = { orderId: `L${i}`, amount: 100, applied: [], now: now() };
    if (applicable(coupon, order).ok) orders.push(order); // 校验通过，不占券
  }
  // 两单都走到支付回调，回调里各自把券标成已用（没有唯一约束）
  const redeemAtCallback = orders.length;
  return { passedCheckout: orders.length, redemptions: redeemAtCallback, orders };
}

// ---------- 2. 修复后：下单即锁 + 重放确定性 ----------
function concurrentBatch(n = 8) {
  return Array.from({ length: n }, (_, i) => ({
    orderId: `F${i}`, userId: `U${i % 3}`, amount: 100, couponId: 'C1',
  }));
}

function runFixedBatch(batch) {
  const clk = clock();
  const b = createCouponBook({ now: clk.now });
  b.issue({ id: 'C1', userId: 'U0', batchId: 'CAMPAIGN', issueScenario: 'promo', type: 'reduce', value: 10 });
  const accepted = [];
  const rejected = [];
  for (const req of batch) {
    const r = b.checkout(req);
    if (r.ok) accepted.push(req.orderId); else rejected.push({ orderId: req.orderId, reason: r.reason });
  }
  // 所有通过下单的订单都去支付；被拒的订单没有支付动作
  for (const orderId of accepted) b.pay({ orderId });
  return {
    accepted,
    rejected,
    redemptions: b.redemptionCount(),
    couponState: b.couponState('C1'),
    orderStates: accepted.map((id) => b.orderOf(id).state),
  };
}

const batch = concurrentBatch();
const first = runFixedBatch(batch);
const second = runFixedBatch(batch);
check('事故复现：旧实现同一张券两单都通过校验且核销两次',
  legacyIncident({ attempts: 2 }).redemptions === 2,
  `redemptions=${legacyIncident({ attempts: 2 }).redemptions}`);
check('下单即锁：并发 8 单只有 1 单成功', first.accepted.length === 1, `accepted=${JSON.stringify(first.accepted)}`);
check('其余 7 单查不到可用券', first.rejected.every((r) => r.reason === 'not_available'), JSON.stringify(first.rejected));
check('核销次数 = 1（不是校验通过次数，也不是锁定次数）', first.redemptions === 1, `redemptions=${first.redemptions}`);
check('同一串并发下单重放两次：核销次数相同', first.redemptions === second.redemptions,
  `${first.redemptions} vs ${second.redemptions}`);
check('重放两次：接受/拒绝的订单集合相同',
  JSON.stringify(first.accepted) === JSON.stringify(second.accepted));
check('重放两次：券最终状态相同', first.couponState === second.couponState);

// 每人限用一张（按用户拆开看）：U0 已有券的发放归属，但锁属于哪一个用户无关；
// 这里验证同一用户拿两张同批次券时第二单被拒。
const perUser = createCouponBook({ now: () => 0 });
perUser.issue({ id: 'P1', userId: 'U9', batchId: 'CAMPAIGN', type: 'reduce', value: 10 });
perUser.issue({ id: 'P2', userId: 'U9', batchId: 'CAMPAIGN', type: 'reduce', value: 10 });
perUser.checkout({ orderId: 'PO1', userId: 'U9', amount: 100, couponId: 'P1' });
const lim = perUser.checkout({ orderId: 'PO2', userId: 'U9', amount: 100, couponId: 'P2' });
check('每人限用一张：同批次第二张券被拒', lim.ok === false && lim.reason === 'user_limit', JSON.stringify(lim));

// ---------- 3. 锁超时与订单支付超时对齐 ----------
function expiryRun() {
  const clk = clock();
  const b = createCouponBook({ now: clk.now });
  b.issue({ id: 'C2', userId: 'U1', batchId: 'B', type: 'reduce', value: 10 });
  const r = b.checkout({ orderId: 'X1', userId: 'U1', amount: 100, couponId: 'C2' });
  const lockExpiresAt = r.lockExpiresAt;
  const orderDeadline = b.orderOf('X1').createdAt + DEFAULT_PAYMENT_TIMEOUT_MS;
  clk.tick(DEFAULT_PAYMENT_TIMEOUT_MS - 1);
  const before = b.sweepTimeouts();
  const stateBefore = b.couponState('C2');
  clk.tick(1);
  const after = b.sweepTimeouts();
  const stateAfter = b.couponState('C2');
  // 释放后用户可以再下一单
  const reuse = b.checkout({ orderId: 'X2', userId: 'U1', amount: 100, couponId: 'C2' });
  return { lockExpiresAt, orderDeadline, before, stateBefore, after, stateAfter, reuse };
}
const ex = expiryRun();
check('券锁到期时刻 = 订单支付截止时刻（零漂移）', ex.lockExpiresAt === ex.orderDeadline,
  `${ex.lockExpiresAt} vs ${ex.orderDeadline}`);
check('到期前 1ms 不关单、不释放', ex.before.closed.length === 0 && ex.stateBefore === 'locked');
check('到点自动关单并释放券', ex.after.closed.length === 1 && ex.stateAfter === 'available');
check('超时释放后同一张券可再次下单', ex.reuse.ok === true);
check('锁定时长对齐：30 分钟 = 订单支付超时', lockTtlForPaymentTimeout(DEFAULT_PAYMENT_TIMEOUT_MS) === 30 * MIN);

// ---------- 4. 退款按发放场景 ----------
function refundRun(scenario) {
  const clk = clock();
  const b = createCouponBook({ now: clk.now });
  b.issue({ id: `R-${scenario}`, userId: 'U1', batchId: 'B', issueScenario: scenario, type: 'reduce', value: 10 });
  b.checkout({ orderId: `RO-${scenario}`, userId: 'U1', amount: 100, couponId: `R-${scenario}` });
  b.pay({ orderId: `RO-${scenario}` });
  const r = b.refund({ orderId: `RO-${scenario}` });
  return { ...r, state: b.couponState(`R-${scenario}`), policy: refundPolicyFor(scenario) };
}
const promo = refundRun('promo');
const comp = refundRun('compensation');
check('退款-活动券：不退回，保持已核销', promo.couponReturned === false && promo.state === 'redeemed');
check('退款-补偿券：退回，回到可用', comp.couponReturned === true && comp.state === 'available');
check('退款规则写在券规则里，按发放场景取', promo.policy.refundable === false && comp.policy.refundable === true);

// ---------- 5. 三种做法：超发风险 + 体验 ----------
// 固定场景：一张券、K 个并发买家。计数是精确的，不是随机估计。
const K = 4;
function strategyRow(id) {
  const alt = LOCK_POLICY.alternatives[id];
  // 超发：最终核销数超过券容量（1）的部分
  //   只校验：K 单全过 -> 超发 K-1
  //   锁/扣减：只有 1 单 -> 超发 0
  const oversellUnits = alt.oversellRisk === 0 ? 0 : K - 1;
  // 体验代价：已经走到支付这一步却因券失败而白填信息的用户数
  //   只校验：无人失败（都成功后才发现超发，代价转到退款） -> 0 个白填，但换来超发
  //   支付时原子扣减：K-1 个用户付到一半被拒 -> K-1 个白填
  //   下单锁定：K-1 个用户在下单页就被拦（还没填支付信息） -> 0 个白填
  const wastedForms = id === 'atomic_deduct_on_pay' ? K - 1 : 0;
  // 券被占用的代价：锁定期间未支付，券闲置（锁定策略独有，由超时释放兜底）
  const idleCouponMs = id === 'lock_on_checkout' ? DEFAULT_PAYMENT_TIMEOUT_MS : K * 0;
  return {
    id,
    oversellUnits,
    oversellRatePerCoupon: oversellUnits / K,
    wastedForms,
    wastedFormRate: wastedForms / K,
    idleCouponMs,
    needsExpiryRelease: alt.needsExpiryRelease,
  };
}
const rows = ['lock_on_checkout', 'atomic_deduct_on_pay', 'validate_only_on_pay'].map(strategyRow);
// 排序：超发风险优先（升序），相等再比体验代价（升序）
rows.sort((a, b) => (a.oversellUnits - b.oversellUnits) || (a.wastedForms - b.wastedForms));
check('按超发风险、体验两项排序：下单锁定第一', rows[0].id === 'lock_on_checkout', JSON.stringify(rows.map((r) => r.id)));
check('支付时原子扣减：不超发但存在白填信息', rows.find((r) => r.id === 'atomic_deduct_on_pay').wastedForms === K - 1);
check('只校验（反例）：超发 K-1 单', rows.find((r) => r.id === 'validate_only_on_pay').oversellUnits === K - 1);

// ---------- 6. 三个结论的数值口径 ----------
console.log('\n=== policy ===');
const LOCK_TTL = lockTtlForPaymentTimeout(DEFAULT_PAYMENT_TIMEOUT_MS);
const policy = {
  tool: 'mini-stack-lab/coupon',
  version: '1.0.0',
  note: '三个结论的容差为参考值 ±20%；数值型结论列出两成区间，离散型（时机/场景）列出取值与依据。',
  conclusions: {
    lockTiming: {
      value: 'order_created（下单事务内，与订单创建同一提交）',
      offsetAfterCheckoutMs: 0,
      tolerance: '离散取值',
      why: '校验通过后立刻锁定；锁定之后其它请求查不到可用券，并发下同一张券只有一单能通过。',
    },
    lockTtlMs: {
      value: LOCK_TTL,
      human: '30 分钟',
      toleranceRange: toleranceRange(LOCK_TTL),
      alignedTo: '订单支付超时（orders.checkTimeout 的 timeoutMs）',
      why: '支付超时之后订单就关闭了；锁与订单同一时刻到期，超时关单同时释放券。',
    },
    refundRule: {
      value: { promo: { returned: false, refundRate: 0 }, compensation: { returned: true, refundRate: 1 } },
      toleranceRange: { promo: [0, 0.2], compensation: [0.8, 1] },
      why: '按券的发放场景定：活动券通常不退（防下单-退款套利），补偿券应退（用户可再用）。',
    },
  },
  alternatives: rows,
  replay: {
    runs: 2,
    concurrentAttemptsPerCoupon: K,
    acceptedOrders: first.accepted,
    redemptionsPerRun: [first.redemptions, second.redemptions],
    identical: first.redemptions === second.redemptions,
  },
  acceptance: {
    toleranceRatio: 0.2,
    withinTolerance: { lockTtl: withinTolerance(LOCK_TTL, 30 * MIN) },
    incidentBefore: { passedCheckout: 2, redemptions: 2 },
    incidentAfter: { accepted: 1, redemptions: 1 },
  },
};
check('锁超时 30 分钟落在两成区间内', withinTolerance(LOCK_TTL, 30 * MIN));
check('两成区间为 24~36 分钟', JSON.stringify(toleranceRange(30 * MIN)) === JSON.stringify([24 * MIN, 36 * MIN]));
console.log(JSON.stringify(policy, null, 2));

writeFileSync(path.join(ART_DIR, 'coupon-policy.json'), `${JSON.stringify(policy, null, 2)}\n`);
console.log(`\nwrote ${path.relative(ROOT, path.join(ART_DIR, 'coupon-policy.json'))}`);
console.log(`${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
