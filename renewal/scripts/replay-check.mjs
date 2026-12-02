#!/usr/bin/env node
// 续费链路自检与证据输出：
//   1. 同一批回调重放两次（同一系统 / 两份全新系统 + 乱序）到期时间必须相同；
//   2. 事故场景（扣款有、延期缺）由周期对账发现并补授收敛；
//   3. 输出三个结论数值与两种续费模型的模拟结果（供 artifacts 答案引用）。
// 用法：node renewal/scripts/replay-check.mjs
import {
  createRenewalSystem,
  replayBatchTwice,
  runRenewalStudy,
  withinTolerance,
  RECONCILE_INTERVAL_MS,
  GRACE_WINDOW_MS,
} from '../src/renewal.mjs';

const DAY = 86400000;
const T0 = Date.UTC(2026, 0, 1);
const AMOUNT = 19900;
let failures = 0;
const check = (name, cond, extra) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? `  ${extra}` : ''}`);
  if (!cond) failures += 1;
};

function batch() {
  return [
    { orderId: 'O-1001', periodSeq: 2, amount: AMOUNT, paidAt: T0 + 30 * DAY },
    { orderId: 'O-1002', periodSeq: 3, amount: AMOUNT, paidAt: T0 + 60 * DAY },
    { orderId: 'O-1001', periodSeq: 2, amount: AMOUNT, paidAt: T0 + 30 * DAY },
    { orderId: 'O-1003', periodSeq: 4, amount: AMOUNT, paidAt: T0 + 90 * DAY },
  ];
}

function registerBatch(sys, cbs) {
  for (const cb of cbs) sys.registerOrder({ orderId: cb.orderId, amount: cb.amount ?? AMOUNT });
}

// —— 1. 重放一致性 ——
const batchA = batch();
const sys = createRenewalSystem({ start: T0, cycle: 'month', amount: AMOUNT });
registerBatch(sys, batchA);
const replay = replayBatchTwice(sys, batchA);
check('同一系统重放两批到期时间相同', replay.equal, JSON.stringify(replay.endAfterSecond));
check('重放第二批全部幂等命中', replay.secondDuplicated === 4, `duplicated=${replay.secondDuplicated}`);
check('只产生 3 个唯一幂等键/3 笔扣款', sys.idempotencySize() === 3 && sys.chargeCount() === 3);

const batchB = batch();
const freshA = createRenewalSystem({ start: T0, cycle: 'month', amount: AMOUNT });
registerBatch(freshA, batchB);
freshA.processBatch(batchB);
const freshB = createRenewalSystem({ start: T0, cycle: 'month', amount: AMOUNT });
registerBatch(freshB, [...batchB].reverse());
freshB.processBatch([...batchB].reverse());
check('两份全新系统（含逆序）到期时间相同', freshA.periodEnd() === freshB.periodEnd(),
  `${new Date(freshA.periodEnd()).toISOString()} vs ${new Date(freshB.periodEnd()).toISOString()}`);
check('最终到期为第 4 周期末 2026-05-01', freshA.periodEnd() === Date.UTC(2026, 4, 1));

// —— 2. 事故 + 对账兜底 ——
const incident = createRenewalSystem({ start: T0, cycle: 'month', amount: AMOUNT });
registerBatch(incident, [
  { orderId: 'O-1', periodSeq: 1, amount: AMOUNT },
  { orderId: 'O-2', periodSeq: 2, amount: AMOUNT },
  { orderId: 'O-3', periodSeq: 3, amount: AMOUNT },
]);
incident.handleCallback({ orderId: 'O-1', periodSeq: 1, amount: AMOUNT });
incident.handleCallback({ orderId: 'O-2', periodSeq: 2, amount: AMOUNT });
incident.handleCallbackEvent({ orderId: 'O-3', periodSeq: 3, amount: AMOUNT }); // 漏延期
const before = incident.reconcile();
check('对账发现 1 个 missing_grant', before.counts.mismatched === 1, JSON.stringify(before.diffs));
const cycle = incident.runReconciliationCycle();
check('对账补授后差异收敛', cycle.repair.repaired === 1 && cycle.afterDiffs.length === 0);
check('补授后到期推进到 2026-04-01', incident.periodEnd() === Date.UTC(2026, 3, 1));

// —— 3. 三个结论 + 模型研究 ——
const study = runRenewalStudy();
console.log('\n=== policy ===');
console.log(JSON.stringify(study.policy, null, 2));
check('对账周期 24h 且在两成口径内（参考 24h）', withinTolerance(RECONCILE_INTERVAL_MS, 86400000));
check('宽限期 3d 且在两成口径内（参考 72h）', withinTolerance(GRACE_WINDOW_MS, 259200000));

console.log('\n=== model comparison (baseline, seeded) ===');
console.log(JSON.stringify({
  auto: {
    firstAttemptSuccessRate: study.baseline.auto.firstAttemptSuccessRate,
    firstAttemptFailureRate: study.baseline.auto.firstAttemptFailureRate,
    renewalSuccessRate: study.baseline.auto.renewalSuccessRate,
    churnRate: study.baseline.auto.churnRate,
    expected: study.baseline.auto.expected,
    renewed: study.baseline.auto.renewed,
  },
  manual: {
    renewalSuccessRate: study.baseline.manual.renewalSuccessRate,
    churnRate: study.baseline.manual.churnRate,
    expected: study.baseline.manual.expected,
    renewed: study.baseline.manual.renewed,
  },
  ranking: study.baseline.ranking,
  chosen: study.baseline.chosen,
  sensitivityAllAuto: study.sensitivityAllAuto,
}, null, 2));

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
