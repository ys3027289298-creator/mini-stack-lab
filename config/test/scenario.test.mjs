import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createRegistry,
  CATALOG_SPECS,
  createLegacyCatalogSpecs,
  createIncidentEnvironments,
  createDocGenerator,
  NEW_ENV_DOC_COUNTS,
  naiveEffectiveValues,
  buildExportReport,
  replayEffective,
  maintenanceScan,
  checkNewEnvironment,
  propagationReport,
  createConfigExportApi,
  exposureFromDocs,
  cleanupDecision,
  monthlyRiskReport,
  runBatch,
  exportFinanceRows,
  detectBypassFromFinanceRows,
} from '../src/index.mjs';

const envs = createIncidentEnvironments();
const generator = createDocGenerator();
const eastDocs = generator('new_east', NEW_ENV_DOC_COUNTS.new_east);
const westDocs = generator('new_west', NEW_ENV_DOC_COUNTS.new_west);
const docs = [...eastDocs, ...westDocs];

test('事故复现：旧默认 false 下两个新环境三个月 9380 单全部绕过审批', () => {
  const legacyRegistry = createRegistry(createLegacyCatalogSpecs());
  const audit = legacyRegistry.auditDefaults();
  assert.equal(audit.compliant, false);
  assert.equal(audit.violations[0].key, 'reimburse.approvalRequired');

  // 当时的加载方式：环境没配就取代码里的字面默认，没有策略层。
  const legacyValues = naiveEffectiveValues(envs, createLegacyCatalogSpecs());
  const eastBatch = runBatch(eastDocs, legacyValues.new_east);
  const westBatch = runBatch(westDocs, legacyValues.new_west);
  assert.equal(eastBatch.bypassed, NEW_ENV_DOC_COUNTS.new_east);
  assert.equal(westBatch.bypassed, NEW_ENV_DOC_COUNTS.new_west);
  assert.equal(eastBatch.pending + westBatch.pending, 0);

  const totalBypassed = eastBatch.bypassed + westBatch.bypassed;
  assert.equal(totalBypassed, 9380);

  // 数据同步进财务系统，行数与金额规模。
  const rows = [...exportFinanceRows(eastDocs, eastBatch), ...exportFinanceRows(westDocs, westBatch)];
  assert.equal(rows.length, 9380);
  const detection = detectBypassFromFinanceRows(rows);
  assert.equal(detection.detectable, false);

  // 影响面估算：单据数 × 平均金额（这里直接按单据精确汇总），决定回溯。
  const exposure = exposureFromDocs(docs);
  assert.equal(exposure.count, 9380);
  assert.equal(exposure.exposureCents, docs.reduce((sum, d) => sum + d.amountCents, 0));
  assert.ok(exposure.exposureCents > 2_000_000_000, '影响面应超过 2000 万元（按分计）');
  const decision = cleanupDecision(exposure, { materialityCents: 100_000_000 });
  assert.equal(decision.backfillRequired, true);
  assert.equal(decision.material, true);

  // 当时若有生效值导出，朴素解析结果会立刻暴露关键差异：生产开着、两个新环境关着。
  assert.equal(legacyValues.production['reimburse.approvalRequired'], true);
  assert.equal(legacyValues.new_east['reimburse.approvalRequired'], false);
  assert.equal(legacyValues.new_west['reimburse.approvalRequired'], false);

  // 广度阈值（10 条）在这个事故上不会报警：朴素世界生产与新环境也只有 5 个键不同；
  // 抓住事故的是默认值规范审计与关键键核对，两道控制互补。
  const oldDiffCount = Object.keys(legacyValues.production).filter(
    (key) => legacyValues.production[key] !== legacyValues.new_east[key],
  ).length;
  assert.ok(oldDiffCount <= 10);
});

test('修复闭环：合规默认 + 策略加载后，同一批单据全部进入审批', async () => {
  const registry = createRegistry(CATALOG_SPECS);
  assert.doesNotThrow(() => registry.assertCompliant());

  const report = buildExportReport({ envs, registry });
  assert.equal(replayEffective({ envs, registry }, 3).stable, true);
  assert.equal(maintenanceScan(report).ok, true);

  const eastEnv = report.environments.find((e) => e.envId === 'new_east');
  const westEnv = report.environments.find((e) => e.envId === 'new_west');
  const eastCfg = Object.fromEntries(eastEnv.entries.map((e) => [e.key, e.value]));
  const westCfg = Object.fromEntries(westEnv.entries.map((e) => [e.key, e.value]));
  assert.equal(eastCfg['reimburse.approvalRequired'], true);
  assert.equal(westCfg['reimburse.approvalRequired'], true);
  assert.equal(eastEnv.entries.find((e) => e.key === 'reimburse.approvalRequired').source, 'default');

  const eastBatch = runBatch(eastDocs, eastCfg);
  const westBatch = runBatch(westDocs, westCfg);
  assert.equal(eastBatch.pending, NEW_ENV_DOC_COUNTS.new_east);
  assert.equal(westBatch.pending, NEW_ENV_DOC_COUNTS.new_west);
  assert.equal(eastBatch.bypassed + westBatch.bypassed, 0);

  // 待审批单据不会作为已批准费用进入财务同步，泄漏路径在消费层关闭。
  assert.equal(exportFinanceRows(eastDocs, eastBatch).length, 0);
  assert.equal(exportFinanceRows(westDocs, westBatch).length, 0);

  // 新环境上线核对：安全默认被列出，无法判定的旧通道进人工队列。
  const onboard = checkNewEnvironment(report, 'new_east');
  assert.equal(onboard.blockingReview, true);
  assert.deepEqual(onboard.manualReviewQueue.map((s) => s.key), ['reimburse.legacyDirectPay']);

  // 月报算式跑通并留档。
  const monthly = monthlyRiskReport({ registry, report, month: '2026-12' });
  assert.equal(monthly.fleet.defaultedCells, 26);

  // 导出接口（异步读取器形态）给出按环境分组的完整值。
  const api = createConfigExportApi({ registry, loadEnvironments: async () => envs });
  const grouped = await api.exportGrouped();
  assert.equal(grouped.environments.length, 4);
  const csv = await api.exportCsv();
  assert.match(csv, /reimburse\.approvalRequired,true,default/);
});

test('继承场景：显式继承减少重复配置，但父环境误配会被传播报告捕获', () => {
  const registry = createRegistry(CATALOG_SPECS);

  // 正常：新环境显式继承测试环境。
  const healthyEnvs = [...envs, { id: 'child_of_test', extends: 'test', values: {} }];
  const healthyReport = buildExportReport({ envs: healthyEnvs, registry });
  const healthyProp = propagationReport({ envs: healthyEnvs, report: healthyReport, registry });
  const childApproval = healthyReport.environments
    .find((e) => e.envId === 'child_of_test')
    .entries.find((e) => e.key === 'reimburse.approvalRequired');
  assert.equal(childApproval.source, 'inherited');
  assert.equal(childApproval.sourceEnv, 'test');
  assert.equal(childApproval.value, true);
  assert.equal(healthyProp.risky.length, 0);

  // 风险：测试类父环境把审批关了，子环境显式继承，误配传播且可被标记。
  const riskyEnvs = [
    ...envs,
    { id: 'bad_parent', extends: null, values: { 'reimburse.approvalRequired': false } },
    { id: 'bad_child', extends: 'bad_parent', values: {} },
  ];
  const riskyReport = buildExportReport({ envs: riskyEnvs, registry });
  const riskyProp = propagationReport({ envs: riskyEnvs, report: riskyReport, registry });
  assert.equal(riskyProp.risky.length, 1);
  assert.equal(riskyProp.risky[0].envId, 'bad_child');
  assert.equal(riskyProp.risky[0].value, false);

  // 没有声明继承的环境，即使 id 带同样前缀也拿不到父环境配置。
  const independent = buildExportReport({
    envs: [
      { id: 'test', values: { 'reimburse.approvalRequired': true } },
      { id: 'test-clone', values: {} },
    ],
    registry,
  });
  const clone = independent.environments.find((e) => e.envId === 'test-clone');
  const approvalEntry = clone.entries.find((e) => e.key === 'reimburse.approvalRequired');
  assert.equal(approvalEntry.source, 'default');
  assert.equal(approvalEntry.value, true);
});
