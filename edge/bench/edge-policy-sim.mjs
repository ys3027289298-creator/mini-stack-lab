// edge 三参数标定仿真（确定性，固定种子，无外部依赖）：
//   1) 命中率门槛：按题面摊薄公式反解各地 h*，取最苛刻地域 -> 0.75
//   2) 保活时长：泊松到达下命中率随 T 的扫描 + 反解目标 T，设计密度点取 300s
//   3) 突发阈值：60s 环比窗口的泊松噪声误触发率 + 不同突发倍数的检出率 -> +100%（翻倍）
// 运行：node edge/bench/edge-policy-sim.mjs
// 输出：artifacts/edge-policy-sim.json（全表）、artifacts/edge-policy.json（三数结论）
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  REGION_ORIGIN_LATENCY_MS,
  HOT_EDGE_LATENCY_MS,
  COLD_START_LATENCY_MS,
  HIT_RATE_GATE,
  KEEP_ALIVE_MS,
  BURST_GROWTH_THRESHOLD,
  BURST_HOLD_MS,
  averageEdgeLatency,
  breakEvenHitRate,
  fleetHitRateGate,
  warmHitProbability,
  keepAliveForHitTarget,
  isBurstRate,
} from '../src/edge.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ART_DIR = path.join(ROOT, 'artifacts');
mkdirSync(ART_DIR, { recursive: true });

// 可复现的伪随机数（mulberry32）
function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
// 泊松采样（Knuth），lambda 最大几百，循环足够
function poisson(rng, lambda) {
  if (lambda <= 0) return 0;
  const L = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do {
    k += 1;
    p *= rng();
  } while (p > L);
  return k - 1;
}
// 泊松过程的相邻间隔（秒）：Exp(lambda)
function expGaps(rng, lambdaPerSec, horizonSec) {
  const gaps = [];
  let t = 0;
  while (t < horizonSec) {
    const g = -Math.log(1 - rng()) / lambdaPerSec;
    t += g;
    if (t <= horizonSec) gaps.push(g);
  }
  return gaps;
}
const round = (x, n = 4) => Number(x.toFixed(n));

// ---------- A. 命中率门槛：反解 + 灵敏度 ----------
const fleet = fleetHitRateGate();
const breakEvenTable = fleet.rows.map((r) => ({
  region: r.region,
  originMs: r.originMs,
  hotMs: HOT_EDGE_LATENCY_MS,
  coldMs: COLD_START_LATENCY_MS,
  hMin: round(r.hMin, 4),
  edgeColdBeatsOrigin: COLD_START_LATENCY_MS <= r.originMs,
}));
// 冷启动区间 [200,300] × 热延迟 [10,30] 下国内 h* 的包络
const cnSensitivity = [];
for (const coldMs of [200, 240, 250, 300]) {
  for (const hotMs of [10, 20, 30]) {
    cnSensitivity.push({ coldMs, hotMs, hMinCn: round(breakEvenHitRate({ originMs: 80, coldMs, hotMs }), 4) });
  }
}
const latencyCurve = [0, 0.5, 0.6321, HIT_RATE_GATE, round(fleet.hMin, 4)].map((h) => ({
  hitRate: h,
  avgEdgeMs: round(averageEdgeLatency({ hitRate: h }), 2),
  beatsCnOrigin80: averageEdgeLatency({ hitRate: h }) < 80,
}));

// ---------- B. 保活时长扫描（蒙特卡洛 + 解析） ----------
const HORIZON_SEC = 24 * 3600;
const KEEPALIVE_SWEEP_SEC = [5, 15, 30, 60, 90, 120, 180, 240, 300, 360, 600, 900];
const DENSITIES = [0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 1.0]; // 请求/秒/节点：稀疏->密集
const keepAliveTable = [];
for (const lambda of DENSITIES) {
  const gaps = expGaps(mulberry32(0xed6e + Math.round(lambda * 1000)), lambda, HORIZON_SEC);
  const meanGapSec = gaps.reduce((a, g) => a + g, 0) / gaps.length;
  for (const tSec of KEEPALIVE_SWEEP_SEC) {
    const tMs = tSec * 1000;
    let warm = 0;
    let warmCoverSec = 0;
    for (const g of gaps) {
      if (g <= tSec) warm += 1;
      warmCoverSec += Math.min(tSec, g); // 该请求之后节点保持温热的时长
    }
    const mcHit = warm / gaps.length;
    const analyticHit = warmHitProbability({ ratePerSec: lambda, keepAliveMs: tMs });
    keepAliveTable.push({
      lambdaPerSec: lambda,
      meanGapSec: round(meanGapSec, 1),
      keepAliveSec: tSec,
      analyticHit: round(analyticHit, 4),
      mcHit: round(mcHit, 4),
      warmFractionCost: round(warmCoverSec / HORIZON_SEC, 4),
    });
  }
}
// 设计密度点：最稀疏区域的回收密度地板 ρ_min ≈ 0.005 req/s（平均约 200s 一个请求）
const DESIGN_RHO = 0.005;
const tMinForGateMs = keepAliveForHitTarget({ ratePerSec: DESIGN_RHO, hitGate: HIT_RATE_GATE });
const keepAliveDesignPoint = {
  designDensityPerSec: DESIGN_RHO,
  designMeanGapSec: round(1 / DESIGN_RHO, 0),
  targetHit: HIT_RATE_GATE,
  minKeepAliveMsForGate: round(tMinForGateMs, 0),
  chosenKeepAliveMs: KEEP_ALIVE_MS,
  chosenHitAnalytic: round(warmHitProbability({ ratePerSec: DESIGN_RHO, keepAliveMs: KEEP_ALIVE_MS }), 4),
  // 与门槛联动的密度阈值：ρ_th = -ln(1-h)/T
  densityThresholdPerSec: round(-Math.log(1 - HIT_RATE_GATE) / (KEEP_ALIVE_MS / 1000), 5),
  densityThresholdPerMin: round((-Math.log(1 - HIT_RATE_GATE) / (KEEP_ALIVE_MS / 1000)) * 60, 3),
};

// ---------- C. 突发阈值标定：环比窗口噪声 + 检出率 ----------
const WINDOW_SEC = 60;
const THRESHOLDS = [0.3, 0.5, 0.8, 1.0, 1.2, 1.5, 2.0]; // 环比增幅（小数）
// C1. 纯泊松噪声下 30 天的误触发（聚合速率 μ 个/窗口）
const noiseFalseTrips = [];
for (const mu of [10, 60]) {
  const days = 30;
  const buckets = days * 24 * 60; // 60s 一桶
  const rng = mulberry32(0xb057 + mu);
  let prev = poisson(rng, mu);
  const trips = Object.fromEntries(THRESHOLDS.map((b) => [b, 0]));
  let transitions = 0;
  for (let i = 1; i < buckets; i += 1) {
    const cur = poisson(rng, mu);
    const { growth } = isBurstRate({ currentRate: cur, previousRate: prev, growthThreshold: 999 });
    transitions += 1;
    for (const b of THRESHOLDS) {
      if (Number.isFinite(growth) ? growth >= b : cur > 0) trips[b] += 1;
    }
    prev = cur;
  }
  noiseFalseTrips.push({
    bucketsPerWindowSec: WINDOW_SEC,
    meanCountPerWindow: mu,
    aggregateRatePerSec: round(mu / WINDOW_SEC, 3),
    days,
    transitions,
    falseTripsPerDay: Object.fromEntries(THRESHOLDS.map((b) => [String(b), round(trips[b] / days, 3)])),
    extraWarmNodeSecondsPerDayAtHold300s: Object.fromEntries(
      THRESHOLDS.map((b) => [String(b), Math.round((trips[b] / days) * BURST_HOLD_MS / 1000)]),
    ),
  });
}
// C2. 突发倍数 -> 各阈值检出率（2000 次蒙特卡洛）
const BURST_MULTIPLIERS = [1.5, 2, 3, 5, 10];
const TRIALS = 2000;
const detectionTable = [];
for (const m of BURST_MULTIPLIERS) {
  for (const b of THRESHOLDS) {
    const rng = mulberry32(0xc0de + Math.round(m * 100) * 1000 + Math.round(b * 100));
    let detected = 0;
    for (let t = 0; t < TRIALS; t += 1) {
      const prev = poisson(rng, 30);
      const cur = poisson(rng, 30 * m);
      if (isBurstRate({ currentRate: cur, previousRate: prev, growthThreshold: b }).burst) detected += 1;
    }
    detectionTable.push({ burstMultiplier: m, impliedGrowth: m - 1, growthThreshold: b, detectionRate: round(detected / TRIALS, 4) });
  }
}
// 选定阈值的小结
const noise60 = noiseFalseTrips.find((n) => n.meanCountPerWindow === 60);
const noise10 = noiseFalseTrips.find((n) => n.meanCountPerWindow === 10);
const burstChoice = {
  chosenGrowthThreshold: BURST_GROWTH_THRESHOLD,
  chosenRatio: 1 + BURST_GROWTH_THRESHOLD,
  windowSec: WINDOW_SEC,
  detectorOps: '环比在区域/节点组聚合速率上计算（驱动回收的密度本就是聚合量）；60s 窗口内计数过少时（如单稀疏节点 μ≈10）'
    + '比率噪声极大，运营上要求上期窗口计数 >= 20 或对最近 3 个窗口取均值再算环比，避免泊松噪声误触发。',
  rationale: '取环比增幅 +100%（本期速率 >= 上期 2 倍）作为突发线：在舰队聚合密度（μ=60 计数/窗）下纯噪声误触发仅 '
    + `${noise60.falseTripsPerDay['1']} 次/天（B=0.8 为 ${noise60.falseTripsPerDay['0.8']}、B=1.2 为 ${noise60.falseTripsPerDay['1.2']}）；`
    + '3 倍及以上的剧烈突发单窗检出率 0.987~1.0，正是题面「平时低密度被回收、突发全打过去」的反例场景。'
    + '恰好在 2 倍边界时单窗检出约 0.52，这是计数噪声下比率阈值的固有现象，由上面的多窗平滑/最小计数解决，不改变阈值取值。'
    + `稀疏聚合（μ=10/窗）下 B=1.0 误触发高达 ${noise10.falseTripsPerDay['1']} 次/天，说明判定必须在聚合速率上做，不能在单个稀疏节点上做。`,
  detectionAtChosen: detectionTable
    .filter((r) => r.growthThreshold === BURST_GROWTH_THRESHOLD)
    .map((r) => ({ multiplier: r.burstMultiplier, detectionRate: r.detectionRate })),
};

// ---------- D. 突发反例的延迟账（直接用题面公式） ----------
const burstLatencyAccount = {
  cnOriginMs: REGION_ORIGIN_LATENCY_MS.cn,
  warmMs: HOT_EDGE_LATENCY_MS,
  coldMs: COLD_START_LATENCY_MS,
  allColdAvgMs: averageEdgeLatency({ hitRate: 0 }),
  allColdOverOriginRatio: round(averageEdgeLatency({ hitRate: 0 }) / REGION_ORIGIN_LATENCY_MS.cn, 2),
  atGateAvgMs: averageEdgeLatency({ hitRate: HIT_RATE_GATE }),
  atGateVsOrigin: round(averageEdgeLatency({ hitRate: HIT_RATE_GATE }) - REGION_ORIGIN_LATENCY_MS.cn, 2),
  note: '平时密度低、节点被回收后突发全打过来，波次内命中率趋 0，平均 250ms = 国内回源 80ms 的 3.1 倍；'
    + '守住 75% 门槛时平均 77.5ms，才略快于回源。突发兜底把「临时保留」接到环比翻倍判定上，避免回收-突发的错配。',
};

const sim = {
  meta: {
    task: 'edge 三参数标定：命中率门槛 / 保活时长 / 突发阈值',
    seed: 'fixed (mulberry32)',
    node: process.version,
    generatedAt: '2026-12-02',
    units: { latency: 'ms', rate: 'requests/second/node', time: 'ms in code, sec in tables' },
    assumptions: [
      '热节点就近延迟 hotMs=20ms（就近 PoP 单程，与 edge 测试夹具 cn->hk=20ms 同量级；灵敏度见 cnSensitivity）',
      '冷请求延迟 coldMs=250ms，取题面冷启动 200~300ms 中值',
      '到达过程按泊松建模（确定性种子仿真）；仓库无真实流量数据，密度设计点为建模取值',
    ],
  },
  partA_breakEven: { fleetGate: fleet.gate, bindingRegion: fleet.bindingRegion, hMinNominalCn: round(fleet.hMin, 4), table: breakEvenTable, cnSensitivity, latencyCurve },
  partB_keepAlive: { designPoint: keepAliveDesignPoint, sweep: keepAliveTable },
  partC_burst: { noiseFalseTrips, detectionTable, choice: burstChoice },
  partD_burstLatencyAccount: burstLatencyAccount,
};

const policy = {
  kind: 'edge-function-policy-three-numbers',
  generatedAt: '2026-12-02',
  taskSource: '题面：各地延迟 cn80/sea200/eu350/sa500 ms；冷启动 200~300ms；摊薄式 L=h*热+(1-h)*冷；三数误差不超过两成',
  answers: {
    hitRateGate: {
      value: HIT_RATE_GATE,
      unit: 'ratio',
      display: '75%',
      tolerance20pctRange: [0.6, 0.9],
      derivation: '国内(回源80ms)是最苛刻地域：h*=(250-80)/(250-20)=0.739，向上取 5pp 运营网格 = 0.75；'
        + '此点平均延迟 77.5ms < 80ms。东南亚 h*=0.217，欧洲/南美冷请求(250ms)已快于回源(350/500ms)。',
      code: 'edge/src/edge.mjs#fleetHitRateGate / HIT_RATE_GATE',
    },
    keepAliveMs: {
      value: KEEP_ALIVE_MS,
      unit: 'ms',
      display: '300000 ms = 300 s = 5 分钟',
      tolerance20pctRangeMs: [240_000, 360_000],
      derivation: '泊松到达 h=1-exp(-rho*T)；稀疏设计密度 rho=0.005/s（平均间隔 200s，最偏远区域回收密度地板）下，'
        + '达 h=0.75 需 T>=-ln(0.25)/rho≈277s，取整 300s（该点解析命中 0.777，蒙特卡洛一致）。'
        + '联动密度阈值 rho_th=-ln(0.75)/300s≈0.00462 req/s（约 0.28 req/min/节点）：保活越久阈值可越低、温热成本越高，按成本曲线选 5 分钟拐点。',
      code: 'edge/src/edge.mjs#keepAliveForHitTarget / warmHitProbability / KEEP_ALIVE_MS',
    },
    burstGrowthThreshold: {
      value: BURST_GROWTH_THRESHOLD,
      unit: 'ratio of period-over-period growth',
      display: '环比增幅 +100%（本期请求速率 >= 上期 2 倍）',
      tolerance20pctRange: [0.8, 1.2],
      equivalentRatioRange: [1.8, 2.2],
      windowSec: WINDOW_SEC,
      holdMsAfterTrigger: BURST_HOLD_MS,
      derivation: '60s 环比窗口、在区域/节点组聚合速率上计算（稀疏单节点需最小计数或 3 窗平滑）；'
        + '舰队聚合 μ=60 计数/窗时纯噪声误触发 0.17 次/天（B=0.8 为 1.2、B=1.2 为 0.03），3 倍以上剧烈突发单窗检出 0.987~1.0；'
        + '触发后 reclaimDecision(burstActive=true) 暂停回收、临时保留 BURST_HOLD_MS=300s。',
      code: 'edge/src/edge.mjs#isBurstRate / periodGrowth / reclaimDecision / BURST_GROWTH_THRESHOLD',
    },
  },
  evidence: {
    simData: 'artifacts/edge-policy-sim.json',
    tests: 'edge/test/edge-policy.test.mjs（node --test 全仓）',
    report: 'EDGE_DESIGN.md',
  },
};

writeFileSync(path.join(ART_DIR, 'edge-policy-sim.json'), JSON.stringify(sim, null, 2) + '\n', 'utf8');
writeFileSync(path.join(ART_DIR, 'edge-policy.json'), JSON.stringify(policy, null, 2) + '\n', 'utf8');

console.log('edge 三参数标定完成：');
console.log(`  命中率门槛      = ${HIT_RATE_GATE * 100}%  (国内 hMin=${round(fleet.hMin, 4)}，绑定地域 ${fleet.bindingRegion})`);
console.log(`  保活时长        = ${KEEP_ALIVE_MS / 1000}s (${KEEP_ALIVE_MS} ms)；设计点最小需求 ${round(tMinForGateMs / 1000, 1)}s`);
console.log(`  突发环比阈值    = +${BURST_GROWTH_THRESHOLD * 100}% (倍数 ${1 + BURST_GROWTH_THRESHOLD}x)，窗口 ${WINDOW_SEC}s`);
console.log('  突发账：全冷平均', burstLatencyAccount.allColdAvgMs, 'ms vs 回源', REGION_ORIGIN_LATENCY_MS.cn,
  'ms；门槛点平均', burstLatencyAccount.atGateAvgMs, 'ms');
console.log('  噪声误触发(次/天, μ=60/窗, B=1.0):', noise60.falseTripsPerDay['1']);
console.log('  突发检出率(B=1.0): 2x =', burstChoice.detectionAtChosen.find((r) => r.multiplier === 2).detectionRate,
  '| 3x =', burstChoice.detectionAtChosen.find((r) => r.multiplier === 3).detectionRate,
  '| 5x =', burstChoice.detectionAtChosen.find((r) => r.multiplier === 5).detectionRate);
console.log('写入 artifacts/edge-policy.json 与 artifacts/edge-policy-sim.json');
