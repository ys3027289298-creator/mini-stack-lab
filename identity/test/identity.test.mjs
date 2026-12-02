// identity 自检：归一规则、空值安全、胶带双次重放归属一致、旧规则基线对照、
// 历史主从合并与订单保全、队列公式/双模型对比、CLI 进程级字节确定性。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  PROVIDER_CAPABILITIES,
  resolveSubject,
  normalizeEmail,
  normalizePhone,
  contactMatch,
  canonicalJson,
  replayTape,
  replayTapeTwice,
  evaluateLabeledAttribution,
  baselineLegacyPerApp,
  baselineLegacyEmailTape,
  createLegacyStore,
  buildMergePlan,
  applyMergePlan,
  partitionOrdersByMaster,
  legacyMergeTwice,
  duplicateRateFormula,
  generateCohort,
  simulateLegacyEmailRisk,
  simulateNullSafeEmail,
  simulateLoginModels,
  rankLoginModels,
} from '../src/identity.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const moduleDir = path.resolve(here, '..');
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const doc = readJson(path.join(moduleDir, 'data', 'login-events.json'));
const params = readJson(path.join(moduleDir, 'params.json'));
const replayCli = path.join(moduleDir, 'replay.mjs');
const byEvent = (run, id) => run.state.attribution.find((r) => r.eventId === id);

// ---------- 结论一：标识归一规则 ----------

test('服务商能力表：微信/GitHub/Google 有跨应用主体，acme 没有', () => {
  assert.equal(PROVIDER_CAPABILITIES.wechat.crossAppField, 'crossAppId');
  assert.equal(PROVIDER_CAPABILITIES.github.crossAppField, 'crossAppId');
  assert.equal(PROVIDER_CAPABILITIES.google.crossAppField, 'crossAppId');
  assert.equal(PROVIDER_CAPABILITIES.acme.crossAppField, null);
});

test('有跨应用主体时，网页/移动两个 appId 归一到同一个 cross 键', () => {
  const web = resolveSubject({ provider: 'wechat', appId: 'wx-web', perAppId: 'openid-web-1', crossAppId: 'union-9' });
  const mob = resolveSubject({ provider: 'wechat', appId: 'wx-mobile', perAppId: 'openid-mob-2', crossAppId: 'union-9' });
  assert.equal(web.basis, 'cross_app_subject');
  assert.equal(mob.basis, 'cross_app_subject');
  assert.equal(web.key, 'wechat:cross:union-9');
  assert.equal(web.key, mob.key);
  // per-app 键仍然不同（这正是旧实现误判两人的原因），但只作别名。
  assert.notEqual(web.perAppKey, mob.perAppKey);
});

test('服务商不提供跨应用主体时退回 per-app 键，两端必然不同（只能靠主动绑定）', () => {
  const web = resolveSubject({ provider: 'acme', appId: 'acme-web', perAppId: 'uid-w', crossAppId: null });
  const mob = resolveSubject({ provider: 'acme', appId: 'acme-mobile', perAppId: 'uid-m', crossAppId: null });
  assert.equal(web.basis, 'per_app_identifier');
  assert.equal(mob.basis, 'per_app_identifier');
  assert.notEqual(web.key, mob.key);
  assert.equal(web.key, 'acme:app:acme-web:uid-w');
});

test('服务商支持跨标识但本次回调缺失 → 退回 per-app 并标记 cross_missing', () => {
  const s = resolveSubject({ provider: 'wechat', appId: 'wx-web', perAppId: 'openid-1', crossAppId: null });
  assert.equal(s.basis, 'per_app_identifier_cross_missing');
  assert.equal(s.key, 'wechat:app:wx-web:openid-1');
});

// ---------- 结论二：空值处理 ----------

test('邮箱归一：null/undefined/空串/纯空白都是 null；大小写与空白归一', () => {
  assert.equal(normalizeEmail(null), null);
  assert.equal(normalizeEmail(undefined), null);
  assert.equal(normalizeEmail(''), null);
  assert.equal(normalizeEmail('   '), null);
  assert.equal(normalizeEmail('  Wei@Example.com '), 'wei@example.com');
});

test('手机归一：去格式、去 86 前缀；空值为 null', () => {
  assert.equal(normalizePhone('13800001111'), '13800001111');
  assert.equal(normalizePhone('+86 138-0000-1111'), '13800001111');
  assert.equal(normalizePhone('(138) 0000-1111'), '13800001111');
  assert.equal(normalizePhone('   '), null);
  assert.equal(normalizePhone(null), null);
});

test('空值不参与任何相等：两个空也不相等；非空才比较', () => {
  assert.deepEqual(contactMatch('email', null, null), { equal: false, reason: 'null_excluded' });
  assert.equal(contactMatch('email', '', '   ').equal, false);
  assert.equal(contactMatch('email', null, 'a@b.com').reason, 'null_excluded');
  assert.equal(contactMatch('email', 'A@X.com', 'a@x.com').equal, true);
  assert.equal(contactMatch('phone', '+86 138-0000-1111', '13800001111').equal, true);
  assert.equal(contactMatch('email', 'a@x.com', 'b@x.com').reason, 'different');
});

// ---------- 胶带：重放确定性与归属 ----------

test('同一批事件重放两次，完整状态（含归属/关联/复核）逐字段一致', () => {
  const twice = replayTapeTwice(doc.events);
  assert.equal(twice.identical, true);
  assert.deepEqual(twice.runA.attribution, twice.runB.attribution);
});

test('打乱输入顺序不改变归属（按 seq 全序排序后处理）', () => {
  const normal = replayTape(doc.events);
  const shuffled = replayTape([...doc.events].reverse());
  assert.equal(canonicalJson(shuffled.state), canonicalJson(normal.state));
});

test('修复后胶带：每个标注自然人最终恰好一个主账号，零分裂零误合', () => {
  const run = replayTape(doc.events);
  const eval_ = evaluateLabeledAttribution(doc.events, run);
  assert.equal(eval_.persons, 8);
  assert.deepEqual(eval_.splitPersons, []);
  assert.deepEqual(eval_.mismergedMasters, []);
  assert.equal(eval_.ok, true);
});

test('微信双端靠 unionid 归一：P_WEI/P_LI/P_ZHOU/P_WU 的第二条登录都命中同一账号', () => {
  const run = replayTape(doc.events);
  assert.equal(byEvent(run, 'ev-001').action, 'created');
  assert.equal(byEvent(run, 'ev-001').accountId, 'A_WEI');
  assert.equal(byEvent(run, 'ev-002').action, 'matched_subject');
  assert.equal(byEvent(run, 'ev-002').accountId, 'A_WEI');
  assert.equal(byEvent(run, 'ev-003').accountId, 'A_LI');
  assert.equal(byEvent(run, 'ev-004').accountId, 'A_LI');
  // 空白邮箱的 P_ZHAO 没有被空邮箱桶吞掉，独立建号
  assert.equal(byEvent(run, 'ev-005').accountId, 'A_ZHAO');
  assert.equal(byEvent(run, 'ev-014').accountId, 'A_ZHOU');
  assert.equal(byEvent(run, 'ev-016').accountId, 'A_WU');
});

test('acme 无跨应用主体：双端先分裂，email_otp 主动绑定后建主从关联，再次登录指向主账号', () => {
  const run = replayTape(doc.events);
  assert.equal(byEvent(run, 'ev-006').accountId, 'A_WANG_WEB');
  assert.equal(byEvent(run, 'ev-007').action, 'created');
  assert.equal(byEvent(run, 'ev-007').accountId, 'A_WANG_MOB');
  const bind = byEvent(run, 'ev-008');
  assert.equal(bind.action, 'bound_and_linked');
  assert.equal(bind.accountId, 'A_WANG_WEB');
  assert.equal(bind.slaveAccountId, 'A_WANG_MOB');
  assert.equal(bind.linkId, 'LNK_A_WANG_WEB__A_WANG_MOB');
  const relogin = byEvent(run, 'ev-009');
  assert.equal(relogin.action, 'matched_subject');
  assert.equal(relogin.accountId, 'A_WANG_WEB');
  assert.deepEqual(run.state.links.map((l) => l.linkId), ['LNK_A_WANG_WEB__A_WANG_MOB']);
  // 邮箱一致只产生提示，绑定前没有任何自动关联
  const hint = run.state.suggestions.find((s) => s.type === 'email_link_hint');
  assert.ok(hint);
  assert.equal(hint.accountId, 'A_WANG_MOB');
  assert.equal(hint.otherAccountId, 'A_WANG_WEB');
});

test('手机号反例：第三方返回手机号撞 A_LIN → 人工复核，且 A_CHEN 与 A_LIN 永不自动合并', () => {
  const run = replayTape(doc.events);
  const rv = run.state.reviews.find((r) => r.type === 'phone_collision_on_third_party_bind');
  assert.ok(rv, '应产生手机号碰撞复核');
  assert.equal(rv.status, 'open');
  assert.deepEqual(rv.otherAccountIds, ['A_LIN']);
  assert.equal(rv.targetAccountId, 'A_CHEN');
  const pairLinked = run.state.links.some((l) =>
    [l.masterAccountId, l.slaveAccountId].sort().join('|') === 'A_CHEN|A_LIN');
  assert.equal(pairLinked, false);
  // 第三方微信主体仍正常挂到已登录的 A_CHEN
  assert.equal(byEvent(run, 'ev-012').action, 'subject_attached');
  assert.equal(byEvent(run, 'ev-012').accountId, 'A_CHEN');
  assert.equal(run.state.reviews.filter((r) => r.status === 'open').length, 1);
});

// ---------- 旧规则基线：复现问题机制 ----------

test('旧 per-app 规则在胶带上把 5 个双端自然人判成 2 个账号', () => {
  const base = baselineLegacyPerApp(doc.events);
  const byPerson = new Map(base.splitPersons.map((s) => [s.personId, s]));
  assert.equal(base.splitPersons.length, 5);
  assert.equal(byPerson.get('P_WEI').accountCount, 2);
  assert.equal(byPerson.get('P_WANG').accountCount, 2);
  assert.equal(byPerson.get('P_ZHOU').accountCount, 2);
  // 只在单端出现的 P_ZHAO 不分裂
  assert.ok(!byPerson.has('P_ZHAO'));
});

test('旧邮箱归并的空值 bug 被复现：ev-005(P_ZHAO) 被并进 P_LI 的空邮箱桶', () => {
  const base = baselineLegacyEmailTape(doc.events);
  const hit = base.mismergedEvents.find((e) => e.eventId === 'ev-005');
  assert.ok(hit);
  assert.equal(hit.personId, 'P_ZHAO');
  assert.equal(hit.attributedToPerson, 'P_LI');
  assert.equal(hit.empty, true);
  // 桶首 P_LI 自己的事件不算误合
  assert.ok(!base.mismergedEvents.some((e) => e.eventId === 'ev-003'));
  assert.ok(!base.mismergedEvents.some((e) => e.eventId === 'ev-004'));
});

// ---------- 结论三：历史主从合并 ----------

test('合并计划只认跨主体键与已验证绑定：3 个组，ZHAO 不入组，CHEN/LIN 手机号只复核', () => {
  const store = createLegacyStore(doc.legacy);
  const plan = buildMergePlan(store);
  assert.equal(plan.groups.length, 3);
  const wei = plan.groups.find((g) => g.masterAccountId === 'LEG_WEI_WEB');
  assert.deepEqual(wei.slaveAccountIds, ['LEG_WEI_MOB']);
  assert.equal(wei.ordersOnBoth, true);
  assert.ok(wei.evidence.some((e) => e.type === 'cross_app_subject' && e.key === 'wechat:cross:union_wei_0001'));
  const li = plan.groups.find((g) => g.masterAccountId === 'LEG_LI_WEB');
  assert.deepEqual(li.slaveAccountIds, ['LEG_LI_MOB']);
  const wang = plan.groups.find((g) => g.masterAccountId === 'LEG_WANG_WEB');
  assert.deepEqual(wang.slaveAccountIds, ['LEG_WANG_MOB']);
  assert.ok(wang.evidence.some((e) => e.type === 'verified_binding' && e.bindingId === 'BND-001'));
  // 空邮箱的 ZHAO 没有被邮箱证据拉进 LI 组
  const allMembers = plan.groups.flatMap((g) => g.memberAccountIds);
  assert.ok(!allMembers.includes('LEG_ZHAO'));
  // 同号手机的 CHEN/LIN 进人工复核而不是合并组
  assert.equal(plan.contactReviews.length, 1);
  assert.equal(plan.contactReviews[0].type, 'phone_collision');
  assert.deepEqual(plan.contactReviews[0].accountIds, ['LEG_CHEN', 'LEG_LIN']);
});

test('应用计划写 3 条主从关联；重复应用幂等不产生重复行', () => {
  const store = createLegacyStore(doc.legacy);
  const plan = buildMergePlan(store);
  const first = applyMergePlan(store, plan);
  assert.equal(first.created, 3);
  assert.equal(store.linkRows.length, 3);
  const second = applyMergePlan(store, plan);
  assert.equal(second.created, 0);
  assert.equal(second.idempotent, 3);
  assert.equal(store.linkRows.length, 3);
  assert.ok(store.linkRows.every((l) => l.linkId.startsWith('LNK_')));
});

test('合并后订单一行不丢：双账号都有订单的组按主账号闭包聚合，金额正确', () => {
  const store = createLegacyStore(doc.legacy);
  const plan = buildMergePlan(store);
  applyMergePlan(store, plan);
  const partition = partitionOrdersByMaster(store);
  assert.equal(partition.preserved, true);
  assert.equal(partition.totalOrders, 10);
  assert.equal(partition.totalAmountFen, 121600);
  const wei = partition.views.find((v) => v.masterAccountId === 'LEG_WEI_WEB');
  assert.equal(wei.orderCount, 3);
  assert.equal(wei.totalAmountFen, 58700);
  assert.deepEqual(wei.orderIds, ['O-WM-1', 'O-WW-1', 'O-WW-2']);
  const wang = partition.views.find((v) => v.masterAccountId === 'LEG_WANG_WEB');
  assert.equal(wang.orderCount, 2);
  assert.equal(wang.totalAmountFen, 17800);
  const chen = partition.views.find((v) => v.masterAccountId === 'LEG_CHEN');
  assert.deepEqual(chen.orderIds, ['O-C-1']); // 手机号碰撞未合并，CHEN 的订单不与 LIN 混
  const lin = partition.views.find((v) => v.masterAccountId === 'LEG_LIN');
  assert.deepEqual(lin.orderIds, ['O-LN-1']);
});

test('历史合并整链路重放两次结果一致', () => {
  const twice = legacyMergeTwice(doc.legacy);
  assert.equal(twice.identical, true);
});

// ---------- 三个数的式子与队列实测（20% 误差口径） ----------

test('重复账号率式子 0.35×0.20=0.07，落在锚点 7% 的 ±20% 区间', () => {
  const rate = duplicateRateFormula(params.factors.dualClientShare, params.factors.unnormalizedAmongDual);
  assert.ok(Math.abs(rate - 0.07) < 1e-12, `rate=${rate}`);
  const band = params.acceptance.headlineDuplicateRateBand;
  assert.ok(rate >= band[0] && rate <= band[1]);
});

test('固定 seed 队列实测重复段占比在 7% 的 ±20% 内，且两次生成一致', () => {
  const c1 = generateCohort(params);
  const c2 = generateCohort(params);
  assert.equal(c1.n, 2000);
  assert.deepEqual(c1.persons.map((p) => p.personId + p.dual + p.unnormalized + p.emailEmpty),
    c2.persons.map((p) => p.personId + p.dual + p.unnormalized + p.emailEmpty));
  const actual = c1.realized.dualUnnormalizedShare;
  assert.ok(actual >= 0.056 && actual <= 0.084, `realized=${actual}`);
  // 固定 seed 下的确定值（回归锚）
  assert.equal(actual, 0.0735);
});

test('邮箱误合式子与旧策略实测相等；空值排除后空值路径误合为 0', () => {
  const cohort = generateCohort(params);
  const risk = simulateLegacyEmailRisk(cohort);
  assert.ok(Math.abs(risk.formulaRisk - risk.empiricalMismergeRate) < 1e-12);
  assert.ok(risk.rNull > 0.25 && risk.rNull < 0.35);
  assert.ok(risk.pUserOverlap > 0.99);
  const safe = simulateNullSafeEmail(cohort);
  assert.equal(safe.mismerged, 0);
  assert.equal(safe.emptyExcluded, risk.emptyCount);
});

// ---------- 两种登录模型对照与排序 ----------

test('同一队列上 A 转化更高、重复率更高；成本裁决选 A，盈亏平衡权重约 16.8', () => {
  const cohort = generateCohort(params);
  const models = simulateLoginModels(cohort, params);
  // 固定 seed 的漏斗计数（确定性回归锚）
  assert.equal(models.A.converted, 1777);
  assert.equal(models.A.dupPersons, 50);
  assert.equal(models.B.converted, 1240);
  assert.equal(models.B.dupPersons, 18);
  assert.ok(models.A.conversionRate > models.B.conversionRate);
  assert.ok(models.B.duplicateRate < models.A.duplicateRate);
  const ranking = rankLoginModels(cohort, models, params.costWeights);
  assert.equal(ranking.chosen, 'direct_subject_create');
  assert.deepEqual(ranking.byConversionDesc, ['direct_subject_create', 'register_then_bind']);
  assert.deepEqual(ranking.byDuplicateRateAsc, ['register_then_bind', 'direct_subject_create']);
  assert.ok(ranking.breakEvenDuplicateCost > 16 && ranking.breakEvenDuplicateCost < 18);
  const atW4 = ranking.sensitivity.find((s) => s.duplicateAccountWeight === 4);
  assert.equal(atW4.chosen, 'direct_subject_create');
  const atW32 = ranking.sensitivity.find((s) => s.duplicateAccountWeight === 32);
  assert.equal(atW32.chosen, 'register_then_bind');
});

// ---------- CLI 进程级验收 ----------

test('replay --json 两次 stdout 逐字节一致，报告验收全过', () => {
  const out1 = execFileSync(process.execPath, [replayCli, '--json'], { encoding: 'utf8' });
  const out2 = execFileSync(process.execPath, [replayCli, '--json'], { encoding: 'utf8' });
  assert.equal(out1, out2);
  const report = JSON.parse(out1);
  assert.equal(report.acceptance.allOk, true);
  assert.ok(report.acceptance.checks.every((c) => c.ok));
  assert.equal(report.conclusions.length, 3);
  assert.equal(report.tape.doubleReplayIdentical, true);
  assert.equal(report.legacyMerge.doubleReplayIdentical, true);
});

test('replay 默认模式退出码 0 并刷新 report.json，落盘报告同样 allOk', () => {
  const stdout = execFileSync(process.execPath, [replayCli], { encoding: 'utf8' });
  assert.ok(stdout.includes('总判定：PASS'));
  const report = readJson(path.join(moduleDir, 'report.json'));
  assert.equal(report.acceptance.allOk, true);
});
