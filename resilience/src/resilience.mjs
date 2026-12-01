// resilience：重试抖动 + 失败率熔断 + 阈值/退避标定 + 故障时序确定性重放
//
// 设计依据（线上复盘）：
//   1. 固定间隔、无抖动的三次重试让所有调用方在同一时刻重试，形成尖峰；
//      对称乘性抖动幅度取 ±50%（jitterAmplitude = 0.5）才能把波峰真正散开
//      （±10% 时重试仍大部分落在同一秒桶内）。
//   2. 熔断阈值由「正常波动下失败率的方差」标定：threshold = mean + k * std，
//      k 取 3（三西格玛），正常窗口误熔断的上侧概率约 0.135%。
//   3. 退避时长 = 历史故障中位恢复时长 + 一个探测窗口：
//      backoffMs = median(recoveryMs) + probeWindowMs。
//   4. 熔断必须放在直接调用故障下游的那一层（A→B→C 链路里是 B 调 C 的一层），
//      否则外层 A 的三轮重试会把压力放大后灌给 C。
//
// 本模块全部为纯函数/确定性模拟：不使用 Math.random / Date.now / setTimeout，
// 同一故障时序与同一 seed 重放任意次，事件流与熔断次数完全一致。

// ---------- 确定性随机 ----------

// mulberry32：给定 seed 的可复现 PRNG，返回 [0, 1)。
export function createRng(seed) {
  let a = (seed >>> 0) || 1;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 无状态整数哈希 → [0,1)，给下游健康期的微小延迟/随机失败用，不消耗重放 RNG。
export function hash01(n) {
  let x = Math.imul((n | 0) + 0x9e3779b9, 0x85ebca6b) >>> 0;
  x ^= x >>> 13;
  x = Math.imul(x, 0xc2b2ae35) >>> 0;
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

// ---------- 统计与标定 ----------

export function mean(xs) {
  if (!xs.length) throw new RangeError('mean: 空样本');
  return xs.reduce((a, b) => a + Number(b), 0) / xs.length;
}

// 样本标准差（ddof=1）；单样本时为 0。
export function stdDevSample(xs) {
  const n = xs.length;
  if (n < 2) return 0;
  const m = mean(xs);
  const ss = xs.reduce((a, b) => a + (Number(b) - m) ** 2, 0);
  return Math.sqrt(ss / (n - 1));
}

export function median(xs) {
  if (!xs.length) throw new RangeError('median: 空样本');
  const s = xs.map(Number).sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// 误差函数近似（Abramowitz–Stegun 7.1.26，误差 < 1.5e-7），用于正态尾部概率。
export function erf(x) {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const p = 0.3275911;
  const t = 1 / (1 + p * ax);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t +
      0.254829592) *
      t *
      Math.exp(-ax * ax);
  return sign * y;
}

// 标准正态上侧尾概率 P(Z > k)。
export function normalUpperTail(k) {
  return (1 - erf(k / Math.SQRT2)) / 2;
}

// 三件事之一：熔断阈值 = 正常窗口失败率均值 + k 倍样本标准差。
// k 默认 3（「几个标准差」的工程取法；k=3 时单窗口误熔断概率约 0.135%）。
export function calibrateThreshold(normalRates, { k = 3 } = {}) {
  const rates = normalRates.map(Number).filter((x) => Number.isFinite(x));
  if (!rates.length) throw new RangeError('calibrateThreshold: 正常波动样本为空');
  const mu = mean(rates);
  const sigma = stdDevSample(rates);
  const threshold = mu + k * sigma;
  return {
    k,
    samples: rates.length,
    meanFailureRate: mu,
    stdFailureRate: sigma,
    variance: sigma * sigma,
    threshold,
    falseTripProbabilityPerWindow: normalUpperTail(k),
    formula: 'threshold = mean(normalWindowFailureRate) + k * std(normalWindowFailureRate)',
  };
}

// 三件事之三：退避时长 = 历史故障中位恢复时长 + 一个探测窗口。
export function calibrateBackoff(recoveryMs, { probeWindowMs } = {}) {
  const samples = recoveryMs.map(Number).filter((x) => Number.isFinite(x) && x >= 0);
  if (!samples.length) throw new RangeError('calibrateBackoff: 恢复时长样本为空');
  const medianRecoveryMs = median(samples);
  const probe = Number(probeWindowMs);
  if (!Number.isFinite(probe) || probe < 0) throw new RangeError('probeWindowMs 非法');
  return {
    samples: samples.length,
    medianRecoveryMs,
    probeWindowMs: probe,
    backoffMs: medianRecoveryMs + probe,
    formula: 'backoffMs = median(historicalRecoveryMs) + probeWindowMs',
  };
}

// 三件事之二的推荐取值：对称乘性抖动幅度 ±50%。
// （±10% 散开不足，复盘结论明确取 0.5。）
export const RECOMMENDED_JITTER_AMPLITUDE = 0.5;

// 对称乘性抖动后的延迟：delay = base * (1 + (2u-1) * amplitude)。
// amplitude=0.5、u∈[0,1) 时 delay ∈ [0.5 base, 1.5 base]，即 ±50%。
export function jitteredDelayMs(baseMs, amplitude, u) {
  const a = Math.max(0, Math.min(1, Number(amplitude) || 0));
  const factor = 1 + (2 * Number(u) - 1) * a;
  return Math.max(0, baseMs * factor);
}

// 受控抖动散开实验：N 个客户端在同一时刻按同一基准间隔重试，各自取一个确定性
// 抖动样本，统计重试时刻在时间桶里的集中度（用于论证幅度取 ±50% 而非 ±10%）。
// anchorMs 给整波加一个墙钟相位（模拟故障时刻相对秒边界的任意相位）；
// maxCluster 是任意 clusterWindowMs 滑动窗口内的最大聚集数。
export function jitterWaveStats({
  clients = 120,
  intervalMs = 1000,
  amplitude = 0.5,
  seed = 20261202,
  bucketMs = 1000,
  anchorMs = 0,
  clusterWindowMs = null,
} = {}) {
  const rng = createRng(seed);
  const times = [];
  for (let i = 0; i < clients; i++) {
    times.push(jitteredDelayMs(intervalMs, amplitude, rng()) + anchorMs);
  }
  const buckets = new Map();
  for (const t of times) {
    const b = Math.floor(t / bucketMs);
    buckets.set(b, (buckets.get(b) ?? 0) + 1);
  }
  const bucketList = [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([bucket, count]) => ({ bucket, count }));
  const sorted = [...times].sort((a, b) => a - b);
  const window = clusterWindowMs ?? bucketMs;
  let maxCluster = 1;
  let left = 0;
  for (let right = 0; right < sorted.length; right++) {
    while (sorted[right] - sorted[left] > window) left++;
    maxCluster = Math.max(maxCluster, right - left + 1);
  }
  return {
    clients,
    intervalMs,
    amplitude,
    bucketMs,
    anchorMs,
    peakBucket: Math.max(...buckets.values()),
    peakShare: Math.max(...buckets.values()) / clients,
    maxCluster,
    clusterWindowMs: window,
    spanMs: Math.max(...times) - Math.min(...times),
    minMs: Math.min(...times),
    maxMs: Math.max(...times),
    buckets: bucketList,
  };
}

// ---------- 滑动窗口失败率熔断器（时间由外部注入，便于确定性重放） ----------

export class RateCircuitBreaker {
  // opts: threshold(失败率) / windowMs(滑动窗口) / minSamples(窗口内最少样本) /
  //       backoffMs(打开后的退避时长) / name
  constructor({ threshold = 0.1, windowMs = 10000, minSamples = 20, backoffMs = 30000, name = 'breaker' } = {}) {
    this.threshold = threshold;
    this.windowMs = windowMs;
    this.minSamples = minSamples;
    this.backoffMs = backoffMs;
    this.name = name;
    this.state = 'closed'; // closed | open | half
    this.trips = 0; // 进入 open 的次数（重放验收的「熔断次数」）
    this.openedAt = null;
    this.outcomes = []; // { t, ok }，按完成时间非递减
    this.probePending = false; // half 状态下是否已有一个探测在途
    this.tripLog = [];
  }

  // 一次调用发起前的裁决：'proceed' 放行 / 'probe' 作为半开探测放行 / 'shorted' 短路。
  acquire(t) {
    if (this.state === 'closed') return 'proceed';
    if (this.state === 'open') {
      if (t - this.openedAt >= this.backoffMs) {
        this.state = 'half';
        this.probePending = true;
        return 'probe';
      }
      return 'shorted';
    }
    // half：只放一个探测，其余直接短路，避免探测期流量重新打满下游。
    if (this.probePending) return 'shorted';
    this.probePending = true;
    return 'probe';
  }

  // 一次被放行的调用完成后记录结果（短路调用不进入窗口统计）。
  complete(t, ok) {
    if (this.state === 'open') {
      // 跳闸前已放行、此刻才完成的在途调用：结果不再参与窗口判定，
      // 否则同一批失败会在跳闸后重复计数，虚增熔断次数。
      return { transition: null, stale: true };
    }
    if (this.state === 'half') {
      this.probePending = false;
      if (ok) {
        // 探测成功：恢复闭合，清空窗口。
        this.state = 'closed';
        this.outcomes = [];
        return { transition: 'close' };
      }
      // 探测失败：重新打开，退避重新计时，熔断次数 +1。
      this._trip(t, 'probe-failed');
      return { transition: 'reopen' };
    }
    this.outcomes.push({ t, ok: !!ok });
    const cutoff = t - this.windowMs;
    while (this.outcomes.length && this.outcomes[0].t < cutoff) this.outcomes.shift();
    const n = this.outcomes.length;
    if (n >= this.minSamples) {
      const fails = this.outcomes.reduce((acc, o) => acc + (o.ok ? 0 : 1), 0);
      const rate = fails / n;
      if (rate >= this.threshold) {
        this._trip(t, 'rate-exceeded', rate);
        return { transition: 'open', rate };
      }
    }
    return { transition: null };
  }

  _trip(t, reason, rate = null) {
    this.state = 'open';
    this.openedAt = t;
    this.probePending = false;
    this.trips += 1;
    this.tripLog.push({ trip: this.trips, atMs: t, reason, rate });
  }

  windowRate(t) {
    const cutoff = t - this.windowMs;
    const fresh = this.outcomes.filter((o) => o.t >= cutoff);
    if (!fresh.length) return 0;
    return fresh.reduce((a, o) => a + (o.ok ? 0 : 1), 0) / fresh.length;
  }

  snapshot() {
    return {
      name: this.name,
      state: this.state,
      trips: this.trips,
      openedAtMs: this.openedAt,
      windowCalls: this.outcomes.length,
      windowFailureRate: this.windowRate(this.openedAt ?? 0),
      tripLog: this.tripLog.map((x) => ({ ...x })),
    };
  }
}

// ---------- 确定性事件堆 ----------

class MinHeap {
  constructor() {
    this.a = [];
  }
  get size() {
    return this.a.length;
  }
  push(e) {
    const a = this.a;
    a.push(e);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (less(a[i], a[p])) {
        [a[i], a[p]] = [a[p], a[i]];
        i = p;
      } else break;
    }
  }
  pop() {
    const a = this.a;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && less(a[l], a[m])) m = l;
        if (r < a.length && less(a[r], a[m])) m = r;
        if (m === i) break;
        [a[i], a[m]] = [a[m], a[i]];
        i = m;
      }
    }
    return top;
  }
}

function less(e1, e2) {
  return e1.t !== e2.t ? e1.t < e2.t : e1.seq < e2.seq;
}

export { MinHeap, less };

// ---------- 故障时序 ----------

// 取 t 时刻生效的故障窗（同一段故障时序是重放的唯一外界输入）。
export function faultAt(faults, t) {
  for (const f of faults || []) {
    if (t >= f.startMs && t < f.endMs) return f;
  }
  return null;
}

// ---------- 单层「调用方 → 下游」确定性重放 ----------
//
// 场景：N 个调用方在 t=0 同时首发（复盘里的同步起点），之后按固定/抖动间隔
// 最多重试 maxRetries 轮；另有每秒固定节奏的背景新请求。所有对下游的调用都经过
// 同一个 RateCircuitBreaker（对应 A→B→C 链路里 B 调 C 的那一层）。
//
// 输入 timeline：{ seed, clientCount, durationMs, intervalMs, maxRetries,
//   timeoutMs, jitterAmplitude, breakerEnabled, threshold, windowMs,
//   minSamples, backoffMs, arrivalIntervalMs, arrivalsPerTick,
//   healthyLatencyMs, healthyFailureRate, downLatencyMs, downstream:{ faults } }
// 未给的字段用默认值。返回纯数据结果（可 JSON 序列化，两次重放 deepEqual）。

export const REPLAY_DEFAULTS = {
  seed: 20261202,
  clientCount: 60,
  durationMs: 120000,
  intervalMs: 1000, // 重试基准间隔 1s（「同一秒内」判断的尺度）
  maxRetries: 3, // 固定三次重试 = 压力放大三轮
  timeoutMs: 2000, // 调用方超时
  jitterAmplitude: RECOMMENDED_JITTER_AMPLITUDE,
  breakerEnabled: true,
  threshold: 0.1084,
  windowMs: 10000,
  minSamples: 20,
  backoffMs: 30000,
  arrivalIntervalMs: 1000, // 背景新请求节奏
  arrivalsPerTick: 10, // 每 tick 10 个新请求（10 req/s）
  healthyLatencyMs: 40,
  healthyFailureRate: 0.02,
  downLatencyMs: 1,
};

export function replayIncident(input = {}) {
  const cfg = { ...REPLAY_DEFAULTS, ...input };
  const faults = input.downstream?.faults ?? input.faults ?? [];
  const jitterRng = createRng(cfg.seed);
  const breaker = cfg.breakerEnabled
    ? new RateCircuitBreaker({
        threshold: cfg.threshold,
        windowMs: cfg.windowMs,
        minSamples: cfg.minSamples,
        backoffMs: cfg.backoffMs,
        name: 'B->C',
      })
    : null;

  const heap = new MinHeap();
  let seq = 0;
  const schedule = (e) => {
    e.seq = seq++;
    heap.push(e);
  };

  // 请求表：rid -> { id, clientId, burst, done }
  const requests = new Map();
  const arrivals = [];
  const addArrival = (t, clientId, burst) => {
    const rid = `${burst ? 'b' : 'a'}-${arrivals.length}`;
    arrivals.push({ rid, t, clientId, burst });
    requests.set(rid, { id: rid, clientId, burst, done: false });
    schedule({ kind: 'attempt', t, rid, attempt: 0, clientId, burst });
  };
  for (let i = 0; i < cfg.clientCount; i++) addArrival(0, i, true);
  for (let t = 0; t <= cfg.durationMs; t += cfg.arrivalIntervalMs) {
    for (let k = 0; k < cfg.arrivalsPerTick; k++) {
      addArrival(t, (arrivals.length) % cfg.clientCount, false);
    }
  }

  const counts = {
    requests: arrivals.length,
    succeeded: 0,
    exhausted: 0,
    shorted: 0,
    allowedToDownstream: 0,
    probes: 0,
    retries: 0,
    downstreamOk: 0,
    downstreamTimeout: 0,
    downstreamDown: 0,
    downstreamError: 0,
  };
  const cDispatchBuckets = new Map();
  const retryBuckets = new Map();
  const firstRetryTimes = [];
  let callHashSeq = 0;

  const bumpBucket = (map, t) => {
    const b = Math.floor(t / 1000);
    map.set(b, (map.get(b) || 0) + 1);
  };
  const bucketPeak = (map) => (map.size ? Math.max(...map.values()) : 0);
  const topBuckets = (map) =>
    [...map.entries()]
      .sort((a, b) => a[0] - b[0])
      .slice(0, 12)
      .map(([bucket, n]) => ({ second: bucket, count: n }));

  // 下游调用结果：返回 { settleT, ok, reason }。确定性由故障时序 + 哈希决定。
  const downstreamOutcome = (tDispatch) => {
    callHashSeq += 1;
    const h1 = hash01(callHashSeq * 3 + 1);
    const h2 = hash01(callHashSeq * 7 + 13);
    const f = faultAt(faults, tDispatch);
    if (f && f.kind === 'down') {
      return { settleT: tDispatch + cfg.downLatencyMs, ok: false, reason: 'down' };
    }
    if (f && f.kind === 'slow') {
      const cLatency = Number(f.latencyMs) || 8000;
      if (cLatency >= cfg.timeoutMs) {
        // C 处理慢于调用方超时：调用方在 timeoutMs 后记录失败。
        return { settleT: tDispatch + cfg.timeoutMs, ok: false, reason: 'timeout' };
      }
      const svc = cLatency;
      const fail = h2 < (f.failureRate ?? 0);
      return { settleT: tDispatch + Math.round(svc), ok: !fail, reason: fail ? 'slow-error' : 'slow-ok' };
    }
    const svc = cfg.healthyLatencyMs * (0.6 + 0.8 * h1); // 24~72ms
    const fail = h2 < cfg.healthyFailureRate;
    return { settleT: tDispatch + Math.round(svc), ok: !fail, reason: fail ? 'healthy-error' : 'ok' };
  };

  while (heap.size) {
    const e = heap.pop();
    if (e.t > cfg.durationMs) break;

    if (e.kind === 'attempt') {
      const req = requests.get(e.rid);
      if (!req || req.done) continue;
      if (e.attempt > 0) {
        counts.retries += 1;
        bumpBucket(retryBuckets, e.t);
        // 只统计首发批次的「第一轮重试」散开程度（后续轮次含退避累积，不用于抖动论证）。
        if (e.attempt === 1 && req.burst) firstRetryTimes.push(e.t);
      }

      const gate = breaker ? breaker.acquire(e.t) : 'proceed';
      if (gate === 'shorted') {
        counts.shorted += 1;
        schedule({ kind: 'settle', t: e.t, rid: e.rid, attempt: e.attempt, ok: false, reason: 'shorted' });
        continue;
      }
      if (gate === 'probe') counts.probes += 1;
      counts.allowedToDownstream += 1;
      bumpBucket(cDispatchBuckets, e.t);

      const out = downstreamOutcome(e.t);
      schedule({
        kind: 'settle',
        t: out.settleT,
        rid: e.rid,
        attempt: e.attempt,
        ok: out.ok,
        reason: out.reason,
        gate,
      });
      continue;
    }

    if (e.kind === 'settle') {
      const req = requests.get(e.rid);
      if (!req || req.done) continue;

      // 只有真正到达下游的调用才计入熔断窗口；短路调用不记录。
      if (breaker && e.reason !== 'shorted') breaker.complete(e.t, e.ok);

      if (e.ok) {
        req.done = true;
        counts.succeeded += 1;
        if (e.reason === 'ok' || e.reason === 'slow-ok') counts.downstreamOk += 1;
        else if (e.reason === 'healthy-error' || e.reason === 'slow-error') counts.downstreamError += 1;
        continue;
      }

      if (e.reason === 'timeout') counts.downstreamTimeout += 1;
      else if (e.reason === 'down') counts.downstreamDown += 1;
      else if (e.reason === 'healthy-error' || e.reason === 'slow-error') counts.downstreamError += 1;

      if (e.attempt >= cfg.maxRetries) {
        req.done = true;
        counts.exhausted += 1;
        continue;
      }
      const u = jitterRng();
      const delay = jitteredDelayMs(cfg.intervalMs, cfg.jitterAmplitude, u);
      schedule({
        kind: 'attempt',
        t: e.t + delay,
        rid: e.rid,
        attempt: e.attempt + 1,
        clientId: req.clientId,
        burst: req.burst,
      });
    }
  }

  const spread = firstRetryTimes.length ? Math.max(...firstRetryTimes) - Math.min(...firstRetryTimes) : 0;
  const result = {
    scenario: 'incident-edge',
    deterministic: true,
    seed: cfg.seed,
    config: {
      clientCount: cfg.clientCount,
      durationMs: cfg.durationMs,
      intervalMs: cfg.intervalMs,
      maxRetries: cfg.maxRetries,
      timeoutMs: cfg.timeoutMs,
      jitterAmplitude: cfg.jitterAmplitude,
      breakerEnabled: cfg.breakerEnabled,
      threshold: cfg.threshold,
      windowMs: cfg.windowMs,
      minSamples: cfg.minSamples,
      backoffMs: cfg.backoffMs,
      arrivalIntervalMs: cfg.arrivalIntervalMs,
      arrivalsPerTick: cfg.arrivalsPerTick,
    },
    breaker: breaker
      ? breaker.snapshot()
      : { enabled: false, state: 'disabled', trips: 0, tripLog: [] },
    breakerTrips: breaker ? breaker.trips : 0,
    counts,
    metrics: {
      burstFirstRetryCount: firstRetryTimes.length,
      burstFirstRetrySpreadMs: spread,
      maxDownstreamCallsPerSecond: bucketPeak(cDispatchBuckets),
      maxRetryAttemptsPerSecond: bucketPeak(retryBuckets),
      downstreamDispatchBuckets: topBuckets(cDispatchBuckets),
      retryBuckets: topBuckets(retryBuckets),
    },
  };
  return result;
}

// 把 data/incident-timeline.json 的结构合并成 replayIncident 需要的扁平配置，
// 标定值（threshold/backoffMs/jitterAmplitude）通过 overrides 注入。
export function scenarioFromTimeline(timeline, overrides = {}) {
  return {
    ...REPLAY_DEFAULTS,
    ...(timeline.replay ?? {}),
    seed: timeline.seed ?? timeline.replay?.seed ?? REPLAY_DEFAULTS.seed,
    faults: timeline.downstream?.faults ?? timeline.faults ?? [],
    ...overrides,
  };
}

// 两次重放一致性自检：同一输入跑两遍，结果必须逐字段相同。
export function replayTwice(config) {
  const a = replayIncident(config);
  const b = replayIncident(config);
  const identical = JSON.stringify(a) === JSON.stringify(b);
  return { identical, runA: a, runB: b, breakerTrips: a.breakerTrips };
}
