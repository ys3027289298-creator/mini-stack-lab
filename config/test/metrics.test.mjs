import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createRegistry,
  CATALOG_SPECS,
  createIncidentEnvironments,
  buildExportReport,
} from '../src/index.mjs';
import {
  exposureFromDocs,
  dirtyExposure,
  cleanupDecision,
  riskSurface,
  monthlyRiskReport,
  isMonthlyDue,
  formatMonthlyReport,
} from '../src/governance-metrics.mjs';

const DAY_MS = 86400000;

test('exposureFromDocs 按分整数汇总并给出平均金额', () => {
  const result = exposureFromDocs([
    { docId: 1, amountCents: 10000 },
    { docId: 2, amountCents: 20000 },
  ]);
  assert.equal(result.count, 2);
  assert.equal(result.totalCents, 30000);
  assert.equal(result.totalYuan, 300);
  assert.equal(result.avgAmountCents, 15000);
  assert.equal(result.exposureCents, 30000);
  assert.equal(exposureFromDocs([]).totalCents, 0);
});

test('单据金额不是非负整数时就地报错', () => {
  assert.throws(() => exposureFromDocs([{ docId: 'x', amountCents: 1.5 }]), /amountCents/);
  assert.throws(() => exposureFromDocs([{ docId: 'x', amountCents: -1 }]), /amountCents/);
});

test('dirtyExposure 实现 单据数 × 平均金额，小数均值四舍五入到分', () => {
  const r = dirtyExposure({ count: 100, avgAmountCents: 2500 });
  assert.equal(r.exposureCents, 250000);
  assert.equal(r.exposureYuan, 2500);
  const rounded = dirtyExposure({ count: 3, avgAmountCents: 100.5 });
  assert.equal(rounded.exposureCents, 302);
});

test('dirtyExposure 拒绝非法输入', () => {
  assert.throws(() => dirtyExposure({ count: -1, avgAmountCents: 10 }), /count/);
  assert.throws(() => dirtyExposure({ count: 1.5, avgAmountCents: 10 }), /count/);
  assert.throws(() => dirtyExposure({ count: 10, avgAmountCents: -1 }), /avgAmountCents/);
  assert.throws(() => dirtyExposure({ count: 10 }), /avgAmountCents/);
});

test('cleanupDecision：已同步财务的脏单据必须回溯，金额超过重要性阈值标记 material', () => {
  const exposure = dirtyExposure({ count: 9380, avgAmountCents: 305146.85 });
  const decision = cleanupDecision(exposure, { materialityCents: 100000000 });
  assert.equal(decision.backfillRequired, true);
  assert.equal(decision.material, true);
  assert.equal(decision.count, 9380);
  assert.match(decision.reason, /indistinguishable/);

  const small = cleanupDecision(dirtyExposure({ count: 2, avgAmountCents: 100 }), {
    materialityCents: 100000000,
  });
  assert.equal(small.backfillRequired, true);
  assert.equal(small.material, false);

  const none = cleanupDecision(dirtyExposure({ count: 0, avgAmountCents: 0 }));
  assert.equal(none.backfillRequired, false);

  const notSynced = cleanupDecision(exposure, { financeSynced: false });
  assert.equal(notSynced.backfillRequired, false);
  assert.throws(() => cleanupDecision({}), /cleanupDecision/);
});

test('riskSurface 实现 总数 × 默认值占比', () => {
  const r = riskSurface({ totalKeys: 10, defaultedKeys: 3 });
  assert.equal(r.defaultRatio, 0.3);
  assert.equal(r.potentialRisk, 3);
  const incident = riskSurface({ totalKeys: 13, defaultedKeys: 11 });
  assert.equal(incident.defaultRatio, 0.8462);
  assert.equal(incident.potentialRisk, 11);
  assert.equal(riskSurface({ totalKeys: 0, defaultedKeys: 0 }).defaultRatio, 0);
  assert.throws(() => riskSurface({ totalKeys: 10, defaultedKeys: 11 }), /defaultedKeys/);
  assert.throws(() => riskSurface({ totalKeys: -1, defaultedKeys: 0 }), /totalKeys/);
});

test('monthlyRiskReport 汇总各环境默认值占比与舰队单元格', () => {
  const registry = createRegistry(CATALOG_SPECS);
  const report = buildExportReport({ envs: createIncidentEnvironments(), registry });
  const monthly = monthlyRiskReport({ registry, report, month: '2026-12' });
  assert.equal(monthly.month, '2026-12');
  assert.equal(monthly.totalKeys, 13);
  assert.equal(monthly.environmentCount, 4);
  const byEnv = Object.fromEntries(monthly.environments.map((e) => [e.envId, e]));
  assert.equal(byEnv.production.defaultedKeys, 0);
  assert.equal(byEnv.test.defaultedKeys, 4);
  assert.equal(byEnv.new_east.defaultedKeys, 11);
  assert.equal(byEnv.new_west.defaultedKeys, 11);
  assert.equal(monthly.fleet.defaultedCells, 26);
  assert.equal(monthly.fleet.totalCells, 52);
  assert.equal(monthly.fleet.defaultRatio, 0.5);
  assert.throws(() => monthlyRiskReport({ registry, report, month: '2026/12' }), /YYYY-MM/);
  assert.throws(() => monthlyRiskReport({ registry }), /export 报告/);
});

test('isMonthlyDue 按 30 天节奏判定，从未运行则到期', () => {
  const now = 1000 * DAY_MS;
  assert.equal(isMonthlyDue(undefined, now), true);
  assert.equal(isMonthlyDue(null, now), true);
  assert.equal(isMonthlyDue(now - 29 * DAY_MS, now), false);
  assert.equal(isMonthlyDue(now - 30 * DAY_MS, now), true);
  assert.equal(isMonthlyDue(now - 7 * DAY_MS, now, { intervalDays: 7 }), true);
  assert.throws(() => isMonthlyDue(0, 'not-a-time'), /nowMs/);
});

test('formatMonthlyReport 文本包含月份、各环境数字与十条阈值判据', () => {
  const registry = createRegistry(CATALOG_SPECS);
  const report = buildExportReport({ envs: createIncidentEnvironments(), registry });
  const text = formatMonthlyReport(monthlyRiskReport({ registry, report, month: '2026-12' }));
  assert.match(text, /配置风险月报 2026-12/);
  assert.match(text, /new_east: 默认值生效 11\/13/);
  assert.match(text, /舰队合计默认值单元格 26\/52/);
  assert.match(text, /差异超过 10 条/);
});
