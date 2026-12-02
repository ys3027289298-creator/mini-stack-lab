
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createRenewalSystem,
  replayBatchTwice,
  compareRenewalModels,
  modelSensitivityGrid,
  runRenewalStudy,
  RECONCILE_INTERVAL_MS,
  GRACE_WINDOW_MS,
  ATOMICITY_SCHEME,
  withinTolerance,
  toleranceRange,
  reconcileIntervalForAcceptableLoss,
  gracePeriodForChannelRedeemWindow,
  ACCEPTABLE_ENTITLEMENT_LOSS_MS,
  CHANNEL_REDEBIT_WINDOW_MS,
  DAY_MS,
} from '../src/renewal.mjs';

const T0 = Date.UTC(2026, 0, 1);
const AMOUNT = 19900;

function renewalBatch() {
  // 含一条批内重试（同一订单号+周期序号出现两次）
  return [
    { orderId: 'O-1001', periodSeq: 2, amount: AMOUNT, paidAt: T0 + 30 * DAY_MS },
    { orderId: 'O-1002', periodSeq: 3, amount: AMOUNT, paidAt: T0 + 60 * DAY_MS },
    { orderId: 'O-1001', periodSeq: 2, amount: AMOUNT, paidAt: T0 + 30 * DAY_MS },
    { orderId: 'O-1003', periodSeq: 4, amount: AMOUNT, paidAt: T0 + 90 * DAY_MS },
  ];
}

// 下单环节：按回调批次里出现的订单登记（同一订单号只登记一次，金额取下单金额）。
function registerBatch(sys, cbs) {
  for (const cb of cbs) sys.registerOrder({ orderId: cb.orderId, amount: cb.amount ?? AMOUNT });
}

test('三个结论的数值口径：对账 24h、宽限 3d，两成区间正确', () => {
  assert.equal(RECONCILE_INTERVAL_MS, 24 * 3600000);
  assert.equal(GRACE_WINDOW_MS, 3 * DAY_MS);
  assert.deepEqual(toleranceRange(RECONCILE_INTERVAL_MS), [69120000, 103680000]);
  assert.deepEqual(toleranceRange(GRACE_WINDOW_MS), [207360000, 311040000]);
  assert.ok(withinTolerance(86400000, 86400000));
  assert.ok(withinTolerance(72 * 3600000, 259200000)); // 72h 正是 3d
  assert.ok(!withinTolerance(48 * 3600000, 259200000)); // 48h 偏离 3d 超过两成
  assert.match(ATOMICITY_SCHEME.id, /outbox.*idempotent.*reconcile/);
  // 策略映射可执行：对账周期 = 可接受权益损失时长；宽限期 = 渠道补扣窗口
  assert.equal(reconcileIntervalForAcceptableLoss(ACCEPTABLE_ENTITLEMENT_LOSS_MS), RECONCILE_INTERVAL_MS);
  assert.equal(gracePeriodForChannelRedeemWindow(CHANNEL_REDEBIT_WINDOW_MS), GRACE_WINDOW_MS);
  assert.equal(reconcileIntervalForAcceptableLoss(0), null);
  assert.equal(gracePeriodForChannelRedeemWindow(NaN), null);
});

test('回调链路修复事故：扣款成功后到期时间确实往后推', () => {
  const sys = createRenewalSystem({ start: T0, cycle: 'month', amount: AMOUNT });
  sys.registerOrder({ orderId: 'O-1', amount: AMOUNT });
  const r = sys.handleCallback({ orderId: 'O-1', periodSeq: 2, amount: AMOUNT });
  assert.equal(r.ok, true);
  assert.equal(r.duplicated, false);
  assert.equal(sys.periodEnd(), Date.UTC(2026, 2, 1)); // 2026-03-01
  assert.equal(sys.subscription().state, 'active');
  assert.equal(sys.orders().find((o) => o.id === 'O-1').state, 'paid');
});

test('未登记订单的回调被拒（不允许回调自动建单）', () => {
  const sys = createRenewalSystem({ start: T0, cycle: 'month', amount: AMOUNT });
  const r = sys.handleCallback({ orderId: 'GHOST', periodSeq: 2, amount: AMOUNT });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unknown_order');
  assert.equal(sys.chargeCount(), 0);
});

test('同一批回调在同一系统重放两次：到期时间相同且无重复副作用', () => {
  const sys = createRenewalSystem({ start: T0, cycle: 'month', amount: AMOUNT });
  const batch = renewalBatch();
  registerBatch(sys, batch);
  const replay = replayBatchTwice(sys, batch);

  assert.equal(replay.equal, true);
  assert.deepEqual(replay.endAfterFirst, { default: Date.UTC(2026, 4, 1) }); // seq4 -> 2026-05-01
  assert.deepEqual(replay.endAfterSecond, { default: Date.UTC(2026, 4, 1) });
  // 第二次整批重放：4 条全部命中幂等（批内重试在首轮已去重，第二轮 4 条都是重复）
  assert.equal(replay.secondDuplicated, 4);
  assert.equal(replay.secondFailed, 0);
  // 只有 3 个不同 (订单号,周期序号) 键、3 笔扣款、3 个 outbox 事件
  assert.equal(sys.idempotencySize(), 3);
  assert.equal(sys.chargeCount(), 3);
  assert.equal(sys.outboxEvents().length, 3);
  assert.equal(sys.subscription().grants().length, 3);
  // 首轮结果里批内重试那条被识别为 duplicated
  assert.equal(replay.first.results.filter((r) => r.duplicated).length, 1);
});

test('同一批回调在两份全新系统各跑一遍（含乱序）：到期时间相同', () => {
  const batch = renewalBatch();
  const a = createRenewalSystem({ start: T0, cycle: 'month', amount: AMOUNT });
  const b = createRenewalSystem({ start: T0, cycle: 'month', amount: AMOUNT });
  registerBatch(a, batch);
  registerBatch(b, batch);
  a.processBatch(batch);
  const shuffled = [batch[3], batch[1], batch[0], batch[2]];
  b.processBatch(shuffled);
  assert.equal(a.periodEnd(), b.periodEnd());
  assert.equal(a.periodEnd(), Date.UTC(2026, 4, 1));
});

test('回调重试同一订单号+周期序号：返回相同到期时间，只扣/记一次', () => {
  const sys = createRenewalSystem({ start: T0, cycle: 'month', amount: AMOUNT });
  sys.registerOrder({ orderId: 'O-9', amount: AMOUNT });
  const cb = { orderId: 'O-9', periodSeq: 2, amount: AMOUNT };
  const r1 = sys.handleCallback(cb);
  const r2 = sys.handleCallback(cb);
  const r3 = sys.handleCallback({ ...cb, paidAt: T0 + 999 });
  assert.equal(r1.duplicated, false);
  assert.equal(r2.duplicated, true);
  assert.equal(r3.duplicated, true);
  assert.equal(r1.periodEnd, r2.periodEnd);
  assert.equal(r3.periodEnd, Date.UTC(2026, 2, 1));
  assert.equal(sys.chargeCount(), 1);
  assert.equal(sys.idempotencySize(), 1);
});

test('验签 / 金额不符被拒且不留任何状态', () => {
  const sys = createRenewalSystem({ start: T0, cycle: 'month', amount: AMOUNT });
  sys.registerOrder({ orderId: 'O-1', amount: AMOUNT });
  const badSign = sys.handleCallback({ orderId: 'O-1', periodSeq: 2, amount: AMOUNT, verifySign: () => false });
  assert.equal(badSign.ok, false);
  assert.equal(badSign.reason, 'bad_signature');
  const badAmount = sys.handleCallback({ orderId: 'O-1', periodSeq: 2, amount: 1 });
  assert.equal(badAmount.ok, false);
  assert.equal(badAmount.reason, 'amount_mismatch');
  // 两次被拒都没有产生扣款、幂等键或状态推进
  assert.equal(sys.chargeCount(), 0);
  assert.equal(sys.idempotencySize(), 0);
  assert.equal(sys.outboxEvents().length, 0);
  assert.equal(sys.periodEnd(), Date.UTC(2026, 1, 1));
  // 同一订单号用正确金额 + 通过验签重试，可以正常处理
  const ok = sys.handleCallback({ orderId: 'O-1', periodSeq: 2, amount: AMOUNT });
  assert.equal(ok.ok, true);
  assert.equal(sys.periodEnd(), Date.UTC(2026, 2, 1));
});

test('sync 模式授予失败时整事务回滚：无半扣款状态，修复后可重试成功', () => {
  const sys = createRenewalSystem({ start: T0, cycle: 'month', amount: AMOUNT });
  sys.registerOrder({ orderId: 'O-BAD', amount: AMOUNT });
  const sub = sys.subscription();
  const originalGrant = sub.grant.bind(sub);
  let failNext = true;
  sub.grant = (args) => {
    if (failNext) {
      // 模拟延期落库失败（且聚合已被部分改动），事务必须整体回滚
      originalGrant(args);
      throw new Error('entitlement_db_timeout');
    }
    return originalGrant(args);
  };

  const failed = sys.handleCallback({ orderId: 'O-BAD', periodSeq: 2, amount: AMOUNT });
  assert.equal(failed.ok, false);
  assert.equal(failed.rolledBack, true);
  assert.match(failed.reason, /entitlement_db_timeout/);
  // 回滚后：订单回到 created、幂等键与扣款记录不存在、outbox 为空、到期时间未动
  assert.equal(sys.orders().find((o) => o.id === 'O-BAD').state, 'created');
  assert.equal(sys.idempotencySize(), 0);
  assert.equal(sys.chargeCount(), 0);
  assert.equal(sys.outboxEvents().length, 0);
  assert.equal(sys.periodEnd(), Date.UTC(2026, 1, 1));

  // 下游恢复后渠道重试同一回调：干净处理成功（回滚恢复出的是未被包装的新聚合）
  failNext = false;
  const retry = sys.handleCallback({ orderId: 'O-BAD', periodSeq: 2, amount: AMOUNT });
  assert.equal(retry.ok, true);
  assert.equal(retry.duplicated, false);
  assert.equal(sys.orders().find((o) => o.id === 'O-BAD').state, 'paid');
  assert.equal(sys.periodEnd(), Date.UTC(2026, 2, 1));
  assert.equal(sys.chargeCount(), 1);
});

test('event 模式：回调只原子提交扣款+事件，消费者幂等延期', () => {
  const sys = createRenewalSystem({ start: T0, cycle: 'month', amount: AMOUNT });
  sys.registerOrder({ orderId: 'O-E1', amount: AMOUNT });
  const accepted = sys.handleCallbackEvent({ orderId: 'O-E1', periodSeq: 2, amount: AMOUNT });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.mode, 'outbox');
  // 中间不一致窗口：钱已扣、事件已记，但到期时间还没推
  assert.equal(sys.periodEnd(), Date.UTC(2026, 1, 1));
  assert.equal(sys.chargeCount(), 1);
  assert.equal(sys.outboxEvents()[0].status, 'pending');

  const drained = sys.drainOutbox();
  assert.equal(drained.applied, 1);
  assert.equal(sys.periodEnd(), Date.UTC(2026, 2, 1));
  assert.equal(sys.outboxEvents()[0].status, 'applied');

  // 消费者重跑 / 事件重投：不重复延期
  const again = sys.drainOutbox();
  assert.equal(again.applied, 0);
  assert.equal(sys.periodEnd(), Date.UTC(2026, 2, 1));
});

test('对账兜底：模拟事故（扣款已记、延期缺失），周期比对发现并补授收敛', () => {
  const sys = createRenewalSystem({ start: T0, cycle: 'month', amount: AMOUNT });
  registerBatch(sys, [
    { orderId: 'O-1', periodSeq: 1, amount: AMOUNT },
    { orderId: 'O-2', periodSeq: 2, amount: AMOUNT },
    { orderId: 'O-3', periodSeq: 3, amount: AMOUNT },
  ]);
  sys.handleCallback({ orderId: 'O-1', periodSeq: 1, amount: AMOUNT });
  sys.handleCallback({ orderId: 'O-2', periodSeq: 2, amount: AMOUNT });
  // 直接构造「扣款有、延期无」的第三个周期：用 event 模式只记账不 drain（复刻线上漏延期）
  sys.handleCallbackEvent({ orderId: 'O-3', periodSeq: 3, amount: AMOUNT });

  const report = sys.reconcile();
  assert.equal(report.counts.mismatched, 1);
  assert.equal(report.diffs[0].type, 'missing_grant');
  assert.equal(report.diffs[0].periodSeq, 3);
  assert.equal(sys.periodEnd(), Date.UTC(2026, 2, 1)); // 补授前停在 seq2 的 3 月 1 日

  const cycle = sys.runReconciliationCycle();
  assert.equal(cycle.repair.repaired, 1);
  assert.equal(cycle.afterDiffs.filter((d) => d.type === 'missing_grant').length, 0);
  assert.equal(sys.periodEnd(), Date.UTC(2026, 3, 1)); // 补授 seq3 -> 2026-04-01

  // 再跑一个周期：无差异
  const second = sys.runReconciliationCycle();
  assert.equal(second.repair.repaired, 0);
  assert.deepEqual(second.afterDiffs, []);
});

test('对账能识别同一周期重复扣款并保留给退款核查', () => {
  const sys = createRenewalSystem({ start: T0, cycle: 'month', amount: AMOUNT });
  registerBatch(sys, [
    { orderId: 'O-AUTO', periodSeq: 2, amount: AMOUNT },
    { orderId: 'O-MANUAL', periodSeq: 2, amount: AMOUNT },
  ]);
  sys.handleCallback({ orderId: 'O-AUTO', periodSeq: 2, amount: AMOUNT });
  sys.handleCallback({ orderId: 'O-MANUAL', periodSeq: 2, amount: AMOUNT }); // 不同订单同周期
  const cycle = sys.runReconciliationCycle();
  assert.equal(cycle.afterDiffs.some((d) => d.type === 'duplicate_period_charge'), true);
  // 到期时间只到 seq2 锚点，没有被重复推进
  assert.equal(sys.periodEnd(), Date.UTC(2026, 2, 1));
});

test('多订阅按 subscriptionId 隔离，批处理各自得到正确到期时间', () => {
  const sys = createRenewalSystem({ start: T0, cycle: 'month', amount: AMOUNT });
  registerBatch(sys, [
    { subscriptionId: 'U1', orderId: 'a1', periodSeq: 2, amount: AMOUNT },
    { subscriptionId: 'U2', orderId: 'b1', periodSeq: 5, amount: AMOUNT },
  ]);
  sys.processBatch([
    { subscriptionId: 'U1', orderId: 'a1', periodSeq: 2, amount: AMOUNT },
    { subscriptionId: 'U2', orderId: 'b1', periodSeq: 5, amount: AMOUNT },
  ]);
  assert.equal(sys.periodEnd('U1'), Date.UTC(2026, 2, 1)); // seq2 -> 2026-03-01
  // seq5：从 1 月起链式 5 个周期 -> 2026-06-01（Date.UTC 月份 0 基，5 = 6 月）
  assert.equal(sys.periodEnd('U2'), Date.UTC(2026, 5, 1));
});

test('宽限期与渠道补扣窗口对齐：失败后进 grace，窗口内补扣可恢复', () => {
  const sys = createRenewalSystem({ start: T0, cycle: 'month', amount: AMOUNT });
  sys.registerOrder({ orderId: 'O-RETRY', amount: AMOUNT });
  const sub = sys.subscription();
  const fail = sub.failPayment(T0 + 31 * DAY_MS); // 到期日（1 月 31 天）当天失败
  assert.equal(fail.ok, true);
  assert.equal(fail.graceMs, GRACE_WINDOW_MS);
  // 补扣窗口内（第 2 天）回调成功
  const recover = sys.handleCallback({ orderId: 'O-RETRY', periodSeq: 2, amount: AMOUNT, paidAt: T0 + 33 * DAY_MS });
  assert.equal(recover.ok, true);
  assert.equal(sub.state, 'active');
  assert.equal(sub.periodEnd, Date.UTC(2026, 2, 1));
});

test('两种续费模型对比：固定种子可复现，自动扣款成功率更高、流失率更低', () => {
  const r1 = compareRenewalModels();
  const r2 = compareRenewalModels();
  assert.deepEqual(r1.auto, r2.auto);
  assert.deepEqual(r1.manual, r2.manual);
  assert.equal(r1.chosen, 'auto_debit');
  assert.equal(r1.autoDominates, true);
  assert.ok(r1.auto.renewalSuccessRate > r1.manual.renewalSuccessRate);
  assert.ok(r1.auto.churnRate < r1.manual.churnRate);
  // 自动扣款首次失败率确实高（题面说的「失败率高」），但重试+宽限挽回后整体成功率高
  assert.ok(r1.auto.firstAttemptFailureRate > 0.1);
  assert.ok(r1.auto.renewalSuccessRate > 0.95);
  assert.ok(r1.manual.renewalSuccessRate < 0.85);
  // 实现的模拟结果与解析期望接近（抽样误差内）
  assert.ok(Math.abs(r1.auto.renewalSuccessRate - r1.auto.expected.success) < 0.01);
  assert.ok(Math.abs(r1.manual.renewalSuccessRate - r1.manual.expected.success) < 0.01);
});

test('敏感性网格：关键假设区间内排序始终是自动扣款优先', () => {
  const grid = modelSensitivityGrid();
  assert.equal(grid.length, 16);
  assert.ok(grid.every((g) => g.rankingStable));
  const study = runRenewalStudy();
  assert.equal(study.sensitivityAllAuto, true);
  assert.equal(study.policy.reconcileIntervalMs, RECONCILE_INTERVAL_MS);
  assert.equal(study.policy.gracePeriodMs, GRACE_WINDOW_MS);
});
