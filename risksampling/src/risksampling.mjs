
// 人工审核抽检：固定比例对新商家和头部商家一视同仁，但风险完全不同。
// 风险分由三项加权定出：违规历史、类目风险、价格偏离度；
// 分数越高抽样率越高、人工名额分配越多，高风险商家覆盖率随之上去。

export const DEFAULT_WEIGHTS = { history: 0.4, category: 0.3, price: 0.3 };

// 类目风险基线（0..1），可由风控配置按类目表覆盖
export const DEFAULT_CATEGORY_RISK = {
  食品: 0.85,
  保健食品: 0.9,
  化妆品: 0.75,
  母婴用品: 0.6,
  数码家电: 0.5,
  家电: 0.45,
  服装: 0.35,
  家居: 0.3,
  图书: 0.2,
  其他: 0.4,
};

export function clamp01(x) {
  return Math.min(1, Math.max(0, Number(x) || 0));
}

// 违规历史因子：次数线性增长，达到饱和次数即满分（惯犯）
export function historyFactor(violations, { saturation = 5 } = {}) {
  return clamp01((Number(violations) || 0) / saturation);
}

// 类目因子：查表，未知类目走保守默认值
export function categoryFactor(category, { table = DEFAULT_CATEGORY_RISK, unknown = 0.4 } = {}) {
  if (category == null) return unknown;
  return table[category] ?? unknown;
}

// 价格偏离因子：与参考价的相对偏差除以饱和阈值（默认偏离 50% 即满分）
export function priceFactor(price, referencePrice, { cap = 0.5 } = {}) {
  const p = Number(price);
  const r = Number(referencePrice);
  if (!Number.isFinite(p) || !Number.isFinite(r) || r <= 0) return 0;
  const deviation = Math.abs(p - r) / r;
  return clamp01(deviation / cap);
}

// 三项加权风险分，权重按总和归一（允许只配部分维度）
export function riskScore(merchant, policy = {}) {
  const weights = { ...DEFAULT_WEIGHTS, ...(policy.weights ?? {}) };
  const wSum = (weights.history ?? 0) + (weights.category ?? 0) + (weights.price ?? 0);
  if (wSum <= 0) return 0;
  const h = historyFactor(merchant.violations ?? merchant.history ?? 0, policy.historyOptions);
  const c = categoryFactor(merchant.category, { table: policy.categoryTable, unknown: policy.unknownCategory });
  const p = priceFactor(merchant.price, merchant.referencePrice ?? merchant.refPrice, policy.priceOptions);
  return clamp01(
    (h * (weights.history ?? 0) + c * (weights.category ?? 0) + p * (weights.price ?? 0)) / wSum,
  );
}

// 固定比例基线：所有商家同一个抽样率
export function fixedSampleRate(rate = 0.1) {
  return clamp01(rate);
}

// 风险差异化抽样率：保底 base + 风险分 * boost，封顶 1
export function riskSampleRate(score, { base = 0.05, boost = 0.5 } = {}) {
  return clamp01(base + boost * clamp01(score));
}

// 单次抽检判定；rng 可注入以便测试与回放
export function shouldSample(merchant, policy = {}, rng = Math.random) {
  const score = riskScore(merchant, policy);
  const rate = policy.fixed
    ? fixedSampleRate(policy.rate ?? 0.1)
    : riskSampleRate(score, policy);
  const roll = rng();
  return { sampled: roll < rate, rate, score, roll };
}

// 按风险分降序排列，作为人工审核队列优先级（同分按 id 稳定排序）
export function prioritize(merchants, policy = {}) {
  return merchants
    .map((m) => ({ ...m, score: riskScore(m, policy) }))
    .sort((a, b) => b.score - a.score || String(a.id).localeCompare(String(b.id)));
}

// 把有限的人工审核名额按风险权重分配到商家：weight = 1 + weightK * score。
// 先用按比例取整，再用最大余数法分剩余名额，保证配额之和恰为 target。
export function planSlots(merchants, target, { weightK = 4 } = {}) {
  if (!Array.isArray(merchants) || merchants.length === 0 || target <= 0) return [];
  const items = merchants.map((m) => ({ id: m.id, score: riskScore(m), weight: 1 + weightK * riskScore(m) }));
  const totalWeight = items.reduce((s, x) => s + x.weight, 0);
  const raw = items.map((x) => (target * x.weight) / totalWeight);
  const quota = raw.map((r) => Math.floor(r));
  let remaining = target - quota.reduce((s, q) => s + q, 0);
  const order = raw
    .map((r, i) => ({ i, frac: r - Math.floor(r) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  let cursor = 0;
  while (remaining > 0) {
    quota[order[cursor % order.length].i] += 1;
    remaining -= 1;
    cursor += 1;
  }
  return items.map((x, i) => ({ id: x.id, score: x.score, weight: x.weight, quota: quota[i] }));
}

// 确定性伪随机（mulberry32），让覆盖率对比可复现
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 蒙特卡洛模拟每个商家在 trials 轮抽检中的被抽中覆盖率
export function simulateCoverage(merchants, rateFor, { trials = 1000, rng = Math.random } = {}) {
  const counts = new Map(merchants.map((m) => [m.id, 0]));
  for (let t = 0; t < trials; t++) {
    for (const m of merchants) {
      if (rng() < rateFor(m)) counts.set(m.id, counts.get(m.id) + 1);
    }
  }
  return merchants.map((m) => ({ id: m.id, score: riskScore(m), coverage: counts.get(m.id) / trials }));
}

// 对比固定比例与风险加权两种策略下高风险商家的覆盖率
export function comparePolicies(merchants, { trials = 2000, seed = 20261207, fixed = 0.1, riskPolicy = {} } = {}) {
  const fixedRows = simulateCoverage(merchants, () => fixed, { trials, rng: mulberry32(seed) });
  const riskRows = simulateCoverage(
    merchants,
    (m) => riskSampleRate(riskScore(m, riskPolicy), riskPolicy),
    { trials, rng: mulberry32(seed + 1) },
  );
  const highIds = merchants.filter((m) => riskScore(m, riskPolicy) >= 0.6).map((m) => m.id);
  const avg = (rows, ids) =>
    ids.length ? rows.filter((r) => ids.includes(r.id)).reduce((s, r) => s + r.coverage, 0) / ids.length : 0;
  const overall = (rows) => rows.reduce((s, r) => s + r.coverage, 0) / rows.length;
  const fixedHigh = avg(fixedRows, highIds);
  const riskHigh = avg(riskRows, highIds);
  return {
    highRiskIds: highIds,
    fixed: { highRiskCoverage: fixedHigh, overallCoverage: overall(fixedRows) },
    risk: { highRiskCoverage: riskHigh, overallCoverage: overall(riskRows) },
    uplift: riskHigh - fixedHigh,
  };
}
