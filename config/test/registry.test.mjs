import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  defineKey,
  policyDefault,
  createRegistry,
  stableStringify,
} from '../src/default-policy.mjs';
import { CATALOG_SPECS, createLegacyCatalogSpecs } from '../src/incident-fixture.mjs';

test('stableStringify 对键排序，与插入顺序无关', () => {
  assert.equal(stableStringify({ b: 1, a: { y: 2, x: 3 } }), stableStringify({ a: { x: 3, y: 2 }, b: 1 }));
  assert.equal(stableStringify([{ b: 1, a: 2 }]), '[{"a":2,"b":1}]');
});

test('defineKey 拒绝缺少 key 或 defaultValue', () => {
  assert.throws(() => defineKey({ defaultValue: 1 }), /缺少有效的 key/);
  assert.throws(() => defineKey({ key: 'a' }), /缺少 defaultValue/);
});

test('defineKey 校验默认值类型与安全元数据取值', () => {
  assert.throws(() => defineKey({ key: 'a', defaultValue: 'x', type: 'boolean' }), /类型/);
  assert.throws(
    () => defineKey({ key: 'a', defaultValue: false, failSafe: { offDetectable: 'yes' } }),
    /offDetectable/,
  );
  assert.throws(
    () => defineKey({ key: 'a', defaultValue: false, failSafe: { offDetectable: false } }),
    /strictValue/,
  );
  assert.doesNotThrow(() =>
    defineKey({ key: 'a', defaultValue: 0, type: 'number', failSafe: { strictValue: 1, offDetectable: true } }),
  );
});

test('普通配置项的策略默认就是声明值', () => {
  const spec = defineKey({ key: 'notify.channel', defaultValue: 'feishu', type: 'string' });
  const decision = policyDefault(spec);
  assert.equal(decision.value, 'feishu');
  assert.equal(decision.basis, 'declared');
  assert.equal(decision.reviewRequired, false);
});

test('开关关闭后无法事后发现：即使字面默认写成宽松值，策略仍给出严格值', () => {
  const spec = defineKey({
    key: 'reimburse.approvalRequired',
    defaultValue: false,
    type: 'boolean',
    failSafe: { strictValue: true, offDetectable: false, impactEstimable: true },
  });
  const decision = policyDefault(spec);
  assert.equal(decision.value, true);
  assert.equal(decision.basis, 'undetectable-off-forces-strict');
  assert.equal(decision.reviewRequired, false);
});

test('能事后发现的开关允许声明宽松默认（灰度开关默认关）', () => {
  const spec = defineKey({
    key: 'feature.newForm',
    defaultValue: false,
    type: 'boolean',
    failSafe: { strictValue: true, offDetectable: true, impactEstimable: true },
  });
  const decision = policyDefault(spec);
  assert.equal(decision.value, false);
  assert.equal(decision.basis, 'detectable-off-allows-declared');
});

test('可发现性无法判定：默认从严并进入人工复核', () => {
  const spec = defineKey({
    key: 'legacy.directPay',
    defaultValue: false,
    type: 'boolean',
    failSafe: { strictValue: false, offDetectable: null, impactEstimable: false },
  });
  const decision = policyDefault(spec);
  assert.equal(decision.value, false);
  assert.equal(decision.basis, 'unassessable-forces-strict');
  assert.equal(decision.reviewRequired, true);
  assert.equal(decision.reason, 'off-detectability-unknown');
});

test('影响面估不出来也走从严加人工复核', () => {
  const spec = defineKey({
    key: 'mystery.switch',
    defaultValue: true,
    type: 'boolean',
    failSafe: { strictValue: true, offDetectable: true, impactEstimable: false },
  });
  const decision = policyDefault(spec);
  assert.equal(decision.value, true);
  assert.equal(decision.reviewRequired, true);
  assert.equal(decision.reason, 'impact-not-estimable');
});

test('合规目录通过规范审计，人工队列包含血缘不明的旧通道', () => {
  const registry = createRegistry(CATALOG_SPECS);
  const audit = registry.auditDefaults();
  assert.equal(audit.compliant, true);
  assert.deepEqual(audit.violations, []);
  assert.ok(audit.reviewQueue.some((item) => item.key === 'reimburse.legacyDirectPay'));
  assert.doesNotThrow(() => registry.assertCompliant());
  assert.equal(registry.size(), 13);
  assert.deepEqual(registry.keys()[0], 'audit.chainVerificationEnabled');
});

test('事故时的旧目录被审计出审批默认值违规', () => {
  const legacy = createRegistry(createLegacyCatalogSpecs());
  const audit = legacy.auditDefaults();
  assert.equal(audit.compliant, false);
  assert.equal(audit.violations.length, 1);
  const violation = audit.violations[0];
  assert.equal(violation.key, 'reimburse.approvalRequired');
  assert.equal(violation.declared, false);
  assert.equal(violation.required, true);
  assert.throws(() => legacy.assertCompliant(), /失败安全规范/);
  // 策略层仍然给出严格值，加载兜底不依赖那行错误字面默认。
  assert.equal(legacy.defaultFor('reimburse.approvalRequired'), true);
});

test('重复键与未知键快速失败', () => {
  assert.throws(() => createRegistry([
    defineKey({ key: 'a', defaultValue: 1 }),
    defineKey({ key: 'a', defaultValue: 2 }),
  ]), /重复配置项/);
  const registry = createRegistry([defineKey({ key: 'a', defaultValue: 1 })]);
  assert.throws(() => registry.get('missing'), /未知配置项/);
});

test('默认值指纹对同目录稳定，改一个默认值指纹就变', () => {
  const a = createRegistry(CATALOG_SPECS);
  const b = createRegistry(CATALOG_SPECS.map((spec) => ({ ...spec })));
  assert.equal(a.fingerprint(), b.fingerprint());
  const changed = createRegistry(
    CATALOG_SPECS.map((spec) =>
      spec.key === 'notify.timeoutEscalationHours' ? { ...spec, defaultValue: 48 } : spec,
    ),
  );
  assert.notEqual(changed.fingerprint(), a.fingerprint());
});

test('提交的 pin 基线与当前合规目录一致', () => {
  const pin = JSON.parse(readFileSync(new URL('../defaults.pin.json', import.meta.url), 'utf8'));
  const registry = createRegistry(CATALOG_SPECS);
  const result = registry.verifyPinRecord(pin);
  assert.equal(result.ok, true, JSON.stringify(result.changed));
  assert.equal(result.fingerprintOk, true);
  assert.equal(pin.algorithm, 'sha256');
  assert.equal(Object.keys(pin.pins).length, 13);
});

test('默认值在代码里被误改：对照提交的 pin 基线，逐项变更与指纹不一致都被发现', () => {
  const registry = createRegistry(CATALOG_SPECS);
  const committedPin = { version: 1, fingerprint: registry.fingerprint(), pins: registry.pins() };

  // 有人把审批开关那一行默认值改成 false（事故重演），目录指纹随之改变。
  const driftedRegistry = createRegistry(
    CATALOG_SPECS.map((spec) =>
      spec.key === 'reimburse.approvalRequired' ? { ...spec, defaultValue: false } : spec,
    ),
  );
  const result = driftedRegistry.verifyPinRecord(committedPin);
  assert.equal(result.ok, false);
  assert.equal(result.fingerprintOk, false);
  assert.equal(result.fingerprint, driftedRegistry.fingerprint());
  assert.deepEqual(
    result.changed.map((c) => c.key),
    ['reimburse.approvalRequired'],
  );
  assert.equal(result.changed[0].kind, 'value-changed');
  assert.equal(result.changed[0].pinned, true);
  assert.equal(result.changed[0].current, false);
  // 被误改的目录同时过不了规范审计。
  assert.throws(() => driftedRegistry.assertCompliant(), /失败安全规范/);
});

test('pin 与目录不一致时逐项报出变更：默认值改、键新增、键删除', () => {
  const registry = createRegistry(CATALOG_SPECS);
  const basePin = { version: 1, fingerprint: registry.fingerprint(), pins: registry.pins() };

  // pin 里的默认值被手改：值不一致。
  const tamperedPins = { ...basePin, pins: { ...basePin.pins, 'reimburse.approvalRequired': false } };
  const tampered = registry.verifyPinRecord(tamperedPins);
  assert.equal(tampered.ok, false);
  assert.equal(tampered.changed[0].kind, 'value-changed');
  assert.equal(tampered.changed[0].key, 'reimburse.approvalRequired');

  // pin 里多了目录没有的键：目录侧已删除该键。
  const extraPin = { ...basePin, pins: { ...basePin.pins, 'removed.key': 1 } };
  const extra = registry.verifyPinRecord(extraPin);
  assert.ok(extra.changed.some((c) => c.key === 'removed.key' && c.kind === 'removed'));

  // 目录里新增了键但没重新生成 pin：pin 缺少该键。
  const extendedRegistry = createRegistry([...CATALOG_SPECS, defineKey({ key: 'new.key', defaultValue: 1 })]);
  const added = extendedRegistry.verifyPinRecord(basePin);
  assert.ok(added.changed.some((c) => c.key === 'new.key' && c.kind === 'added'));

  // pin 清单删掉一个仍在目录里的键：基线不完整，校验不通过。
  const trimmedPins = { ...basePin, pins: { ...basePin.pins } };
  delete trimmedPins.pins['audit.retentionDays'];
  const trimmed = registry.verifyPinRecord(trimmedPins);
  assert.equal(trimmed.ok, false);
  assert.ok(trimmed.changed.some((c) => c.key === 'audit.retentionDays'));

  assert.throws(() => registry.verifyPinRecord({}), /形状/);
});
