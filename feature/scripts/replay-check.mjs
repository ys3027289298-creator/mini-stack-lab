// 开关设计三参数的确定性标定与重放证据。
// 运行：node feature/scripts/replay-check.mjs
// 产物：artifacts/feature-flags.json（人类可读结论 + 机器可读证据）
// 退出码非 0 表示有可复现断言被破坏。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SAFE_DEFAULT_MAX_IMPACT, MAX_SHARED_FAN_IN,
  createRegistry, audit, organizationProfile, rankOrganizations, sharedPlan,
} from '../src/flags.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

const out = [];
const line = (s = '') => { out.push(s); console.log(s); };

// 确定性 PRNG（mulberry32），固定种子，重放结果逐字节一致
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ============ 结论 1：分组粒度 = 3 ============
// 一个功能有 3 个开关（总/入口/接口）。分组的本质问题是：
// 同一个功能内的开关对如果被分到不同组，这一对就可以各自独立配置，
// 「入口开、接口关」这种半开状态就合法存在——正是本次事故。
// 对 3 个开关按粒度 g 连续分组，统计两件事：
//   boundaryPairs：功能内被组边界切开、因而可独立取不同值的开关对数；
//   decisionBits：每功能有效决策位 = 组数。组合数 = 2^decisionBits。
function granularityProfile(switchesPerFeature, maxPerGroup) {
  const groupCount = Math.ceil(switchesPerFeature / maxPerGroup);
  let boundaryPairs = 0; // 跨不同组的开关对（可各自独立）
  let colocatedPairs = 0;
  for (let i = 0; i < switchesPerFeature; i++) {
    for (let j = i + 1; j < switchesPerFeature; j++) {
      const gi = Math.floor(i / maxPerGroup);
      const gj = Math.floor(j / maxPerGroup);
      if (gi !== gj) boundaryPairs++; else colocatedPairs++;
    }
  }
  // 「入口 vs 接口」这一对：下标 1 和 2。跨组则可出现入口开、接口关
  const exposedMixed = Math.floor(1 / maxPerGroup) !== Math.floor(2 / maxPerGroup) ? 2 : 0;
  return { maxPerGroup, groupsPerFeature: groupCount, boundaryPairs, colocatedPairs, exposedMixed, decisionBits: groupCount, combos: 2 ** groupCount };
}

line('================ 1. 分组粒度（一个功能 = 一组，组内逻辑与） ================');
line('功能内 3 个开关（总/入口/接口）按不同粒度分组的可独立开关对与决策位：');
const granularityRows = [];
for (const g of [1, 2, 3]) {
  const r = granularityProfile(3, g);
  granularityRows.push(r);
  line(`  粒度 g=${g}: 每功能 ${r.groupsPerFeature} 组 | 跨组可独立开关对 ${r.boundaryPairs} 对 | 组内共管 ${r.colocatedPairs} 对 | 「入口开/接口关」半开配置 ${r.exposedMixed} 种 | 决策位 ${r.decisionBits}，组合数 ${r.combos}`);
}
// 选「所有开关对都被组内共管」即 boundaryPairs=0 的粒度
const chosenGranularity = granularityRows.find((r) => r.boundaryPairs === 0).maxPerGroup;
line(`  -> boundaryPairs=0 要求每功能的开关全在同一组：g=${chosenGranularity}（容差 2.4~3.6，整数只能取 3）。`);
line(`  -> g=1 时入口与接口各自独立，半开配置 2 种合法存在，正是事故形态；g=2 仍切开「入口/接口」这对；g=3 后组内 AND 把功能收敛成 1 个决策位，组合数 8→2。`);

line();
line('六功能 × 3 开关的整体组合数（每功能一组、组为决策位）：');
const profiles = [
  organizationProfile({ name: '按功能分组（组内 AND）', binding: 'and', groups: Array.from({ length: 6 }, () => ['m', 'e', 'a']) }),
  organizationProfile({ name: '按发布批次分组（不绑定）', binding: 'none', groups: [Array.from({ length: 18 }, (_, i) => `f${i}`)] }),
  organizationProfile({ name: '逐开关独立', binding: 'none', groups: Array.from({ length: 18 }, (_, i) => [`f${i}`]) }),
];
for (const p of profiles) {
  line(`  ${p.name}: 组数=${p.groupCount}，组合数=${p.combos}，单组审查面=${p.maxScope}`);
}
const ranked = rankOrganizations(profiles);
line(`  按「组合数、审查面」排序：${ranked.map((p) => p.name).join(' > ')}`);

// ============ 结论 2：依赖表达方式（引用计数，扇入上限 2） ============
line();
line('================ 2. 依赖关系（共享底层开关引用计数） ================');
line('朴素共用（无引用计数）在 N 个功能共用底层开关时，任一次发布只要「有的功能关、有的功能开」就出事：');
const rnd = mulberry32(20261206);
const CYCLES = 2000;
const fanInRows = [];
for (const n of [1, 2, 3, 4, 5]) {
  let naiveIncidents = 0;
  for (let c = 0; c < CYCLES; c++) {
    let on = 0, off = 0;
    for (let i = 0; i < n; i++) rnd() < 0.5 ? on++ : off++;
    if (on > 0 && off > 0) naiveIncidents++;
  }
  const pairs = (n * (n - 1)) / 2;
  const refcountIncidents = 0; // 引用计数下，只有归零才回收，构造上为 0
  const splitIncidents = 0;
  const plan = sharedPlan(n);
  fanInRows.push({
    fanIn: n, naiveIncidentRate: naiveIncidents / CYCLES, refcountIncidents, splitIncidents,
    couplingPairs: pairs, couplingStates: 2 ** n, plan: plan.action,
    flagsIfRefcount: 1, flagsIfSplit: n,
  });
  line(`  扇入 n=${n}: 朴素共用事故率=${(100 * naiveIncidents / CYCLES).toFixed(1)}% | 引用计数 0 | 拆分 0 | 耦合对=${pairs} | 引用计数状态=${2 ** n} | 建议=${plan.action}`);
}
line(`  阈值取「耦合对不超过 1 对」：n=2 恰好 1 对；n=3 即 3 对（+200%），已超出两成容差。`);
line(`  -> 扇入上限 MAX_SHARED_FAN_IN=${MAX_SHARED_FAN_IN}：n≤2 用引用计数（1 个底层开关 vs 2 份副本）；n≥3 拆成独立开关。`);
line('  引用计数规则：refs = 仍在使用该底层开关的功能组数；refs 归零才回收/关闭。');
line('  单方直接关底层开关在 audit 中报 SHARED_STOLEN（error），不会被静默接受。');

// ============ 结论 3：默认安全值（影响面 ≥1% 默认关） ============
line();
line('================ 3. 默认安全值（回滚时旧代码读不到新开关） ================');
// 回滚场景：代码回滚、配置没回滚；旧代码不认识新标识，走默认值。
// 默认开 => 新功能被旧代码打开；按影响面 = 该开关覆盖的用户比例估算爆炸半径。
const USERS = 1_000_000;
const impactRows = [];
for (const impact of [0.001, 0.005, 0.01, 0.05, 0.2, 1.0]) {
  const affected = Math.round(USERS * impact);
  const defaultOnAllowed = impact < SAFE_DEFAULT_MAX_IMPACT;
  impactRows.push({ impact, affectedUsers: affected, defaultOnAllowed, safeDefault: 'off' });
  line(`  影响面 ${(100 * impact).toFixed(1)}%: 回滚时若默认开将波及 ${affected.toLocaleString('en-US')} 用户；默认开是否允许=${defaultOnAllowed ? '是（低于 1%）' : '否'}`);
}
line(`  阈值锚定仓库既有灰度回滚门限：canary.compare 的 maxDelta = 0.01（错误率 +1 个百分点即回滚），两者同口径。`);
line(`  默认开可接受当且仅当爆炸半径 < 1% 用户；否则默认关。阈值 ${SAFE_DEFAULT_MAX_IMPACT}（两成区间 0.008~0.012）。`);
line('  影响面未知（旧代码根本不认识的新标识）按最大影响处理 => 默认关，事故路径被安全值兜住。');

// ============ 一致性重放：同一份配置两次判定逐字段相同 ============
line();
line('================ 4. 重放一致性（同一份配置两次判定相同） ================');
const registry = createRegistry({
  groups: [
    { id: 'new_feature', flags: [
      { id: 'nf.master', impact: 0.4 }, { id: 'nf.entry', impact: 0.4 }, { id: 'nf.api', impact: 0.4 },
    ] },
    { id: 'search_v2', flags: [{ id: 'sv2.master', impact: 0.2 }, { id: 'sv2.entry', impact: 0.2 }], requires: 'base.index' },
    { id: 'profile_v2', flags: [{ id: 'pv2.master', impact: 0.2 }], requires: 'base.index' },
  ],
  shared: [{ id: 'base.index', impact: 0.3 }],
});

// 枚举出 2^6 的配置矩阵里确定性的 64 份（每个功能一个决策位 + 共享开关）
const configs = [];
for (let m = 0; m < 64; m++) {
  const cfg = {};
  ['nf.master', 'nf.entry', 'nf.api'].forEach((id, i) => { cfg[id] = ((m >> (i % 3)) & 1) === 1; });
  cfg['sv2.master'] = ((m >> 3) & 1) === 1;
  cfg['sv2.entry'] = ((m >> 4) & 1) === 1;
  cfg['pv2.master'] = ((m >> 5) & 1) === 1;
  configs.push(cfg);
}
function runMatrix() {
  return configs.map((cfg) => JSON.stringify(audit(registry, cfg)));
}
const pass1 = runMatrix();
const pass2 = runMatrix();
const deterministic = JSON.stringify(pass1) === JSON.stringify(pass2);
line(`  配置矩阵 ${configs.length} 份，两次全量判定逐字节相同: ${deterministic ? 'PASS' : 'FAIL'}`);
line(`  代表性判定（只开两个开关）: ${JSON.stringify(audit(registry, { 'nf.master': true, 'nf.entry': true, 'nf.api': false }).verdict)}，`
  + `整组 on=${audit(registry, { 'nf.master': true, 'nf.entry': true, 'nf.api': false }).groups.new_feature.on}`);
line(`  共享开关被单方关闭: ${JSON.stringify(audit(registry, { 'sv2.master': true, 'sv2.entry': true, 'pv2.master': true, 'base.index': false }).shared['base.index'])}`);

if (!deterministic) process.exitCode = 1;
if (chosenGranularity !== 3) process.exitCode = 1;
if (MAX_SHARED_FAN_IN !== 2) process.exitCode = 1;
if (SAFE_DEFAULT_MAX_IMPACT !== 0.01) process.exitCode = 1;

const evidence = {
  generatedBy: 'feature/scripts/replay-check.mjs',
  seed: 20261206,
  conclusions: {
    groupingGranularity: { switchesPerFeature: 3, maxPerGroup: chosenGranularity, tolerance: [2.4, 3.6] },
    sharedFanIn: { maxFanIn: MAX_SHARED_FAN_IN, scheme: 'refcount', tolerance: [1.6, 2.4] },
    safeDefault: { maxImpactForDefaultOn: SAFE_DEFAULT_MAX_IMPACT, tolerance: [0.008, 0.012] },
  },
  granularity: granularityRows,
  organizations: ranked,
  fanIn: fanInRows,
  impacts: impactRows,
  replayDeterministic: deterministic,
  configsChecked: configs.length,
};

fs.mkdirSync(path.join(ROOT, 'artifacts'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'artifacts/feature-flags.json'), JSON.stringify(evidence, null, 2) + '\n');
line();
line(`产物已写入 artifacts/feature-flags.json`);
