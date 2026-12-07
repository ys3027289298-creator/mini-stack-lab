import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createRegistry,
  defineKey,
  createEnvironmentGraph,
  loadEffective,
  replayEffective,
  assertReplayStable,
  mergeSources,
  propagationReport,
  toValueMap,
} from '../src/index.mjs';
import { CATALOG_SPECS, createIncidentEnvironments } from '../src/incident-fixture.mjs';
import { buildExportReport } from '../src/effective-export.mjs';

function smallRegistry() {
  return createRegistry([
    defineKey({ key: 'k', defaultValue: 'default-k', type: 'string' }),
    defineKey({
      key: 'safety.approval',
      defaultValue: true,
      type: 'boolean',
      failSafe: { strictValue: true, offDetectable: false },
    }),
  ]);
}

test('环境图拒绝重复 id、不存在的父环境与继承环', () => {
  assert.throws(() => createEnvironmentGraph([{ id: 'a' }, { id: 'a' }]), /重复环境/);
  assert.throws(() => createEnvironmentGraph([{ id: 'a', extends: 'ghost' }]), /不存在的环境/);
  assert.throws(
    () => createEnvironmentGraph([
      { id: 'a', extends: 'b' },
      { id: 'b', extends: 'a' },
    ]),
    /环/,
  );
});

test('没有显式 extends 就不继承：同名前缀的环境互不继承', () => {
  const registry = smallRegistry();
  const envs = [
    { id: 'test', values: { k: 'test-value' } },
    { id: 'test-new', values: {} },
  ];
  const loaded = loadEffective({ envs, registry });
  const testNew = loaded.environments.find((e) => e.envId === 'test-new');
  assert.equal(testNew.entries.k.value, 'default-k');
  assert.equal(testNew.entries.k.source, 'default');
  const test = loaded.environments.find((e) => e.envId === 'test');
  assert.equal(test.entries.k.value, 'test-value');
  assert.equal(test.entries.k.source, 'override');
});

test('显式继承链上子环境优先、最近父环境次之、默认最后', () => {
  const registry = smallRegistry();
  const envs = [
    { id: 'root', values: { k: 'root' } },
    { id: 'mid', extends: 'root', values: { k: 'mid' } },
    { id: 'child', extends: 'mid', values: {} },
    { id: 'grand', extends: 'child', values: { k: 'grand' } },
  ];
  const loaded = loadEffective({ envs, registry });
  const child = loaded.environments.find((e) => e.envId === 'child');
  assert.equal(child.entries.k.value, 'mid');
  assert.equal(child.entries.k.source, 'inherited');
  assert.equal(child.entries.k.sourceEnv, 'mid');
  const grand = loaded.environments.find((e) => e.envId === 'grand');
  assert.equal(grand.entries.k.value, 'grand');
  assert.equal(grand.entries.k.source, 'override');
});

test('未配置的安全键落到策略严格默认并标注来源', () => {
  const registry = createRegistry(CATALOG_SPECS);
  const envs = [{ id: 'fresh', values: {} }];
  const loaded = loadEffective({ envs, registry });
  const fresh = loaded.environments[0];
  const approval = fresh.entries['reimburse.approvalRequired'];
  assert.equal(approval.value, true);
  assert.equal(approval.source, 'default');
  assert.equal(approval.defaulted, true);
  assert.equal(approval.governed, true);
  assert.equal(approval.policyBasis, 'undetectable-off-forces-strict');
});

test('环境里的未知键进入 issues 而不是被静默丢弃', () => {
  const registry = smallRegistry();
  const loaded = loadEffective({ envs: [{ id: 'a', values: { 'totally.unknown': 1 } }], registry });
  assert.deepEqual(loaded.issues, [{ envId: 'a', code: 'unknown_key', key: 'totally.unknown' }]);
});

test('环境数组与目录定义顺序打乱，加载摘要仍然相同', () => {
  const envs = createIncidentEnvironments();
  const registryA = createRegistry(CATALOG_SPECS);
  const registryB = createRegistry([...CATALOG_SPECS].reverse());
  const inputA = { envs, registry: registryA };
  const inputB = { envs: [...envs].reverse(), registry: registryB };
  assert.equal(loadEffective(inputA).digest, loadEffective(inputB).digest);
});

test('同一批配置重放三次得到相同生效值，assertReplayStable 不抛错', () => {
  const input = { envs: createIncidentEnvironments(), registry: createRegistry(CATALOG_SPECS) };
  const replay = replayEffective(input, 3);
  assert.equal(replay.stable, true);
  assert.equal(replay.digests.length, 3);
  assert.doesNotThrow(() => assertReplayStable(input, 3));
});

test('mergeSources 按显式 priority 与名称排序，与数组顺序无关', () => {
  const layers = [
    { name: 'file-a', priority: 10, values: { k: 'a', other: 1 } },
    { name: 'file-b', priority: 100, values: { k: 'b', top: true } },
    { name: 'file-c', priority: 100, values: { k: 'c' } },
  ];
  const forward = mergeSources(layers);
  const shuffled = mergeSources([...layers].reverse());
  assert.deepEqual(forward.values, { k: 'b', other: 1, top: true });
  assert.deepEqual(shuffled.values, forward.values);
  assert.deepEqual(forward.order, ['file-b', 'file-c', 'file-a']);
  assert.equal(forward.provenance.k, 'file-b');
});

test('传播报告列出继承键，并把父环境误配的安全键标为 risky', () => {
  const registry = createRegistry(CATALOG_SPECS);
  const envs = [
    { id: 'bad_parent', extends: null, values: { 'reimburse.approvalRequired': false } },
    { id: 'bad_child', extends: 'bad_parent', values: {} },
  ];
  const report = buildExportReport({ envs, registry });
  const prop = propagationReport({ envs, report, registry });
  // 只有父环境显式赋值的审批键走继承，其余 12 键走目录默认。
  assert.equal(prop.inheritedCount, 1);
  assert.equal(prop.risky.length, 1);
  assert.deepEqual(prop.risky[0], {
    envId: 'bad_child',
    key: 'reimburse.approvalRequired',
    inheritedFrom: 'bad_parent',
    value: false,
    governed: true,
    risky: true,
  });
});

test('健康继承（子环境继承已正确配置的 test）没有风险行', () => {
  const registry = createRegistry(CATALOG_SPECS);
  const envs = [
    ...createIncidentEnvironments(),
    { id: 'new_child', extends: 'test', values: {} },
  ];
  const report = buildExportReport({ envs, registry });
  const prop = propagationReport({ envs, report, registry });
  const governedRows = prop.rows.filter((row) => row.governed);
  const approvalRow = governedRows.find((row) => row.key === 'reimburse.approvalRequired');
  assert.equal(approvalRow.value, true);
  assert.equal(approvalRow.risky, false);
  assert.equal(prop.risky.length, 0);
});

test('toValueMap 摊平 entries 供业务层使用', () => {
  const registry = smallRegistry();
  const loaded = loadEffective({ envs: [{ id: 'a', values: { k: 'x' } }], registry });
  const map = toValueMap(loaded.environments[0]);
  assert.deepEqual(map, { k: 'x', 'safety.approval': true });
});
