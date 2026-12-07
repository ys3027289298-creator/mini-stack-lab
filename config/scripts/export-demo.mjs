// 端到端演示：用事故固定数据跑一遍「旧默认值复现 → 规范审计 → 修复后导出/核对/月报」。
// 运行：node config/scripts/export-demo.mjs
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  createRegistry,
  CATALOG_SPECS,
  createLegacyCatalogSpecs,
  createIncidentEnvironments,
  createDocGenerator,
  NEW_ENV_DOC_COUNTS,
  naiveEffectiveValues,
  buildExportReport,
  createConfigExportApi,
  maintenanceScan,
  checkNewEnvironment,
  propagationReport,
  replayEffective,
  exposureFromDocs,
  cleanupDecision,
  monthlyRiskReport,
  formatMonthlyReport,
  runBatch,
  exportFinanceRows,
  detectBypassFromFinanceRows,
} from '../src/index.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const pin = JSON.parse(readFileSync(join(here, '..', 'defaults.pin.json'), 'utf8'));

const envs = createIncidentEnvironments();
const generator = createDocGenerator();
const eastDocs = generator('new_east', NEW_ENV_DOC_COUNTS.new_east);
const westDocs = generator('new_west', NEW_ENV_DOC_COUNTS.new_west);
const docs = [...eastDocs, ...westDocs];
const exposure = exposureFromDocs(docs);

console.log('===== 1. 事故复现：旧字面默认 false + 朴素解析 =====');
const legacySpecs = createLegacyCatalogSpecs();
const legacyRegistry = createRegistry(legacySpecs);
const legacyAudit = legacyRegistry.auditDefaults();
console.log('规范审计（旧目录）compliant =', legacyAudit.compliant);
for (const v of legacyAudit.violations) {
  console.log(`  违规 ${v.key}: 字面默认 ${JSON.stringify(v.declared)} -> 要求 ${JSON.stringify(v.required)} (${v.basis})`);
}
const legacyValues = naiveEffectiveValues(envs, legacySpecs);
const eastLegacyBatch = runBatch(eastDocs, legacyValues.new_east);
const westLegacyBatch = runBatch(westDocs, legacyValues.new_west);
const legacyTotals = {
  total: eastLegacyBatch.total + westLegacyBatch.total,
  autoApproved: eastLegacyBatch.autoApproved + westLegacyBatch.autoApproved,
  bypassed: eastLegacyBatch.bypassed + westLegacyBatch.bypassed,
  pending: eastLegacyBatch.pending + westLegacyBatch.pending,
};
console.log(
  `三个月单据量 = ${exposure.count}，金额合计 = ${exposure.totalCents} 分（${exposure.totalYuan.toFixed(2)} 元），平均 = ${exposure.avgAmountCents.toFixed(2)} 分/单`,
);
console.log('旧默认下路由结果 =', legacyTotals);
const legacyRows = [
  ...exportFinanceRows(eastDocs, eastLegacyBatch),
  ...exportFinanceRows(westDocs, westLegacyBatch),
];
console.log('财务导出行数 =', legacyRows.length, '事后可识别绕过？', detectBypassFromFinanceRows(legacyRows).detectable);
console.log('回溯判定 =', JSON.stringify(cleanupDecision(exposure, { materialityCents: 100000000 })));

console.log('\n===== 2. 修复后：合规目录 + 策略加载 + 按环境分组导出 =====');
const registry = createRegistry(CATALOG_SPECS);
registry.assertCompliant();
const pinCheck = registry.verifyPinRecord(pin);
console.log('默认值基线校验 ok =', pinCheck.ok, 'fingerprint =', pinCheck.fingerprint.slice(0, 16));
const report = buildExportReport({ envs, registry });
console.log('环境数 =', report.environmentCount, '配置项总数 =', report.totalKeys);
console.log('报告摘要 =', report.digest.slice(0, 48));
for (const env of report.environments) {
  console.log(`  ${env.envId}: 默认值生效 ${env.defaultedCount}/${env.keyCount}`);
}
const replay = replayEffective({ envs, registry }, 3);
console.log('三次重放一致 =', replay.stable);
const scan = maintenanceScan(report);
console.log('维护扫描阈值 =', scan.threshold, 'ok =', scan.ok, '超阈值环境 =', scan.flagged.map((f) => f.envId).join(',') || '无');
const onboardEast = checkNewEnvironment(report, 'new_east');
console.log(
  'new_east 上线核对：默认键',
  onboardEast.defaultedCount,
  '个；安全默认',
  onboardEast.safetyDefaulted.map((s) => `${s.key}=${s.value}`).join(', '),
);
console.log(
  'new_east vs production 差异条数 =',
  onboardEast.diffVsReference.diffCount,
  '差异键 =',
  onboardEast.diffVsReference.differences.map((d) => d.key).join(', '),
);
console.log('new_east 人工复核队列 =', onboardEast.manualReviewQueue.map((s) => s.key).join(', ') || '无', '；blockingReview =', onboardEast.blockingReview);
const api = createConfigExportApi({ registry, envs });
const csv = await api.exportCsv();
console.log('CSV 前 4 行：');
console.log(csv.split('\n').slice(0, 4).join('\n'));

console.log('\n===== 3. 显式继承传播演示（new_child 显式继承 test）=====');
const inheritingEnvs = [
  ...envs,
  { id: 'new_child', extends: 'test', values: { 'notify.approvalChannel': 'feishu' } },
];
const childReport = buildExportReport({ envs: inheritingEnvs, registry });
const prop = propagationReport({ envs: inheritingEnvs, report: childReport, registry });
console.log('正常继承：继承来的键数 =', prop.inheritedCount, '风险传播行 =', prop.risky.length);
for (const row of prop.rows.filter((r) => r.governed)) {
  console.log(
    `  ${row.envId} 继承 ${row.key}=${JSON.stringify(row.value)} 来自 ${row.inheritedFrom}${row.risky ? ' [RISKY]' : ''}`,
  );
}

// 对照：父环境把审批开关误配成关闭，子环境显式继承后误配原样传播。
const riskyEnvs = [
  { id: 'misconfigured_test', extends: null, values: { 'reimburse.approvalRequired': false } },
  { id: 'new_from_bad_test', extends: 'misconfigured_test', values: {} },
];
const riskyReport = buildExportReport({ envs: [...envs, ...riskyEnvs], registry });
const riskyProp = propagationReport({ envs: [...envs, ...riskyEnvs], report: riskyReport, registry });
console.log('误配传播：风险行 =', JSON.stringify(riskyProp.risky, null, 2));
const riskyOnboard = checkNewEnvironment(riskyReport, 'new_from_bad_test');
console.log('问题子环境 vs production 差异 =', riskyOnboard.diffVsReference.differences.map((d) => `${d.key}: ${JSON.stringify(d.a)}->${JSON.stringify(d.b)}`).join('; '));

console.log('\n===== 4. 月度风险月报 =====');
const monthly = monthlyRiskReport({ registry, report, month: '2026-12' });
console.log(formatMonthlyReport(monthly));
