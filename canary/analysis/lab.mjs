// 灰度实验量化结论模拟（无第三方依赖，node canary/analysis/lab.mjs）
// 1) 分桶稳定性判据：确定性 + 单调扩容 + 加盐迁移率 + 桶均匀性/最小档人数
// 2) 样本量：1/effect^2 公式 + 蒙特卡洛功效校验
// 3) 极端事件：绝对次数 / Poisson 计数检验
// 4) 分流依据对比：用户 id 哈希 vs 每请求随机，统计用户被来回切的次数

const N_USERS = 200000;

// ---------- 工具：两个哈希函数（旧函数与"加盐重分桶"的新函数） ----------
const fnv1a = (str) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
};
// murmur3 finalizer：雪崩混合，修掉 FNV 取模偏置
const mix32 = (h) => {
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16; return h >>> 0;
};
const hashOld = (id) => fnv1a(String(id));
const hashNew = (id) => fnv1a('salt:2026:' + String(id)); // 改函数 = 换盐，等价于一次全量重新分桶
const hashFixed = (id) => mix32(fnv1a(String(id)));        // 换算法：盐不变，加 finalizer（同样只能整体迁移）
const bucket = (h, B) => h % B;
const assign = (h, pct, B) => (pct <= 0 ? 'stable' : pct >= 100 ? 'canary' : bucket(h, B) < (pct / 100) * B ? 'canary' : 'stable');

// ---------- 确定性 PRNG，保证可复现 ----------
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(20261202);

const users = Array.from({ length: N_USERS }, (_, i) => 'u' + i);
const hOld = users.map(hashOld);
const hNew = users.map(hashNew);

const line = (s = '') => console.log(s);
const pct = (x) => (100 * x).toFixed(2) + '%';

// ========== 1. 分桶稳定性判据 ==========
line('================ 1. 分桶稳定性判据 ================');

// 1a. 确定性：同一输入多次哈希一致
const deterministic = users.every((u) => hashOld(u) === hashOld(u) && assign(hashOld(u), 30, 10000) === assign(hashOld(u), 30, 10000));
line(`判据1 确定性（同输入永远同桶）: ${deterministic ? 'PASS' : 'FAIL'}`);

// 1b. 单调性：灰度比例从 1% 升到 100%，每个用户只允许 stable->canary 单向跳，不允许回跳
let backJumps = 0, monotone = true;
for (let i = 0; i < N_USERS; i++) {
  let prev = 'stable';
  for (let p = 1; p <= 100; p++) {
    const cur = assign(hOld[i], p, 10000);
    if (prev === 'canary' && cur === 'stable') { backJumps++; monotone = false; }
    prev = cur;
  }
}
line(`判据2 单调扩容（放量过程无 canary->stable 回跳）: ${monotone ? 'PASS' : 'FAIL'}，回跳次数=${backJumps}`);

// 1c. 改哈希函数 = 加盐重分桶：量化一次迁移的翻转率
let flipped = 0;
for (let p of [10, 30, 50]) {
  flipped = 0;
  for (let i = 0; i < N_USERS; i++) {
    if (assign(hOld[i], p, 10000) !== assign(hNew[i], p, 10000)) flipped++;
  }
  const expected = 2 * (p / 100) * (1 - p / 100); // 两个独立哈希下分到不同边的理论概率
  line(`判据3 加盐迁移 灰度=${p}%: 实际翻转 ${pct(flipped / N_USERS)}，理论值 ${pct(expected)}（一次全量迁移，不可热改）`);
}

// 1d. 桶均匀性：卡方检验（B 桶，期望每桶 N/B 人）；注意每桶人数偏少（<5）时卡方本身失效
function chiUniform(hashes, B) {
  const cnt = new Array(B).fill(0);
  for (const h of hashes) cnt[h % B]++;
  const e = N_USERS / B;
  const chi = cnt.reduce((s, c) => s + (c - e) ** 2 / e, 0);
  // 自由度 B-1 的 0.95 分位近似（Wilson–Hilferty）
  const k = B - 1;
  const crit = k * (1 - 2 / (9 * k) + 1.645 * Math.sqrt(2 / (9 * k))) ** 3;
  return { chi, crit, pass: chi < crit, maxDev: (Math.max(...cnt) - e) / e, perBucket: e };
}
line('判据4 桶均匀性（卡方<临界为 PASS；每桶<5 人时卡方失效，只能看最满桶相对偏差 ~1/sqrt(N/B)）：');
for (const B of [100, 1000, 10000]) {
  const raw = chiUniform(hOld, B);
  const fixed = chiUniform(users.map(hashFixed), B);
  line(`  B=${B} 每桶期望 ${raw.perBucket.toFixed(0)} 人: 现有FNV 卡方=${raw.chi.toFixed(0)}/${raw.crit.toFixed(0)} ${raw.pass ? 'PASS' : 'FAIL'}(最满桶${pct(raw.maxDev)}) | 加finalizer 卡方=${fixed.chi.toFixed(0)}/${fixed.crit.toFixed(0)} ${fixed.pass ? 'PASS' : 'FAIL'}(最满桶${pct(fixed.maxDev)})`);
}
line('  -> 现有实现对连续 ID 在 B=500~5000 取模有结构性偏置（换盐无效，需加雪崩混合）；B=10000 每桶仅 20 人时卡方失去检验力，只看相对偏差。');

// 1e. 最小档人数：最小可观测比例 r 的倒数定桶数，且每档期望人数 >= 30（正态近似下限）
line('判据5 桶数 B ≈ 1/r（r=最小可观测比例），且 N/B >= 30，否则该档分不到人/噪声过大：');
for (const r of [0.05, 0.01, 0.001]) {
  const B = Math.round(1 / r);
  const perBucket = N_USERS / B;
  line(`  r=${pct(r)} -> B≈${B}，每档期望 ${perBucket.toFixed(0)} 人 ${perBucket >= 30 ? 'OK' : '<< 30，桶太细，需更多用户或减小 B'}`);
}

// ========== 2. 样本量估计 ==========
line();
line('================ 2. 样本量估计 n = 2(zα/2+zβ)^2 / Δ^2 ================');
const z = 1.96 + 0.84; // alpha=0.05 双侧, power=0.8
const minSamples = (d) => Math.ceil((2 * z * z) / (d * d));

// 蒙特卡洛：两比例 z 检验，验证公式给的 n 实际功效是否 ≈ 0.8
function mcPowerTwoProp(nPerArm, p0, p1, reps = 4000) {
  let reject = 0;
  for (let t = 0; t < reps; t++) {
    let x0 = 0, x1 = 0;
    for (let i = 0; i < nPerArm; i++) { x0 += rnd() < p0; x1 += rnd() < p1; }
    const q0 = x0 / nPerArm, q1 = x1 / nPerArm;
    const pp = (x0 + x1) / (2 * nPerArm);
    const se = Math.sqrt(2 * pp * (1 - pp) / nPerArm);
    if (Math.abs(q1 - q0) / se > 1.96) reject++;
  }
  return reject / reps;
}

for (const [p0, d] of [[0.05, 0.01], [0.05, 0.05], [0.05, 0.1]]) {
  const nBound = minSamples(d); // 方差上界（代码现状，保守）
  const p1 = p0 + d;
  const nExact = Math.ceil((z * z * (p0 * (1 - p0) + p1 * (1 - p1))) / (d * d)); // 已知基线的精确两比例公式
  const powerBound = mcPowerTwoProp(nBound, p0, p1);
  const powerExact = mcPowerTwoProp(nExact, p0, p1);
  line(`基线 p=${p0}, 效应 Δ=${pct(d)}: 上界公式 n/组=${nBound}(实测功效${powerBound.toFixed(2)})；精确公式 n/组=${nExact}(实测功效${powerExact.toFixed(2)}, 目标0.80)`);
}
line('注：代码里的 minSamples 是方差上界（保守，功效被推到 ~1.0）。已知基线 p 时用精确公式 n/组=(zα/2+zβ)^2·[p0(1-p0)+p1(1-p1)]/Δ^2，样本可省一半以上，两者都满足 1/Δ^2 缩放。');

// 分层加权示例：用户构成差异会冒充版本差异
line();
line('--- 分层/配对为什么必要（构成混杂的数值例子） ---');
const strata = [
  { w: 0.8, pCan: 0.02, pSta: 0.02 }, // 低频用户，两组真实错误率相同
  { w: 0.2, pCan: 0.10, pSta: 0.10 }, // 高频用户，真实错误率相同
];
// 灰度组混入了更多高频用户（构成不同）
const mixCan = [0.6, 0.4], mixSta = [0.9, 0.1];
const naiveCan = strata.reduce((s, g, i) => s + mixCan[i] * g.pCan, 0);
const naiveSta = strata.reduce((s, g, i) => s + mixSta[i] * g.pSta, 0);
const stdCan = strata.reduce((s, g) => s + g.w * g.pCan, 0); // 用统一权重（全人群构成）标准化
const stdSta = strata.reduce((s, g) => s + g.w * g.pSta, 0);
line(`朴素对比: 灰度 ${pct(naiveCan)} vs 稳定 ${pct(naiveSta)}，虚高差值 ${pct(naiveCan - naiveSta)}（纯构成差异，版本无差异）`);
line(`分层标准化后: ${pct(stdCan)} vs ${pct(stdSta)}，差值 ${pct(stdCan - stdSta)}（混杂消除）`);

// ========== 3. 极端事件：看绝对次数，不看比例 ==========
line();
line('================ 3. 极端事件（稀疏计数，Poisson 检验） ================');
// 稳定组基线计数率 λ0（每用户每期事件数），检验灰度是否升高
// Lanczos lgamma，用于精确 Poisson 概率（避免大 k 阶乘溢出）
function lgamma(x) {
  const g = 7, c = [0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - lgamma(1 - x);
  x -= 1;
  let a = c[0];
  for (let i = 1; i < g + 2; i++) a += c[i] / (x + i);
  const t = x + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}
const logPoisPMF = (k, mu) => k * Math.log(mu) - mu - lgamma(k + 1);
function poisTail(k0, mu) { // P(X >= k0)
  let s = 0;
  for (let k = k0; k < mu + 6 * Math.sqrt(mu) + 10; k++) s += Math.exp(logPoisPMF(k, mu));
  return Math.min(1, s);
}
// 精确法：报警线为整数 k0（X>=k0 报警）。对每个 k0 反解满足 H0 假阳性<=0.05 的最大 μ0，
// 再在该 μ0 下算 H1（均值 (1+r)μ0）的功效，取第一个功效>=0.8 的最小 k0。
function poissonExact(r) {
  const findMuForAlpha = (k) => { // tail(k, μ)=0.05 的 μ：μ 越大 tail 越大，故 tail>0.05 时降 μ
    let lo = 0.01, hi = 5000;
    for (let i = 0; i < 50; i++) {
      const mid = (lo + hi) / 2;
      if (poisTail(k, mid) > 0.05) hi = mid; else lo = mid;
    }
    return (lo + hi) / 2;
  };
  let best = null;
  for (let k = 1; k <= 400; k++) {
    const mu0 = findMuForAlpha(k); // 该报警线下允许的最大基线期望（再大假阳性超标）
    let cdf = 0; // H1（均值 (1+r)μ0）下 P(X < k)
    for (let j = 0; j < k; j++) cdf += Math.exp(logPoisPMF(j, (1 + r) * mu0));
    const power = 1 - cdf;
    if (power >= 0.8 && (!best || mu0 < best.mu0)) best = { k0: k, mu0, power };
  }
  return best;
}
line('相对升高 r 时，每组至少要攒到的基线事件绝对次数 μ0（精确 Poisson 检验，α=0.05 单侧、功效≥0.80）：');
for (const r of [1.0, 0.5, 0.2]) {
  const { k0, mu0, power } = poissonExact(r);
  const lambda0 = 1e-4;
  line(`  r=${pct(r)}: 报警线 k0=${k0} 次，需要基线事件数 μ0≈${Math.ceil(mu0)} 次；若 λ0=1e-4/用户/期，需暴露 E≈${Math.ceil(mu0 / lambda0).toLocaleString()} 用户-期；理论功效=${power.toFixed(2)}`);
}
// 蒙特卡洛复核精确解
function poissonMC(r, reps = 8000) {
  const { k0, mu0 } = poissonExact(r);
  const sample = (mu) => { const L = Math.exp(-mu); let k = 0, p = 1; do { k++; p *= rnd(); } while (p > L); return k - 1; };
  let reject = 0;
  for (let t = 0; t < reps; t++) if (sample((1 + r) * mu0) >= k0) reject++;
  let alpha = 0;
  for (let t = 0; t < reps; t++) if (sample(mu0) >= k0) alpha++;
  return { power: reject / reps, alpha: alpha / reps };
}
for (const r of [1.0, 0.5, 0.2]) {
  const m = poissonMC(r);
  line(`  r=${pct(r)} 蒙特卡洛复核: 实测功效=${m.power.toFixed(2)}，假阳性率=${m.alpha.toFixed(3)}（应≤0.05）`);
}
line('零事件也能判：稳定组 μ0 期内 0 次时，灰度组出现 k 次的 Poisson 上侧概率 e^-μ0·Σμ0^j/j!，k 使该概率 <0.05 即报警。');
line('实操：稳定组计数建上控限 μ0+1.96√μ0，灰度组绝对次数越限即回滚；比例在分母事件 <30 时完全不可用。');

// ========== 4. 两种分流依据对比 ==========
line();
line('================ 4. 用户 id 哈希 vs 每请求随机（来回切次数） ================');
const N_REQ = 400000;
const P_CAN = 0.3;

// 用户活跃度幂律：少数用户发大量请求
const weights = users.map((_, i) => 1 / Math.pow(i + 1, 0.8));
const wSum = weights.reduce((a, b) => a + b, 0);
const cum = [];
let acc = 0;
for (const w of weights) { acc += w / wSum; cum.push(acc); }
function pickUser() {
  const x = rnd();
  let lo = 0, hi = N_USERS - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid] < x) lo = mid + 1; else hi = mid; }
  return lo;
}

function simulate(sticky) {
  const lastSide = new Array(N_USERS).fill(null);
  const switches = new Array(N_USERS).fill(0);
  const reqSide = new Array(N_REQ);
  for (let t = 0; t < N_REQ; t++) {
    const u = pickUser();
    const side = sticky ? assign(hOld[u], P_CAN * 100, 10000) : (rnd() < P_CAN ? 'canary' : 'stable');
    if (lastSide[u] !== null && lastSide[u] !== side) switches[u]++;
    lastSide[u] = side;
    reqSide[t] = side;
  }
  const usersTouched = lastSide.filter((s) => s !== null).length;
  const totalSwitch = switches.reduce((a, b) => a + b, 0);
  const switchers = switches.filter((s) => s > 0).length;
  // 灰度侧实际流量占比（检查偏倚）
  const canTraffic = reqSide.filter((s) => s === 'canary').length / N_REQ;
  return { totalSwitch, switchers, usersTouched, canTraffic };
}

const rHash = simulate(true);
const rRand = simulate(false);
line(`请求总数=${N_REQ}, 用户数=${N_USERS}, 目标灰度比例=${pct(P_CAN)}（活跃度幂律分布）`);
line(`按用户 id 哈希 : 总切换 ${rHash.totalSwitch} 次, 被切过的用户 ${rHash.switchers}/${rHash.usersTouched}, 灰度实际流量 ${pct(rHash.canTraffic)}`);
line(`按请求随机     : 总切换 ${rRand.totalSwitch} 次, 被切过的用户 ${rRand.switchers}/${rRand.usersTouched}, 灰度实际流量 ${pct(rRand.canTraffic)}`);
line(`切换次数比值（随机/哈希）= ${(rRand.totalSwitch / Math.max(1, rHash.totalSwitch)).toFixed(1)}x -> 选切换次数少的：${rHash.totalSwitch <= rRand.totalSwitch ? '用户 id 哈希' : '请求随机'}`);
line('附：请求随机还会让同一用户的会话同时落在两个版本上（缓存/状态不一致），且高活跃用户被切概率最高，污染最严重。');
