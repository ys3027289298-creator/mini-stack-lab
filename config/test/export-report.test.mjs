import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createRegistry,
  CATALOG_SPECS,
  createLegacyCatalogSpecs,
  createIncidentEnvironments,
  naiveEffectiveValues,
} from '../src/index.mjs';
import {
  buildExportReport,
  diffEnvironments,
  diffMatrix,
  maintenanceScan,
  checkNewEnvironment,
  toJson,
  toCsv,
  createConfigExportApi,
} from '../src/effective-export.mjs';

const registry = createRegistry(CATALOG_SPECS);
const envs = createIncidentEnvironments();

test('导出报告按环境分组，环境与键都按固定顺序排列', () => {
  const report = buildExportReport({ envs, registry });
  assert.equal(report.format, 'config-effective-values/v1');
  assert.equal(report.groupedBy, 'environment');
  assert.equal(report.totalKeys, 13);
  assert.deepEqual(
    report.environments.map((e) => e.envId),
    ['new_east', 'new_west', 'production', 'test'],
  );
  const prod = report.environments.find((e) => e.envId === 'production');
  assert.deepEqual(
    prod.entries.map((e) => e.key),
    registry.keys(),
  );
  for (const entry of prod.entries) {
    assert.ok(['override', 'inherited', 'default'].includes(entry.source));
    assert.equal(typeof entry.defaulted, 'boolean');
  }
  assert.equal(prod.defaultedCount, 0);
  const east = report.environments.find((e) => e.envId === 'new_east');
  assert.equal(east.defaultedCount, 11);
});

test('JSON 导出可解析且包含全部环境分组', () => {
  const report = buildExportReport({ envs, registry });
  const text = toJson(report);
  const parsed = JSON.parse(text);
  assert.equal(parsed.environmentCount, 4);
  assert.equal(parsed.environments.length, 4);
  assert.match(text, /"groupedBy": "environment"/);
});

test('CSV 导出每行一个环境×键，并正确转义特殊字符', () => {
  const report = buildExportReport({ envs, registry });
  const csv = toCsv(report);
  const lines = csv.trim().split('\n');
  assert.equal(lines.length, 1 + 4 * 13);
  assert.equal(lines[0], 'env_id,extends,key,value,source,source_env,defaulted,policy_basis');
  assert.ok(csv.includes('new_east,,reimburse.approvalRequired,true,default,,true,'));

  const specialRegistry = createRegistry([
    { key: 's.quoted', defaultValue: 'a,b"c\nx', type: 'string' },
  ]);
  const specialCsv = toCsv(buildExportReport({ envs: [{ id: 'e1', values: {} }], registry: specialRegistry }));
  // 值里的逗号、双引号、换行都按 CSV 规则加引号并把引号加倍。
  assert.match(specialCsv, /"a,b""c\nx"/);
});

test('diffEnvironments 逐键比较生效值并给出来源', () => {
  const report = buildExportReport({ envs, registry });
  const diff = diffEnvironments(report, 'production', 'new_east');
  assert.equal(diff.diffCount, 4);
  assert.deepEqual(
    diff.differences.map((d) => d.key).sort(),
    [
      'audit.retentionDays',
      'feature.newExpenseForm',
      'finance.syncBatchSize',
      'notify.approvalChannel',
    ],
  );
  const unknown = () => diffEnvironments(report, 'production', 'nope');
  assert.throws(unknown, /没有环境/);
});

test('事故前的朴素加载让两个新环境的审批键取到 false，与生产形成关键差异', () => {
  const legacySpecs = createLegacyCatalogSpecs();
  const naive = naiveEffectiveValues(envs, legacySpecs);
  assert.equal(naive.production['reimburse.approvalRequired'], true);
  assert.equal(naive.test['reimburse.approvalRequired'], true);
  assert.equal(naive.new_east['reimburse.approvalRequired'], false);
  assert.equal(naive.new_west['reimburse.approvalRequired'], false);
  // 朴素世界里生产与 new_east 共 5 个键取值不同，审批键是其中最危险的一条。
  const diffKeys = Object.keys(naive.production).filter(
    (key) => naive.production[key] !== naive.new_east[key],
  );
  assert.equal(diffKeys.length, 5);
  assert.ok(diffKeys.includes('reimburse.approvalRequired'));
});

test('治理加载器对旧目录仍按策略兜底为严格值（纵深防御），审计同时报违规', () => {
  const legacy = createRegistry(createLegacyCatalogSpecs());
  const report = buildExportReport({ envs, registry: legacy });
  const eastApproval = report.environments
    .find((e) => e.envId === 'new_east')
    .entries.find((e) => e.key === 'reimburse.approvalRequired');
  assert.equal(eastApproval.value, true);
  assert.equal(eastApproval.policyBasis, 'undetectable-off-forces-strict');
  assert.equal(legacy.auditDefaults().compliant, false);
});

test('差异矩阵覆盖全部环境对', () => {
  const report = buildExportReport({ envs, registry });
  const pairs = diffMatrix(report);
  assert.equal(pairs.length, 6);
  assert.ok(pairs.every((p) => Number.isInteger(p.diffCount)));
});

test('维护扫描：差异超过 10 条的环境对被标记，10 条以内不标记', () => {
  const specs = CATALOG_SPECS;
  const baseValues = Object.fromEntries(specs.map((s) => [s.key, s.defaultValue]));
  const driftValues = {};
  const mildValues = {};
  specs.forEach((spec, index) => {
    if (spec.type === 'boolean') {
      driftValues[spec.key] = !spec.defaultValue;
    } else if (spec.type === 'number') {
      driftValues[spec.key] = spec.defaultValue + 1;
    } else {
      driftValues[spec.key] = `${spec.defaultValue}-drift`;
    }
    if (index < 2) {
      mildValues[spec.key] = spec.type === 'boolean' ? !spec.defaultValue : `${spec.defaultValue}-mild`;
    }
  });
  const scanEnvs = [
    { id: 'base', values: baseValues },
    { id: 'drifted', values: driftValues },
    { id: 'mild', values: mildValues },
  ];
  const report = buildExportReport({ envs: scanEnvs, registry });
  const scan = maintenanceScan(report);
  assert.equal(scan.threshold, 10);
  const baseDrift = scan.pairs.find((p) => p.a === 'base' && p.b === 'drifted');
  assert.equal(baseDrift.diffCount, 13);
  assert.equal(baseDrift.overThreshold, true);
  const baseMild = scan.pairs.find((p) => p.a === 'base' && p.b === 'mild');
  assert.equal(baseMild.diffCount, 2);
  assert.equal(baseMild.overThreshold, false);
  assert.ok(scan.flagged.some((f) => f.envId === 'drifted'));
  assert.ok(scan.flagged.some((f) => f.envId === 'base'));
  assert.equal(scan.ok, false);

  const incidentScan = maintenanceScan(buildExportReport({ envs, registry }));
  assert.equal(incidentScan.ok, true);
  assert.deepEqual(incidentScan.flagged, []);
});

test('checkNewEnvironment 列出默认键、安全默认与人工复核项', () => {
  const report = buildExportReport({ envs, registry });
  const onboard = checkNewEnvironment(report, 'new_east');
  assert.equal(onboard.defaultedCount, 11);
  assert.ok(onboard.defaultedKeys.includes('reimburse.approvalRequired'));
  const approval = onboard.safetyDefaulted.find((s) => s.key === 'reimburse.approvalRequired');
  assert.equal(approval.value, true);
  assert.equal(approval.policyBasis, 'undetectable-off-forces-strict');
  assert.equal(onboard.manualReviewQueue.map((s) => s.key).join(','), 'reimburse.legacyDirectPay');
  assert.equal(onboard.blockingReview, true);
  assert.equal(onboard.diffVsReference.diffCount, 4);
});

test('导出接口工厂支持同步环境与异步读取器，方法齐全', async () => {
  const apiSync = createConfigExportApi({ registry, envs });
  const grouped = await apiSync.exportGrouped();
  assert.equal(grouped.environmentCount, 4);
  assert.equal(await apiSync.effective('new_east', 'reimburse.approvalRequired'), true);
  const map = await apiSync.effective('production');
  assert.equal(map['reimburse.approvalRequired'], true);
  assert.equal((await apiSync.diff('test', 'production')).diffCount, 4);
  assert.equal((await apiSync.maintenanceScan()).ok, true);
  assert.equal((await apiSync.onboard('new_west')).defaultedCount, 11);
  assert.match(await apiSync.exportCsv(), /env_id/);
  assert.match(await apiSync.exportJson(), /config-effective-values/);

  const apiAsync = createConfigExportApi({
    registry,
    loadEnvironments: async () => envs,
  });
  assert.equal((await apiAsync.exportGrouped()).environmentCount, 4);
  await assert.rejects(() => apiSync.effective('ghost'), /未知环境/);
  assert.throws(() => createConfigExportApi({}), /缺少 registry/);
});

test('同一报告两次构建摘要一致（导出本身确定性）', () => {
  const first = buildExportReport({ envs, registry });
  const second = buildExportReport({ envs: [...envs].reverse(), registry });
  assert.equal(first.digest, second.digest);
  assert.equal(toJson(first), toJson(second));
});
