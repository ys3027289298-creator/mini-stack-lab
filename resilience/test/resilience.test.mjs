// resilience 自检：三个参数的标定公式、抖动散开、熔断状态机、
// 同一故障时序双次重放的确定性（含 CLI 子进程逐字节一致）、
// 策略对比与 A→B→C 分层熔断。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  createRng,
  calibrateThreshold,
  calibrateBackoff,
  normalUpperTail,
  jitteredDelayMs,
  jitterWaveStats,
  RateCircuitBreaker,
  replayIncident,
  replayTwice,
  scenarioFromTimeline,
  RECOMMENDED_JITTER_AMPLITUDE,
} from '../src/resilience.mjs';
import { replayChain } from '../src/chain.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const moduleDir = path.resolve(here, '..');
const repoRoot = path.resolve(moduleDir, '..');
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

const normalDoc = readJson(path.join(moduleDir, 'data', 'normal-rates.json'));
const recoveryDoc = readJson(path.join(moduleDir, 'data', 'recovery-history.json'));
const timeline = readJson(path.join(moduleDir, 'data', 'incident-timeline.json'));
const calT = calibrateThreshold(normalDoc.rates, { k: normalDoc.kSigma ?? 3 });
const calB = calibrateBackoff(recoveryDoc.recoveryMs, { probeWindowMs: recoveryDoc.probeWindowMs });
const scenario = scenarioFromTimeline(timeline, {
  jitterAmplitude: RECOMMENDED_JITTER_AMPLITUDE,
  threshold: calT.threshold,
  backoffMs: calB.backoffMs,
});

// ---------- 三件事之 2/3：标定公式 ----------

test('熔断阈值 = 均值 + 3 倍样本标准差（手算样本）', () => {
  const c = calibrateThreshold([0.02, 0.04, 0.06], { k: 3 });
  assert.equal(c.meanFailureRate, 0.04);
  assert.ok(Math.abs(c.stdFailureRate - 0.02) < 1e-12);
  assert.ok(Math.abs(c.threshold - 0.1) < 1e-12);
  assert.equal(c.k, 3);
});

test('退避时长 = 历史中位恢复时长 + 探测窗口', () => {
  assert.equal(calibrateBackoff([10000, 20000, 30000], { probeWindowMs: 5000 }).backoffMs, 25000);
  // 偶数样本取中间两个的平均。
  assert.equal(calibrateBackoff([10, 20, 30, 40], { probeWindowMs: 0 }).medianRecoveryMs, 25);
  assert.equal(calB.medianRecoveryMs, 20000);
  assert.equal(calB.backoffMs, 30000);
});

test('三西格玛对应的单窗口上侧误熔断概率约 0.135%', () => {
  assert.ok(Math.abs(normalUpperTail(3) - 0.0013499) < 1e-5);
});

test('夹具标定出的三个数：抖动 0.5、阈值约 0.108、退避 30000ms', () => {
  assert.equal(RECOMMENDED_JITTER_AMPLITUDE, 0.5);
  assert.ok(calT.threshold > 0.1 && calT.threshold < 0.12, `threshold=${calT.threshold}`);
  assert.ok(Math.abs(calT.threshold - 0.10843668193156664) < 1e-12);
  assert.equal(calB.backoffMs, 30000);
});

// ---------- 三件事之 1：抖动幅度 ----------

test('确定性 RNG 同 seed 同序列，取值在 [0,1)', () => {
  const a = createRng(123);
  const b = createRng(123);
  const sa = Array.from({ length: 50 }, () => a());
  const sb = Array.from({ length: 50 }, () => b());
  assert.deepEqual(sa, sb);
  assert.ok(sa.every((x) => x >= 0 && x < 1));
  assert.notDeepEqual(createRng(1)(), createRng(2)());
});

test('±50% 抖动的延迟边界是 [0.5B, 1.5B]，幅度 0 时恒为基准', () => {
  assert.equal(jitteredDelayMs(1000, 0.5, 0), 500);
  assert.equal(jitteredDelayMs(1000, 0.5, 1), 1500);
  assert.equal(jitteredDelayMs(1000, 0.5, 0.5), 1000);
  assert.equal(jitteredDelayMs(1000, 0, 0.123), 1000);
  const rng = createRng(99);
  for (let i = 0; i < 1000; i++) {
    const d = jitteredDelayMs(1000, 0.5, rng());
    assert.ok(d >= 500 - 1e-9 && d <= 1500 + 1e-9);
  }
});

test('抖动散开实验：±10% 仍聚在同一秒，±50% 把 100ms 尖峰从 120 压到 19', () => {
  const noJitter = jitterWaveStats({ amplitude: 0, clients: 120, bucketMs: 100 });
  assert.equal(noJitter.peakBucket, 120);
  assert.equal(noJitter.spanMs, 0);

  const tenPctSecond = jitterWaveStats({ amplitude: 0.1, clients: 120, bucketMs: 1000, anchorMs: 200 });
  assert.equal(tenPctSecond.peakBucket, 120); // ±10% 时整波仍落在同一个秒桶
  assert.ok(tenPctSecond.spanMs < 250);

  const fiftyPctSecond = jitterWaveStats({ amplitude: 0.5, clients: 120, bucketMs: 1000, anchorMs: 200 });
  assert.ok(fiftyPctSecond.spanMs > 900);
  assert.ok(fiftyPctSecond.peakBucket < 120);

  const tenFine = jitterWaveStats({ amplitude: 0.1, clients: 120, bucketMs: 100 });
  const fiftyFine = jitterWaveStats({ amplitude: 0.5, clients: 120, bucketMs: 100 });
  assert.equal(tenFine.peakBucket, 64);
  assert.equal(fiftyFine.peakBucket, 19);
  assert.ok(fiftyFine.maxCluster <= 25);
  assert.ok(fiftyFine.peakBucket < tenFine.peakBucket);
});

// ---------- 熔断器状态机 ----------

test('滑动窗口内失败率达到阈值且样本足够才跳闸', () => {
  const b = new RateCircuitBreaker({ threshold: 0.5, windowMs: 10000, minSamples: 4, backoffMs: 100 });
  for (let i = 0; i < 3; i++) b.complete(1000 + i, false);
  assert.equal(b.state, 'closed');
  assert.equal(b.trips, 0);
  b.complete(1003, false);
  assert.equal(b.state, 'open');
  assert.equal(b.trips, 1);
});

test('打开期间短路；退避到期放一个探测，成功后闭合', () => {
  const b = new RateCircuitBreaker({ threshold: 0.5, windowMs: 10000, minSamples: 1, backoffMs: 100 });
  b.complete(0, false);
  assert.equal(b.trips, 1);
  assert.equal(b.acquire(50), 'shorted');
  assert.equal(b.acquire(100), 'probe');
  const r = b.complete(101, true);
  assert.equal(r.transition, 'close');
  assert.equal(b.state, 'closed');
  assert.equal(b.trips, 1);
  assert.equal(b.acquire(102), 'proceed');
});

test('半开探测失败会重新打开并再计一次熔断', () => {
  const b = new RateCircuitBreaker({ threshold: 0.5, windowMs: 10000, minSamples: 1, backoffMs: 100 });
  b.complete(0, false);
  assert.equal(b.acquire(100), 'probe');
  b.complete(101, false);
  assert.equal(b.state, 'open');
  assert.equal(b.trips, 2);
  assert.equal(b.openedAt, 101);
});

test('跳闸后才完成的在途结果不重复计数', () => {
  const b = new RateCircuitBreaker({ threshold: 0.5, windowMs: 10000, minSamples: 1, backoffMs: 100 });
  b.complete(0, false);
  b.complete(1, false); // 跳闸前放行、跳闸后结算的在途调用
  assert.equal(b.trips, 1);
});

// ---------- 验收核心：同一故障时序双次重放 ----------

test('同一故障时序重放两次：完整结果逐字段相同，熔断次数都是 2', () => {
  const d = replayTwice(scenario);
  assert.equal(d.identical, true);
  assert.equal(d.breakerTrips, 2);
  assert.deepEqual(d.runA, d.runB);
  assert.deepEqual(replayIncident(scenario), replayIncident(scenario));
});

test('标定方案的熔断时序：2s 失败率跳闸、34s 探测失败重开、64s 探测成功闭合', () => {
  const r = replayIncident(scenario);
  assert.equal(r.breakerTrips, 2);
  assert.deepEqual(
    r.breaker.tripLog.map((t) => [t.atMs, t.reason]),
    [
      [2000, 'rate-exceeded'],
      [34000, 'probe-failed'],
    ]
  );
  assert.equal(r.breaker.state, 'closed');
  assert.equal(r.counts.probes, 2);
  assert.ok(r.counts.shorted > 2000);
  assert.equal(r.counts.downstreamTimeout, 91);
  assert.ok(r.counts.allowedToDownstream < 800);
});

test('params.json 与夹具标定结果一致，且记录双次重放熔断次数', () => {
  const params = readJson(path.join(moduleDir, 'params.json'));
  assert.equal(params.jitterAmplitude, 0.5);
  assert.ok(Math.abs(params.circuitThreshold - calT.threshold) <= 1e-6);
  assert.equal(params.backoffMs, 30000);
  assert.equal(params.acceptance.doubleReplayIdentical, true);
  assert.equal(params.acceptance.breakerTrips, 2);
  const report = readJson(path.join(repoRoot, 'artifacts', 'resilience-report.json'));
  assert.equal(report.acceptance.doubleReplayIdentical, true);
  assert.equal(report.acceptance.breakerTrips, 2);
});

test('CLI 作为子进程重放两次：stdout 逐字节一致、熔断次数相同', () => {
  const cli = path.join(moduleDir, 'replay.mjs');
  const run = () => execFileSync(process.execPath, [cli, '--json'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const out1 = run();
  const out2 = run();
  assert.equal(out1, out2);
  const j1 = JSON.parse(out1);
  const j2 = JSON.parse(out2);
  assert.equal(j1.acceptance.breakerTrips, j2.acceptance.breakerTrips);
  assert.equal(j1.acceptance.breakerTrips, 2);
  assert.equal(j1.parameters.jitterAmplitude, 0.5);
  assert.equal(j1.parameters.circuitThreshold, 0.108437);
  assert.equal(j1.parameters.backoffMs, 30000);
});

// ---------- 策略对比 ----------

test('固定间隔无熔断复现同步尖峰（首轮散开 0ms）且下游承压远大于标定方案', () => {
  const fixed = replayIncident({ ...scenario, jitterAmplitude: 0, breakerEnabled: false });
  assert.equal(fixed.breakerTrips, 0);
  assert.equal(fixed.metrics.burstFirstRetrySpreadMs, 0);
  assert.ok(fixed.counts.allowedToDownstream > 3000, `fixed=${fixed.counts.allowedToDownstream}`);

  const jitterOnly = replayIncident({ ...scenario, breakerEnabled: false });
  assert.ok(jitterOnly.metrics.burstFirstRetrySpreadMs > 900);

  const calibrated = replayIncident(scenario);
  assert.ok(calibrated.counts.allowedToDownstream < fixed.counts.allowedToDownstream * 0.3);
  assert.ok(calibrated.counts.shorted > 0);
});

// ---------- 多级链路 A→B→C：熔断落点 ----------

test('A→B→C 无防护时 A 的三轮重试把 C 调用放大到 4 倍', () => {
  const chainCfg = { ...timeline.chain, seed: timeline.seed, faults: timeline.downstream.faults };
  const none = replayChain({ ...chainCfg, placement: 'none' });
  assert.equal(none.counts.cReceived, 160); // 40 首发 × (1 + 3 轮重试)
  assert.equal(none.amplification, 4);
  assert.equal(none.counts.aRetries, 120);

  const bc = replayChain({
    ...chainCfg,
    placement: 'bc',
    threshold: calT.threshold,
    backoffMs: calB.backoffMs,
  });
  assert.equal(bc.breakerTrips, 1);
  assert.equal(bc.counts.cReceived, 80); // 仅首发波 + 跳闸前已放行的第一轮
  assert.equal(bc.counts.bShorted, 80); // 后续两轮全部在 B→C 层被短路
  assert.ok(bc.counts.cReceived < none.counts.cReceived);

  assert.deepEqual(
    replayChain({ ...chainCfg, placement: 'bc', threshold: calT.threshold, backoffMs: calB.backoffMs }),
    replayChain({ ...chainCfg, placement: 'bc', threshold: calT.threshold, backoffMs: calB.backoffMs })
  );
});
