
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SAFE_DEFAULT_MAX_IMPACT, MAX_SHARED_FAN_IN,
  safeDefault, createRegistry, audit, replay, sharedPlan,
  organizationProfile, rankOrganizations,
} from '../src/flags.mjs';

const registry = createRegistry({
  groups: [
    { id: 'new_feature', flags: ['nf.master', 'nf.entry', 'nf.api'] },
    { id: 'search_v2', flags: ['sv2.master', 'sv2.entry'], requires: 'base.index' },
    { id: 'profile_v2', flags: ['pv2.master'], requires: 'base.index' },
  ],
  shared: [{ id: 'base.index', impact: 0.3 }],
});

test('一组开关：三个只开两个时整组为关且报 PARTIAL_GROUP', () => {
  const r = audit(registry, { 'nf.master': true, 'nf.entry': true, 'nf.api': false });
  assert.equal(r.groups.new_feature.on, false);
  assert.equal(r.groups.new_feature.partial, true);
  const v = r.violations.find((x) => x.code === 'PARTIAL_GROUP' && x.id === 'new_feature');
  assert.ok(v);
  assert.equal(r.verdict, 'fail');
});

test('一组开关：三个全开才生效', () => {
  const r = audit(registry, { 'nf.master': true, 'nf.entry': true, 'nf.api': true });
  assert.equal(r.groups.new_feature.on, true);
  assert.equal(r.groups.new_feature.partial, false);
  assert.equal(r.flags['nf.master'], true);
});

test('组内缺项走默认值，不会半开', () => {
  const r = audit(registry, { 'nf.master': true, 'nf.entry': true });
  assert.equal(r.groups.new_feature.on, false);
  assert.equal(r.groups.new_feature.members.find((m) => m.id === 'nf.api').source, 'default');
});

test('未知开关按安全默认关，且不读配置里的值', () => {
  const r = audit(registry, { 'nf.master': true, 'nf.entry': true, 'nf.api': true, 'brand.new.flag': true });
  assert.deepEqual(r.unknown, ['brand.new.flag']);
  assert.equal(r.verdict, 'fail');
  assert.equal(r.violations.find((v) => v.code === 'UNKNOWN_FLAG').severity, 'error');
  assert.equal(r.flags['nf.master'], true);
});

test('共享开关：单方关闭被引用计数拒绝，另一方仍可用', () => {
  const cfg = {
    'sv2.master': true, 'sv2.entry': true,
    'pv2.master': true,
    'base.index': false,
  };
  const r = audit(registry, cfg);
  assert.equal(r.groups.search_v2.on, true);
  assert.equal(r.groups.profile_v2.on, true);
  assert.equal(r.shared['base.index'].refs, 2);
  assert.equal(r.shared['base.index'].on, true);
  assert.ok(r.violations.some((v) => v.code === 'SHARED_STOLEN' && v.severity === 'error'));
});

test('共享开关：关掉一个功能后引用计数剩 1，底层仍开', () => {
  const r = audit(registry, { 'sv2.master': true, 'sv2.entry': true, 'pv2.master': false });
  assert.equal(r.shared['base.index'].refs, 1);
  assert.equal(r.shared['base.index'].on, true);
  assert.equal(r.verdict, 'pass');
});

test('共享开关：两个功能都关，引用计数归零后自动回收', () => {
  const r = audit(registry, { 'sv2.master': false, 'pv2.master': false });
  assert.equal(r.shared['base.index'].refs, 0);
  assert.equal(r.shared['base.index'].on, false);
});

test('引用计数为 0 时仍被显式打开：报警并尊重回收', () => {
  const r = audit(registry, { 'sv2.master': false, 'pv2.master': false, 'base.index': true });
  assert.equal(r.shared['base.index'].on, false);
  assert.ok(r.violations.some((v) => v.code === 'SHARED_UNUSED_ON' && v.severity === 'warning'));
});

test('重放两次判定逐字段相同', () => {
  const cfg = { 'nf.master': true, 'nf.entry': true, 'nf.api': false, 'base.index': false, 'sv2.master': true };
  assert.equal(JSON.stringify(replay(registry, cfg)), JSON.stringify(replay(registry, cfg)));
});

test('重放与调用次数无关：第三次仍是同一结果', () => {
  const cfg = { 'nf.master': true, 'nf.entry': false };
  const a = JSON.stringify(audit(registry, cfg));
  audit(registry, { 'nf.master': false, 'nf.entry': true });
  const b = JSON.stringify(audit(registry, cfg));
  assert.equal(a, b);
});

test('安全默认：影响面 >= 1% 默认关', () => {
  assert.equal(safeDefault(0.05), false);
  assert.equal(safeDefault(0.01), false);
  assert.equal(SAFE_DEFAULT_MAX_IMPACT, 0.01);
});

test('安全默认：低影响开关只有显式声明才默认开', () => {
  assert.equal(safeDefault(0.001), false);
  assert.equal(safeDefault(0.001, { declaredDefaultOn: true }), true);
});

test('安全默认：影响面未知按最大影响，默认关', () => {
  assert.equal(safeDefault(undefined), false);
  assert.equal(safeDefault(NaN), false);
});

test('注册表默认值全部是安全值', () => {
  for (const id of registry.flagIds) assert.equal(registry.defaults[id], false);
});

test('组内开关不允许跨组共用', () => {
  assert.throws(() => createRegistry({
    groups: [{ id: 'a', flags: ['x'] }, { id: 'b', flags: ['x'] }],
  }), /跨组共用/);
});

test('依赖未注册的共享开关被拒绝', () => {
  assert.throws(() => createRegistry({
    groups: [{ id: 'a', flags: ['x'], requires: 'nope' }],
  }), /未注册/);
});

test('共享开关不能与组内开关重名', () => {
  assert.throws(() => createRegistry({
    groups: [{ id: 'a', flags: ['x'] }],
    shared: [{ id: 'x' }],
  }), /重名/);
});

test('共享开关处置：0 个回收、1 个单方持有、2 个引用计数', () => {
  assert.equal(sharedPlan(0).action, 'unused');
  assert.equal(sharedPlan(1).action, 'single-owner');
  assert.equal(sharedPlan(2).action, 'refcount');
  assert.equal(MAX_SHARED_FAN_IN, 2);
});

test('共享开关处置：超过上限拆成独立副本', () => {
  const p = sharedPlan(3);
  assert.equal(p.action, 'split');
  assert.equal(p.copies, 3);
});

test('共享开关处置：非法入参抛错', () => {
  assert.throws(() => sharedPlan(-1), TypeError);
  assert.throws(() => sharedPlan(1.5), TypeError);
});

test('组织方式：按功能分组把每组的组合数收敛成 2^组数', () => {
  const byFeature = organizationProfile({
    name: 'by-feature',
    groups: [['nf.master', 'nf.entry', 'nf.api'], ['sv2.master', 'sv2.entry']],
    binding: 'and',
  });
  const byBatch = organizationProfile({
    name: 'by-batch',
    groups: [['nf.master', 'nf.entry', 'nf.api', 'sv2.master', 'sv2.entry']],
    binding: 'none',
  });
  assert.equal(byFeature.combos, 4);
  assert.equal(byFeature.maxScope, 3);
  assert.equal(byBatch.combos, 32);
  assert.equal(byBatch.maxScope, 5);
});

test('组织方式排序：先组合数，再审查面', () => {
  const ranked = rankOrganizations([
    organizationProfile({ name: 'batch', groups: [['a', 'b', 'c']], binding: 'none' }),
    organizationProfile({ name: 'feature', groups: [['a', 'b'], ['c']] }),
    organizationProfile({ name: 'fine', groups: [['a'], ['b'], ['c']] }),
  ]);
  assert.deepEqual(ranked.map((p) => p.name), ['feature', 'fine', 'batch']);
});

test('组织方式：空组与非法 binding 被拒绝', () => {
  assert.throws(() => organizationProfile({ name: 'x', groups: [] }), TypeError);
  assert.throws(() => organizationProfile({ name: 'x', groups: [[]] }), TypeError);
  assert.throws(() => organizationProfile({ name: 'x', groups: [['a']], binding: 'or' }), TypeError);
});
