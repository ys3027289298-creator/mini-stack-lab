#!/usr/bin/env node
// resilience/replay.mjs —— 标定三个参数 + 同一故障时序双次重放 + 策略对比。
//
// 用法：
//   node resilience/replay.mjs                # 人类可读报告（同时刷新 resilience/report.json）
//   node resilience/replay.mjs --json         # 只输出机器可读 JSON（两次调用 stdout 逐字节一致）
//   node resilience/replay.mjs --out <path>  # 把 JSON 报告写到指定路径
//   node resilience/replay.mjs --write-params resilience/params.json
//   node resilience/replay.mjs --timeline <file.json> [--json]
//
// 退出码：双次重放结果不一致时为 1（可直接作为验收脚本的断言）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  calibrateThreshold,
  calibrateBackoff,
  replayIncident,
  replayTwice,
  scenarioFromTimeline,
  jitterWaveStats,
  RECOMMENDED_JITTER_AMPLITUDE,
} from './src/resilience.mjs';
import { replayChain } from './src/chain.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = { json: false, out: null, writeParams: null, timeline: null };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') args.json = true;
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--write-params') args.writeParams = argv[++i];
    else if (a === '--timeline') args.timeline = argv[++i];
    else positional.push(a);
  }
  if (positional.length && !args.timeline) args.timeline = positional[0];
  return args;
}

const args = parseArgs(process.argv.slice(2));
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const resolveData = (p) => (path.isAbsolute(p) ? p : path.join(here, p));

const normalDoc = readJson(resolveData('data/normal-rates.json'));
const recoveryDoc = readJson(resolveData('data/recovery-history.json'));
const timelinePath = args.timeline ? resolveData(args.timeline) : resolveData('data/incident-timeline.json');
const timeline = readJson(timelinePath);

// ---- 三件事：三个数的标定 ----
const thresholdCal = calibrateThreshold(normalDoc.rates, { k: normalDoc.kSigma ?? 3 });
const backoffCal = calibrateBackoff(recoveryDoc.recoveryMs, { probeWindowMs: recoveryDoc.probeWindowMs });
const jitterAmplitude = RECOMMENDED_JITTER_AMPLITUDE; // ±50%，复盘结论值

const calibrated = {
  jitterAmplitude,
  jitterAmplitudePercent: Math.round(jitterAmplitude * 100),
  circuitThreshold: thresholdCal.threshold,
  thresholdCal,
  backoffMs: backoffCal.backoffMs,
  backoffCal,
};

// 把标定值注入重放配置（timeline.replay 提供模拟规模与窗口参数）。
const scenario = scenarioFromTimeline(timeline, {
  jitterAmplitude,
  threshold: thresholdCal.threshold,
  backoffMs: backoffCal.backoffMs,
});

// ---- 验收核心：同一段故障时序重放两次，比较完整结果与熔断次数 ----
const double = replayTwice(scenario);

// ---- 策略对比（同一段时序、同一 seed）----
const fixedStorm = replayIncident({ ...scenario, jitterAmplitude: 0, breakerEnabled: false });
const jitterOnly = replayIncident({ ...scenario, breakerEnabled: false });
const calibratedRun = double.runA;

const chainBase = {
  ...(timeline.chain ?? {}),
  seed: timeline.seed ?? 20261202,
  faults: timeline.downstream?.faults ?? [],
  jitterAmplitude,
  threshold: thresholdCal.threshold,
  backoffMs: backoffCal.backoffMs,
};
const chainNone = replayChain({ ...chainBase, placement: 'none' });
const chainBc = replayChain({ ...chainBase, placement: 'bc' });
const chainDouble = (() => {
  const a = replayChain({ ...chainBase, placement: 'bc' });
  const b = replayChain({ ...chainBase, placement: 'bc' });
  return { identical: JSON.stringify(a) === JSON.stringify(b), breakerTrips: a.breakerTrips };
})();

// 抖动幅度受控实验：120 个同步客户端、基准间隔 1s、同一 seed。
// 1s 桶实验给整波加 200ms 相位（故障时刻相对秒边界的常见相位），
// 100ms 细桶实验看瞬时尖峰浓度。
const jitterExperiment = {
  oneSecondBuckets: [0.1, 0.5].map((amplitude) =>
    jitterWaveStats({ clients: 120, intervalMs: 1000, amplitude, seed: timeline.seed ?? 20261202, bucketMs: 1000, anchorMs: 200 })
  ),
  fineBuckets100ms: [0, 0.1, 0.25, 0.5].map((amplitude) =>
    jitterWaveStats({ clients: 120, intervalMs: 1000, amplitude, seed: timeline.seed ?? 20261202, bucketMs: 100 })
  ),
};

const report = {
  tool: 'mini-stack-lab/resilience',
  version: '1.0.0',
  timelineId: timeline.id ?? path.basename(timelinePath),
  timelinePath: path.relative(process.cwd(), timelinePath) || timelinePath,
  parameters: {
    jitterAmplitude: calibrated.jitterAmplitude,
    jitterAmplitudePercent: calibrated.jitterAmplitudePercent,
    circuitThreshold: Number(calibrated.circuitThreshold.toFixed(6)),
    thresholdFormula: thresholdCal.formula,
    thresholdBasis: {
      k: thresholdCal.k,
      samples: thresholdCal.samples,
      meanFailureRate: Number(thresholdCal.meanFailureRate.toFixed(6)),
      stdFailureRate: Number(thresholdCal.stdFailureRate.toFixed(6)),
      variance: Number(thresholdCal.variance.toFixed(8)),
      falseTripProbabilityPerWindow: thresholdCal.falseTripProbabilityPerWindow,
    },
    backoffMs: calibrated.backoffMs,
    backoffFormula: backoffCal.formula,
    backoffBasis: {
      samples: backoffCal.samples,
      medianRecoveryMs: backoffCal.medianRecoveryMs,
      probeWindowMs: backoffCal.probeWindowMs,
    },
  },
  acceptance: {
    toleranceRatio: 0.2,
    doubleReplayIdentical: double.identical,
    replayRuns: 2,
    breakerTrips: double.breakerTrips,
    chainDoubleReplayIdentical: chainDouble.identical,
    chainBcBreakerTrips: chainDouble.breakerTrips,
  },
  replay: {
    calibrated: summarize(calibratedRun),
    fixedNoProtection: summarize(fixedStorm),
    jitterOnly: summarize(jitterOnly),
  },
  chain: {
    noBreakerAmplification: summarizeChain(chainNone),
    bcLayerBreaker: summarizeChain(chainBc),
    doubleReplayIdentical: chainDouble.identical,
  },
  jitterExperiment,
};

function summarize(r) {
  return {
    breakerTrips: r.breakerTrips,
    breakerState: r.breaker.state,
    tripLog: r.breaker.tripLog,
    counts: r.counts,
    metrics: r.metrics,
    config: {
      jitterAmplitude: r.config.jitterAmplitude,
      threshold: Number(r.config.threshold.toFixed(6)),
      backoffMs: r.config.backoffMs,
      breakerEnabled: r.config.breakerEnabled,
      maxRetries: r.config.maxRetries,
      intervalMs: r.config.intervalMs,
    },
  };
}
function summarizeChain(r) {
  return {
    placement: r.placement,
    breakerTrips: r.breakerTrips,
    tripLog: r.tripLog,
    counts: r.counts,
    amplification: Number(r.amplification.toFixed(3)),
    cPeakInFlight: r.cPeakInFlight,
  };
}

const json = JSON.stringify(report, null, 2) + '\n';

if (args.writeParams) {
  const paramsPath = path.resolve(process.cwd(), args.writeParams);
  const paramsDoc = {
    ...report.parameters,
    acceptance: report.acceptance,
    generatedBy: 'node resilience/replay.mjs --write-params',
  };
  fs.writeFileSync(paramsPath, JSON.stringify(paramsDoc, null, 2) + '\n');
  process.stderr.write(`wrote params -> ${paramsPath}\n`);
}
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
  // 默认同时刷新模块内 report.json，便于仓库内直接查阅/被校验脚本读取。
  if (!args.out && !args.writeParams) {
    fs.writeFileSync(path.join(here, 'report.json'), json);
  }
}

if (!double.identical || !chainDouble.identical) {
  process.stderr.write('DETERMINISM CHECK FAILED: 两次重放结果不一致\n');
  process.exitCode = 1;
}

function renderHuman(r) {
  const p = r.parameters;
  const a = r.acceptance;
  const cal = r.replay.calibrated;
  const fix = r.replay.fixedNoProtection;
  const jit = r.replay.jitterOnly;
  const cn = r.chain.noBreakerAmplification;
  const cb = r.chain.bcLayerBreaker;
  const lines = [];
  lines.push('============================================================');
  lines.push(' resilience：抖动 / 熔断阈值 / 退避时长 标定与故障时序重放');
  lines.push('============================================================');
  lines.push('');
  lines.push('【三件事：三个数】');
  lines.push(`  1) 抖动幅度 jitterAmplitude = ${p.jitterAmplitude.toFixed(2)}（±${p.jitterAmplitudePercent}% 对称乘性抖动）`);
  lines.push(`     依据：±10% 时重试仍大部分落在同一秒桶；±50% 才把同步波峰真正散开。`);
  const jexp = r.jitterExperiment?.oneSecondBuckets ?? [];
  for (const j of jexp) {
    lines.push(`     实验 N=120 基准 1s 幅度 ±${Math.round(j.amplitude * 100)}%：1s 桶最大聚集 ${j.peakBucket}/120（${(j.peakShare * 100).toFixed(0)}%），散开跨度 ${Math.round(j.spanMs)}ms`);
  }
  const j100 = r.jitterExperiment?.fineBuckets100ms ?? [];
  for (const j of j100) {
    lines.push(`     实验 100ms 细桶 幅度 ±${Math.round(j.amplitude * 100)}%：单桶峰值 ${j.peakBucket}，滑动 100ms 窗最大聚集 ${j.maxCluster}`);
  }
  lines.push(`  2) 熔断阈值 circuitThreshold = ${p.circuitThreshold}（失败率）`);
  lines.push(`     = μ(${p.thresholdBasis.meanFailureRate}) + ${p.thresholdBasis.k}·σ(${p.thresholdBasis.stdFailureRate})`);
  lines.push(`     样本窗口 ${p.thresholdBasis.samples} 个；三西格玛下单窗口误熔断概率 ≈ ${p.thresholdBasis.falseTripProbabilityPerWindow.toExponential(2)}`);
  lines.push(`  3) 退避时长 backoffMs = ${p.backoffMs} ms`);
  lines.push(`     = 中位恢复 ${p.backoffBasis.medianRecoveryMs} ms + 探测窗口 ${p.backoffBasis.probeWindowMs} ms（${p.backoffBasis.samples} 次历史故障）`);
  lines.push('');
  lines.push('【验收：同一段故障时序重放两次】');
  lines.push(`  replayIdentical=${a.doubleReplayIdentical}  breakerTrips=${a.breakerTrips}（两次相同）`);
  lines.push(`  chainReplayIdentical=${a.chainDoubleReplayIdentical}  chainBcBreakerTrips=${a.chainBcBreakerTrips}`);
  lines.push('');
  lines.push('【单层调用方→下游：策略对比（同一时序/seed）】');
  lines.push(`  固定间隔+无熔断（复盘原况）: 熔断 ${fix.breakerTrips} 次; 到达下游 ${fix.counts.allowedToDownstream} 次;`);
  lines.push(`    重试 ${fix.counts.retries} 次; 每秒下游调用峰值 ${fix.metrics.maxDownstreamCallsPerSecond};`);
  lines.push(`    首发首轮重试散开 ${fix.metrics.burstFirstRetrySpreadMs} ms（0=完全同步尖峰）`);
  lines.push(`  仅 ±50% 抖动+无熔断       : 熔断 ${jit.breakerTrips} 次; 到达下游 ${jit.counts.allowedToDownstream} 次;`);
  lines.push(`    首发首轮重试散开 ${jit.metrics.burstFirstRetrySpreadMs} ms; 每秒重试峰值 ${jit.metrics.maxRetryAttemptsPerSecond}`);
  lines.push(`  标定方案（抖动+阈值熔断+退避）: 熔断 ${cal.breakerTrips} 次; 短路 ${cal.counts.shorted} 次;`);
  lines.push(`    真正到达下游 ${cal.counts.allowedToDownstream} 次（其中探测 ${cal.counts.probes} 次）;`);
  lines.push(`    下游超时 ${cal.counts.downstreamTimeout} 次; 最终状态 ${cal.breakerState}`);
  lines.push(`  熔断时刻(ms): ${cal.tripLog.map((t) => `${t.atMs}(${t.reason})`).join(', ') || '无'}`);
  lines.push('');
  lines.push('【多级链路 A→B→C：熔断必须在 B 调 C 那一层】');
  lines.push(`  无防护（A 三轮重试级联）: C 收到 ${cn.counts.cReceived} 次 = 首发 ${cn.counts.aRequests} × ${cn.amplification} 倍;`);
  lines.push(`    C 峰值在途 ${cn.cPeakInFlight}; A 重试 ${cn.counts.aRetries} 次`);
  lines.push(`  B→C 层熔断（标定参数）  : C 收到 ${cb.counts.cReceived} 次; 熔断 ${cb.breakerTrips} 次;`);
  lines.push(`    B 短路 ${cb.counts.bShorted} 次; C 峰值在途 ${cb.cPeakInFlight}; 熔断时刻 ${cb.tripLog.map((t) => t.atMs).join(',') || '无'}`);
  lines.push('');
  lines.push(`结果: ${a.doubleReplayIdentical && a.chainDoubleReplayIdentical ? 'PASS — 三个数已标定，双次重放熔断次数一致' : 'FAIL — 重放不一致'}`);
  lines.push('============================================================');
  return lines.join('\n') + '\n';
}
