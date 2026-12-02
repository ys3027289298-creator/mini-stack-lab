#!/usr/bin/env node
// identity/replay.mjs —— 登录事件胶带双次重放、历史合并、三个结论的指标计算与双模型对比。
//
// 用法：
//   node identity/replay.mjs              # 人类可读报告，并刷新 identity/report.json
//   node identity/replay.mjs --json       # 只输出机器可读 JSON（两次调用 stdout 逐字节一致）
//   node identity/replay.mjs --out <path> # 把 JSON 报告写到指定路径
//
// 退出码：任一验收检查（含双次重放一致性、20% 误差锚点、订单保全）失败时为 1。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildReport } from './src/identity.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = { json: false, out: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--json') args.json = true;
    else if (argv[i] === '--out') args.out = argv[++i];
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const data = readJson(path.join(here, 'data', 'login-events.json'));
const params = readJson(path.join(here, 'params.json'));

const report = buildReport(data, params);
const json = JSON.stringify(report, null, 2) + '\n';

if (args.out) {
  const outPath = path.resolve(process.cwd(), args.out);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, json);
  process.stderr.write(`wrote report -> ${outPath}\n`);
}

if (args.json) {
  process.stdout.write(json);
} else {
  process.stdout.write(renderHuman(report));
  if (!args.out) fs.writeFileSync(path.join(here, 'report.json'), json);
}

if (!report.acceptance.allOk) {
  process.stderr.write('ACCEPTANCE FAILED:\n');
  for (const c of report.acceptance.checks.filter((c) => !c.ok)) {
    process.stderr.write(`  - ${c.id}\n`);
  }
  process.exitCode = 1;
}

function pct(x) { return `${(x * 100).toFixed(2)}%`; }
function fen(y) { return `¥${(y / 100).toFixed(2)}`; }

function renderHuman(r) {
  const L = [];
  L.push('============================================================');
  L.push(' identity：第三方登录主体归一 · 空值排除 · 主从合并 · 确定性重放');
  L.push('============================================================');
  L.push('');
  L.push('【三个结论】');
  for (const c of r.conclusions) {
    L.push(`  ${c.id}`);
    L.push(`    ${c.rule}`);
    if (c.formula) L.push(`    式子：${c.formula}`);
    L.push(`    实现：${c.code}`);
  }
  L.push('');
  L.push('【验收检查（20% 误差口径 / 双次重放）】');
  for (const c of r.acceptance.checks) {
    const extra = c.actual !== undefined ? ` actual=${c.actual} expected=${c.expected}` : '';
    L.push(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.id}${extra}`);
  }
  L.push(`  总判定：${r.acceptance.allOk ? 'PASS' : 'FAIL'}`);
  L.push('');
  const t = r.tape;
  L.push('【登录事件胶带：修复后归属（16 事件 / 8 个标注自然人）】');
  L.push(`  双次重放状态逐字段一致：${t.doubleReplayIdentical}`);
  L.push(`  标注核对：评估事件 ${t.labeledEvaluation.evaluatedEvents} 个、自然人 ${t.labeledEvaluation.persons} 个；` +
    `分裂自然人 ${t.labeledEvaluation.splitPersons.length}、跨人共号 ${t.labeledEvaluation.mismergedMasters.length}`);
  for (const a of t.attribution) {
    const tail = a.action === 'created' ? `→ 新建 ${a.accountId}（${a.basis}）`
      : a.action === 'matched_subject' ? `→ 命中 ${a.accountId}（${a.basis}）`
      : a.action === 'bound_and_linked' ? `→ 绑定并建关联 ${a.slaveAccountId} → ${a.accountId}（${a.linkId}）`
      : a.action === 'subject_attached' ? `→ 主体挂到 ${a.accountId}`
      : a.action === 'phone_bound' ? `→ 手机绑定到 ${a.accountId}`
      : a.action === 'registered' ? `→ 注册 ${a.accountId}`
      : a.action === 'bind_idempotent' ? `→ 绑定幂等 ${a.accountId}`
      : `→ ${a.action} @ ${a.accountId}`;
    L.push(`  ${a.eventId} [seq ${String(a.seq).padStart(2)}] ${a.recordType.padEnd(8)} ${String(a.personId ?? '-').padEnd(7)} ${tail}`);
  }
  L.push(`  主从关联：${t.links.map((l) => `${l.slaveAccountId}→${l.masterAccountId}(${l.reason})`).join('；') || '无'}`);
  L.push(`  开放人工复核：${t.openReviewCount} 项`);
  for (const rv of t.reviews) L.push(`    - ${rv.reviewId} [${rv.type}/${rv.severity}] ${rv.targetAccountId ?? rv.accountId} 与 ${(rv.otherAccountIds ?? []).join(',')}：${rv.reason}`);
  for (const s of t.suggestions) L.push(`    - 提示 ${s.suggestionId}：${s.type} ${s.accountId} 与 ${s.otherAccountId}（${s.contactKey}）`);
  L.push('');
  L.push('【旧规则基线对照（同一胶带）】');
  L.push(`  旧 per-app 标识建号：产生 ${t.baselineLegacyPerApp.accountCount} 个账号，被判分裂的自然人 ${t.baselineLegacyPerApp.splitPersons.length} 个：`);
  for (const s of t.baselineLegacyPerApp.splitPersons) L.push(`    - ${s.personId}：${s.accountCount} 个账号`);
  L.push(`  旧邮箱归并（空值当相同）：空邮箱桶 ${t.baselineLegacyEmailNull.emptyBucketAccount}，误合事件：`);
  for (const m of t.baselineLegacyEmailNull.mismergedEvents) {
    L.push(`    - ${m.eventId}（${m.personId}）被并进 ${m.attributedToPerson} 的邮箱桶${m.empty ? '（键为空）' : ''}`);
  }
  L.push('');
  const m = r.legacyMerge;
  L.push('【历史快照合并：主账号 + 从账号关联表】');
  L.push(`  双次合并计划/应用结果一致：${m.doubleReplayIdentical}；空联系键显式跳过 ${m.nullContactsSkipped} 个字段`);
  for (const g of m.groups) {
    L.push(`  ${g.groupId} 主=${g.masterAccountId} 从=[${g.slaveAccountIds.join(', ')}] 双方都有订单=${g.ordersOnBoth} 证据=${g.evidence.map((e) => e.type + (e.key ? `:${e.key}` : '') + (e.bindingId ? `:${e.bindingId}` : '')).join(' + ')}`);
  }
  for (const cr of m.contactReviews) L.push(`  人工复核 ${cr.reviewId} [${cr.type}] ${cr.contactKey} 涉及 [${cr.accountIds.join(', ')}] → ${cr.action}`);
  L.push(`  关联表写入 ${m.applied.created} 条新关联（幂等跳过 ${m.applied.idempotent}）`);
  L.push(`  订单保全：${m.orderPartition.preserved ? 'PASS' : 'FAIL'}，原表 ${m.orderPartition.totalOrders} 单 / ${fen(m.orderPartition.totalAmountFen)}，分区后订单 ID 集合完全一致`);
  for (const v of m.orderPartition.views) {
    if (v.orderCount === 0) continue;
    L.push(`    主账号 ${v.masterAccountId.padEnd(14)} 成员[${v.memberAccountIds.join(',')}] 订单 ${v.orderCount} 笔 合计 ${fen(v.totalAmountFen)}：${v.orderIds.join(', ')}`);
  }
  L.push('');
  const c = r.cohort;
  L.push('【队列统计（N=' + c.n + '，固定 seed=' + r.seed + '）】');
  L.push(`  重复账号率式子：${c.duplicateRateFormula.expression}`);
  L.push(`    pDual=${c.duplicateRateFormula.pDualClient} × pUnnorm=${c.duplicateRateFormula.pUnnormalizedAmongDual} = ${pct(c.duplicateRateFormula.product)}（锚点 7%，20% 区间 [5.6%, 8.4%]：${c.duplicateRateFormula.within20Percent ? 'PASS' : 'FAIL'}）`);
  L.push(`    队列实测 dual&未归一 占比 = ${pct(c.realized.dualUnnormalizedShare)}（双端占比实测 ${pct(c.realized.dualClientShare)}，条件未归一 ${pct(c.realized.unnormalizedAmongDual)}）`);
  const e = c.emailMismerge;
  L.push(`  邮箱误合式子：${e.expression}`);
  L.push(`    空值占比 rNull=${pct(e.rNull)}（${e.emptyCount}/${c.n}）× 空桶异用户概率 pOverlap=${pct(e.pUserOverlap)}（${e.emptyMismerged}/${e.emptyCount}）= 风险 ${pct(e.formulaRisk)}`);
  L.push(`    旧邮箱策略实测误合决策 ${e.mismergedDecisions}/${c.n} = ${pct(e.empiricalMismergeRate)}；新空值排除策略空值路径误合 = ${e.nullSafePolicy.mismerged}（排除空键 ${e.nullSafePolicy.emptyExcluded} 个）`);
  L.push('');
  const M = r.loginModels;
  L.push('【两种登录模型对照（同一队列与漏斗参数）】');
  for (const [key, name] of [['direct_subject_create', 'A 第三方标识直接建账号'], ['register_then_bind', 'B 先注册再绑定']]) {
    const x = M[key];
    L.push(`  ${name}`);
    L.push(`    转化 ${x.converted}/${c.n} = ${pct(x.conversionRate)}；重复账号 ${x.dupPersons}（占转化用户 ${pct(x.duplicateRate)}，占队列 ${pct(x.dupShareOfCohort)}）`);
  }
  const rk = M.ranking;
  L.push(`  按转化率排序：${rk.byConversionDesc.join(' > ')}`);
  L.push(`  按重复率升序：${rk.byDuplicateRateAsc.join(' > ')}`);
  L.push(`  期望成本（权重 wLost=${rk.weights.lostConversionUser}, wDup=${rk.weights.duplicateAccount}, wMismerge=${rk.weights.mismergedAccount}）：A=${rk.costs.direct_subject_create}，B=${rk.costs.register_then_bind}`);
  L.push(`  重复账号代价盈亏平衡点 wDup*=${rk.breakEvenDuplicateCost === null ? 'n/a' : rk.breakEvenDuplicateCost.toFixed(2)}（低于此值 A 更优）`);
  L.push(`  敏感性：`);
  for (const s of rk.sensitivity) L.push(`    wDup=${String(s.duplicateAccountWeight).padStart(2)}：成本 A=${s.costDirect} B=${s.costRegisterBind} → 选 ${s.chosen === 'direct_subject_create' ? 'A 直接建号' : 'B 先注册再绑'}`);
  L.push(`  裁决：${rk.chosen === 'direct_subject_create' ? '选 A（第三方标识直接建号 + 归一/空值/绑定/合并兜底）' : '选 B（先注册再绑定）'}`);
  L.push('');
  L.push(`结果: ${r.acceptance.allOk ? 'PASS — 三个结论落地，双次重放归属一致，订单保全' : 'FAIL — 见检查项'}`);
  L.push('============================================================');
  return L.join('\n') + '\n';
}
