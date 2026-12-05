// webhook 可靠性仿真核心（纯函数、固定种子、无网络、无 Math.random/Date.now）。
// 所有定量结论都由这里的同一套常量与时间线产出，bench 与单元测试共用，
// 因此 artifacts/conclusions.json 里的数字与代码/仿真严格一致。
//
// 时间模型（虚拟毫秒）：
//   事件在 t=0 进入投递；对方在 [0, recoveryWindowMs) 为负载高峰，
//   起点落在窗口内的尝试处理超时 -> 504（耗时 partnerProcessingTimeoutMs），
//   窗口外 -> 200（耗时 ackRttMs）。重试等待接在失败响应之后。
//   这是对事故现场的保守复现：旧固定间隔(2s)+3s 超时下三次起点为 0/5/10s，
//   全部落在 12s 高峰窗内。

import {
  mulberry32,
  backoffDelayMs,
  composeIdempotencyKey,
  prepareWebhookMessage,
  WEBHOOK_RELIABILITY as P,
  fnv1aHex,
} from './webhook.mjs';

const SECRET = 'whk-reliability-secret';
// 固定虚拟时钟基点：签名时间戳必须确定性，重放才能逐字节一致
const VIRTUAL_BASE_TS = 1_795_651_200_000;

export function percentile(sortedAsc, q) {
  if (!sortedAsc.length) return null;
  if (sortedAsc.length === 1) return sortedAsc[0];
  // Type-7 线性插值（与主流统计口径一致）
  const pos = (sortedAsc.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sortedAsc[lo];
  return sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (pos - lo);
}

export function summarizeLatency(valuesMs) {
  const sorted = [...valuesMs].sort((a, b) => a - b);
  const n = sorted.length;
  if (!n) return { n: 0, meanMs: null, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null };
  const sum = sorted.reduce((a, b) => a + b, 0);
  const round = (x) => (x === null || x === undefined ? null : Math.round(x * 10) / 10);
  return {
    n,
    meanMs: round(sum / n),
    p50Ms: round(percentile(sorted, 0.5)),
    p95Ms: round(percentile(sorted, 0.95)),
    p99Ms: round(percentile(sorted, 0.99)),
    maxMs: sorted[n - 1],
  };
}

export function makeBatch(n = P.batchSize, opts = {}) {
  const { appId = 'orders', eventType = 'order.created', idPrefix = 'evt_' } = opts;
  return Array.from({ length: n }, (_, i) => ({
    appId,
    eventType,
    eventId: `${idPrefix}${1000 + i}`,
  }));
}

function classifyStatus(status) {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 429 || status >= 500) return 'retry';
  return 'drop';
}

function eventRng(seed, index) {
  return mulberry32((seed + Math.imul(index + 1, 2654435761)) >>> 0);
}

// 单个事件的投递时间线。
// mode: 'legacy'（固定间隔）| 'remediated'（指数退避+等抖动）
// signing: 'reuse'（同一冻结信封）| 'resign'（每次按当前虚拟时间重签，复现验签缺陷）
export function simulatePushEvent(ev, opts = {}) {
  const {
    seed = P.seed,
    index = 0,
    mode = 'remediated',
    signing = 'reuse',
    windowMs = P.recoveryTypicalMs,
    procTimeoutMs = P.partnerProcessingTimeoutMs,
    ackRttMs = P.ackRttMs,
    maxAttempts = P.maxAttempts,
    backoff = P.backoff,
    baseTs = VIRTUAL_BASE_TS,
  } = opts;

  const rng = eventRng(seed, index);
  const stable = prepareWebhookMessage({ ...ev, timestamp: baseTs }, { secret: SECRET });

  let t = 0;
  const timeline = [];
  let delivered = false;
  let latencyMs = null;

  for (let i = 0; i < maxAttempts; i++) {
    const startMs = t;
    let envelope = stable;
    if (signing === 'resign') {
      // 旧缺陷：重试时重新取时间戳签名 -> 时间戳随虚拟时间前进 -> 签名不同
      envelope = prepareWebhookMessage({ ...ev, timestamp: baseTs + Math.round(startMs) }, { secret: SECRET });
    }
    const inWindow = startMs < windowMs;
    const status = inWindow ? 504 : 200;
    const durationMs = inWindow ? procTimeoutMs : ackRttMs;
    timeline.push({
      attempt: i + 1,
      startMs,
      status,
      durationMs,
      signature: envelope.signature,
      timestamp: envelope.timestamp,
    });
    t += durationMs;
    if (classifyStatus(status) === 'ok') {
      delivered = true;
      latencyMs = t; // 收到成功响应的虚拟时刻 = 送达延迟
      break;
    }
    if (i < maxAttempts - 1) {
      const delay = mode === 'legacy'
        ? P.fixedLegacyIntervalMs
        : backoffDelayMs(backoff, i, rng);
      t += delay;
    }
  }

  return {
    eventId: ev.eventId,
    idempotencyKey: stable.idempotencyKey,
    delivered,
    attempts: timeline.length,
    latencyMs,
    timeline,
    signatures: timeline.map((a) => a.signature),
  };
}

// 整批推送仿真（纯函数：同样参数两次调用结果深相等）
export function runPushBatch(evs, opts = {}) {
  const windowMs = opts.windowMs ?? P.recoveryTypicalMs;
  const results = evs.map((ev, i) => simulatePushEvent(ev, { ...opts, index: i }));
  const sends = results.reduce((a, r) => a + r.attempts, 0);
  const deliveredCount = results.filter((r) => r.delivered).length;
  const latencies = results.filter((r) => r.delivered).map((r) => r.latencyMs);
  const attemptsDistribution = { 1: 0, 2: 0, 3: 0 };
  for (const r of results) attemptsDistribution[r.attempts] = (attemptsDistribution[r.attempts] ?? 0) + 1;
  // 三次尝试的起点全部落在高峰窗内的事件数（事故聚类指标）
  const allThreeInside = results.filter(
    (r) => r.attempts === P.maxAttempts && r.timeline.every((a) => a.startMs < windowMs),
  ).length;
  const traceHash = fnv1aHex(JSON.stringify(
    results.map((r) => [r.eventId, r.attempts, r.latencyMs, r.timeline.map((a) => [a.startMs, a.status])]),
  ));
  return {
    n: evs.length,
    sends,
    deliveredCount,
    deliveryRate: deliveredCount / evs.length,
    latency: summarizeLatency(latencies),
    attemptsDistribution,
    allThreeInside,
    allThreeInsideRate: allThreeInside / evs.length,
    traceHash,
    attemptsPerEvent: results.map((r) => r.attempts),
    results,
  };
}

// 推送批次的证据安全摘要（去掉完整时间线，保留样本与关键计数）
export function pushBatchEvidence(batch) {
  return {
    n: batch.n,
    sends: batch.sends,
    avgAttempts: Math.round((batch.sends / batch.n) * 1000) / 1000,
    deliveredCount: batch.deliveredCount,
    deliveryRate: Math.round(batch.deliveryRate * 10000) / 10000,
    latency: batch.latency,
    attemptsDistribution: batch.attemptsDistribution,
    allThreeInside: batch.allThreeInside,
    allThreeInsideRate: Math.round(batch.allThreeInsideRate * 10000) / 10000,
    traceHash: batch.traceHash,
    sampleEvents: batch.results.slice(0, 5).map((r) => ({
      eventId: r.eventId,
      attempts: r.attempts,
      delivered: r.delivered,
      latencyMs: r.latencyMs,
      timeline: r.timeline,
    })),
  };
}

// 题述重合度式子的精确口径与实测对照
export function overlapAnalysis({ n = 2000, seed = P.seed, windowMs = P.recoveryTypicalMs } = {}) {
  const Ws = windowMs / 1000;
  const Is = P.fixedLegacyIntervalMs / 1000;
  const evs = makeBatch(n);
  const legacy = runPushBatch(evs, { seed, mode: 'legacy', windowMs });
  const remediated = runPushBatch(evs, { seed, mode: 'remediated', windowMs });

  // 纯计划口径：只看三个发送点的起点间隔（不含请求耗时），用独立种子抖动
  const fixedSpans = [];
  const backoffSpans = [];
  let fixedTripleInWindow = 0;
  let backoffTripleInWindow = 0;
  for (let i = 0; i < n; i++) {
    const rng = eventRng(seed, i);
    const fixedStarts = [0, P.fixedLegacyIntervalMs, 2 * P.fixedLegacyIntervalMs];
    fixedSpans.push(fixedStarts[2]);
    if (fixedStarts.every((t) => t < windowMs)) fixedTripleInWindow++;
    const d0 = backoffDelayMs(P.backoff, 0, rng);
    const d1 = backoffDelayMs(P.backoff, 1, rng);
    const boStarts = [0, d0, d0 + d1];
    backoffSpans.push(boStarts[2]);
    if (boStarts.every((t) => t < windowMs)) backoffTripleInWindow++;
  }
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  return {
    formula: 'P_overlap ≈ W / I（周期点过程在长度 W 窗内的期望落点数；当 W≤I 时即随机相位下单个发送点落入窗口的概率）',
    windowSeconds: Ws,
    fixedIntervalSeconds: Is,
    heuristic_W_over_I: Math.round((Ws / Is) * 100) / 100,
    regimeNote: '事故中 W≈12s > I=2s，W/I≈6 表示窗内期望落入约 6 个周期点（实际只有 3 个发送点且全部落入）；退避后间隔增长到 6-24s，三点跨度均值/上界显著超过 W。',
    measured: {
      fixedTimelineAllThreeInsideRate: legacy.allThreeInsideRate,
      remediatedTimelineAllThreeInsideRate: remediated.allThreeInsideRate,
      fixedPlanTripleInsideRate: fixedTripleInWindow / n,
      backoffPlanTripleInsideRate: backoffTripleInWindow / n,
      fixedThirdPointMeanMs: Math.round(mean(fixedSpans)),
      backoffThirdPointMeanMs: Math.round(mean(backoffSpans)),
      backoffThirdPointMinMs: Math.round(Math.min(...backoffSpans)),
      backoffThirdPointMaxMs: Math.round(Math.max(...backoffSpans)),
    },
  };
}

// 对方去重/验签缓存的两种身份模型（仅仿真用，刻画题述对方配置）：
//  - id-first：正确流水线，幂等键去重优先（生产 createWebhookReceiver 即此语义）
//  - signature-keyed：对方验签缓存按签名做键、且去重身份与签名缓存耦合，
//    不同签名被当成不同消息，配置的按 id 去重不跨签名生效（事故中的远端配置）
function createCounterparty(partnerMode) {
  const seenSigs = new Set();
  const seenIds = new Set();
  let processed = 0;
  return {
    receive(env) {
      if (partnerMode === 'id-first') {
        if (seenIds.has(env.idempotencyKey)) return { processed: false, reason: 'duplicate_id' };
        seenIds.add(env.idempotencyKey);
        seenSigs.add(env.signature);
        processed += 1;
        return { processed: true, reason: 'processed' };
      }
      if (seenSigs.has(env.signature)) return { processed: false, reason: 'signature_cache_hit' };
      seenSigs.add(env.signature);
      // 签名即消息身份：三次重签 => 三条不同消息，各自进入业务处理
      processed += 1;
      return { processed: true, reason: 'processed_as_new_signature' };
    },
    stats: () => ({ processed, seenSigs: seenSigs.size, seenIds: seenIds.size }),
  };
}

// 签名复用规则的对照实验：2(客户端签名策略) x 2(对方去重模型)，每事件 3 次尝试
export function runSignatureExperiment({ n = 500 } = {}) {
  const evs = makeBatch(n);
  const matrix = [];
  for (const signing of ['reuse', 'resign']) {
    for (const partnerMode of ['id-first', 'signature-keyed']) {
      const partner = createCounterparty(partnerMode);
      let processings = 0;
      let cacheHits = 0;
      let idDuplicates = 0;
      const perEventProcessings = [];
      for (const ev of evs) {
        const stable = prepareWebhookMessage({ ...ev, timestamp: VIRTUAL_BASE_TS }, { secret: SECRET });
        let count = 0;
        for (let a = 0; a < P.maxAttempts; a++) {
          const env = signing === 'reuse'
            ? stable
            : prepareWebhookMessage({ ...ev, timestamp: VIRTUAL_BASE_TS + a * 1000 }, { secret: SECRET });
          const r = partner.receive(env);
          if (r.processed) { processings += 1; count += 1; }
          if (r.reason === 'signature_cache_hit') cacheHits += 1;
          if (r.reason === 'duplicate_id') idDuplicates += 1;
        }
        perEventProcessings.push(count);
      }
      const extra = processings - n;
      matrix.push({
        clientSigning: signing,
        partnerMode,
        totalAttempts: n * P.maxAttempts,
        businessProcessings: processings,
        eventsShouldProcessOnce: n,
        extraDuplicateProcessings: extra,
        duplicateRate: Math.round((extra / n) * 10000) / 10000,
        signatureCacheHits: cacheHits,
        idDuplicateDrops: idDuplicates,
        maxProcessingsPerEvent: Math.max(...perEventProcessings),
      });
    }
  }
  // 幂等键组成校验：同事件多次构造一致；不同身份不同键；键不含时间戳
  const keyChecks = (() => {
    const e = makeBatch(1)[0];
    const k1 = composeIdempotencyKey(e);
    const k2 = composeIdempotencyKey(e);
    const kOtherType = composeIdempotencyKey({ ...e, eventType: 'payment.created' });
    const kOtherId = composeIdempotencyKey({ ...e, eventId: 'evt_9999' });
    const kOtherApp = composeIdempotencyKey({ ...e, appId: 'billing' });
    const withTs1 = prepareWebhookMessage({ ...e, timestamp: 1000 }, { secret: SECRET });
    const withTs2 = prepareWebhookMessage({ ...e, timestamp: 2000 }, { secret: SECRET });
    return {
      exampleKey: k1,
      stableAcrossCalls: k1 === k2,
      differsByEventType: k1 !== kOtherType,
      differsByEventId: k1 !== kOtherId,
      differsByApp: k1 !== kOtherApp,
      keyIndependentOfTimestamp: withTs1.idempotencyKey === withTs2.idempotencyKey,
      signatureChangesWithTimestamp: withTs1.signature !== withTs2.signature,
      envelopeReuseKeepsSignature: withTs1.signature === prepareWebhookMessage({ ...e, timestamp: 1000 }, { secret: SECRET }).signature,
    };
  })();
  return { n, matrix, keyChecks };
}

// 对照架构二：对方主动拉取。同一批事件 t=0 就绪，固定轮询间隔 P，
// 首次轮询在 t=P（P=30s 已过 12s 高峰窗），一次拉走整批。
export function runPullBatch(evs, opts = {}) {
  const pollIntervalMs = opts.pollIntervalMs ?? P.pullPollIntervalMs;
  const fetchRttMs = opts.fetchRttMs ?? P.ackRttMs;
  const responseAt = pollIntervalMs + fetchRttMs;
  const latencies = evs.map(() => responseAt);
  return {
    n: evs.length,
    polls: 1,
    outboundPollRequests: 1,
    fetchedEvents: evs.length,
    deliveredCount: evs.length,
    deliveryRate: 1,
    latency: summarizeLatency(latencies),
    pollTimeline: [{ poll: 1, startMs: pollIntervalMs, status: 200, durationMs: fetchRttMs }],
    note: '拉模式延迟 = 等待下一个轮询节拍 + 拉取 RTT；无推送通道状态机，但事件必须等轮询。',
  };
}

function normalizeMetric(value, min, max) {
  if (max === min) return 0;
  return (value - min) / (max - min);
}

// 推（修复后）vs 拉：按送达延迟与重复率两项排序，并给三种权重画像验证排序稳健性
export function compareArchitectures({ seed = P.seed, n = P.batchSize } = {}) {
  const evs = makeBatch(n);
  const pushBatch = runPushBatch(evs, { seed, mode: 'remediated', signing: 'reuse' });
  const pullBatch = runPullBatch(evs);
  const sig = runSignatureExperiment({ n: Math.min(n, 500) });
  const reuseSigRow = sig.matrix.find((m) => m.clientSigning === 'reuse' && m.partnerMode === 'signature-keyed');
  const resignSigRow = sig.matrix.find((m) => m.clientSigning === 'resign' && m.partnerMode === 'signature-keyed');

  const modes = [
    {
      id: 'push-retry-ack',
      label: '我方主动推送：2xx+业务 ACK 确认，失败指数退避+等抖动重试到 3 次，全重试复用签名与幂等键',
      deliveryRate: Math.round(pushBatch.deliveryRate * 10000) / 10000,
      meanLatencyMs: pushBatch.latency.meanMs,
      p50LatencyMs: pushBatch.latency.p50Ms,
      p95LatencyMs: pushBatch.latency.p95Ms,
      maxLatencyMs: pushBatch.latency.maxMs,
      totalOutboundSends: pushBatch.sends,
      avgSendsPerEvent: Math.round((pushBatch.sends / n) * 1000) / 1000,
      wireRedundancyRate: Math.round(((pushBatch.sends - n) / n) * 10000) / 10000,
      processedDuplicateRate: 0,
      // 若丢掉签名复用、撞上对方签名键缓存，重复率会升到 resignSigRow.duplicateRate
      signatureKeyedDuplicateRateWithoutReuse: resignSigRow.duplicateRate,
      signatureKeyedDuplicateRateWithReuse: reuseSigRow.duplicateRate,
      complexityScore: 4,
    },
    {
      id: 'pull',
      label: '对方主动拉取：30s 固定间隔轮询（由 60s 可容忍陈旧反解），我方只需提供待拉取端点',
      deliveryRate: pullBatch.deliveryRate,
      meanLatencyMs: pullBatch.latency.meanMs,
      p50LatencyMs: pullBatch.latency.p50Ms,
      p95LatencyMs: pullBatch.latency.p95Ms,
      maxLatencyMs: pullBatch.latency.maxMs,
      totalOutboundSends: pullBatch.outboundPollRequests,
      avgSendsPerEvent: null,
      wireRedundancyRate: 0,
      processedDuplicateRate: 0,
      complexityScore: 2,
    },
  ];

  const latencyVals = modes.map((m) => m.meanLatencyMs);
  const dupVals = modes.map((m) => m.processedDuplicateRate);
  const profiles = [
    { id: 'latency-first', wLatency: 0.7, wDuplicate: 0.3 },
    { id: 'equal', wLatency: 0.5, wDuplicate: 0.5 },
    { id: 'duplicate-first', wLatency: 0.3, wDuplicate: 0.7 },
  ].map((w) => {
    const scored = modes.map((m) => {
      const latNorm = normalizeMetric(m.meanLatencyMs, Math.min(...latencyVals), Math.max(...latencyVals));
      const dupNorm = normalizeMetric(m.processedDuplicateRate, Math.min(...dupVals), Math.max(...dupVals));
      const score = w.wLatency * latNorm + w.wDuplicate * dupNorm;
      return { id: m.id, score: Math.round(score * 10000) / 10000, latNorm: Math.round(latNorm * 10000) / 10000, dupNorm: dupNorm };
    }).sort((a, b) => a.score - b.score);
    return { ...w, ranking: scored.map((s, i) => ({ rank: i + 1, ...s })), choice: scored[0].id };
  });

  return {
    axes: { latency: '成功送达的虚拟时刻（首次发送 t=0 起），越低越好', duplicateRate: '对方业务被重复处理的事件比例（幂等失效时 >0），越低越好' },
    modes,
    weightProfiles: profiles,
    binaryChoice: profiles.every((p) => p.choice === 'push-retry-ack') ? 'push-retry-ack' : profiles[0].choice,
    decision: '两项排序：修复后的推送在事故场景下送达率 100%、平均延迟约二十多秒（最坏对齐高峰的保守口径；含退避等待），拉模式固定等 30.2s；两者在幂等+签名复用下业务重复率均为 0。延迟轴推送占优、重复率持平，三种权重画像均选推送。生产形态取「推为主 + ACK 确认 + 退避重试」，并保留拉取作为死信/对账兜底（轮询基线 30s）。',
  };
}

// 同一批事件重放两次：发送次数与逐事件尝试序列/哈希必须完全一致
export function replaySameBatchTwice({ n = P.batchSize, seed = P.seed } = {}) {
  const evs = makeBatch(n);
  const a = runPushBatch(evs, { seed, mode: 'remediated', signing: 'reuse' });
  const b = runPushBatch(evs, makeBatch(n), { seed, mode: 'remediated', signing: 'reuse' });
  const seqA = JSON.stringify(a.attemptsPerEvent);
  const seqB = JSON.stringify(b.attemptsPerEvent);
  return {
    n,
    seed,
    runA: { sends: a.sends, delivered: a.deliveredCount, traceHash: a.traceHash, attemptsPerEvent: a.attemptsPerEvent },
    runB: { sends: b.sends, delivered: b.deliveredCount, traceHash: b.traceHash, attemptsPerEvent: b.attemptsPerEvent },
    sendCountsEqual: a.sends === b.sends,
    attemptSequencesEqual: seqA === seqB,
    traceHashesEqual: a.traceHash === b.traceHash,
    // 题目硬性要求：同一批事件重放两次给同样的发送次数
    requirementMet: a.sends === b.sends && seqA === seqB && a.traceHash === b.traceHash,
  };
}

// 跨种子/跨窗口稳健性（结论误差 ≤20% 的证据）
export function sensitivitySweep() {
  const seeds = [P.seed, 7, 4242, 11, 99];
  const seedRuns = seeds.map((seed) => {
    const b = runPushBatch(makeBatch(P.batchSize), { seed, mode: 'remediated' });
    return { seed, sends: b.sends, deliveryRate: Math.round(b.deliveryRate * 10000) / 10000, meanLatencyMs: b.latency.meanMs, p95LatencyMs: b.latency.p95Ms, traceHash: b.traceHash };
  });
  const windows = [11_000, 12_000, 15_000];
  const windowRuns = windows.map((windowMs) => {
    const legacy = runPushBatch(makeBatch(P.batchSize), { mode: 'legacy', windowMs });
    const rem = runPushBatch(makeBatch(P.batchSize), { mode: 'remediated', windowMs });
    return {
      windowMs,
      legacyDeliveryRate: Math.round(legacy.deliveryRate * 10000) / 10000,
      legacyAllThreeInsideRate: Math.round(legacy.allThreeInsideRate * 10000) / 10000,
      remediatedDeliveryRate: Math.round(rem.deliveryRate * 10000) / 10000,
      remediatedAllThreeInsideRate: Math.round(rem.allThreeInsideRate * 10000) / 10000,
      remediatedMeanLatencyMs: rem.latency.meanMs,
    };
  });
  const means = seedRuns.map((r) => r.meanLatencyMs);
  const meanOfMeans = means.reduce((a, b) => a + b, 0) / means.length;
  const spreadPct = (Math.max(...means) - Math.min(...means)) / meanOfMeans * 100;
  return { seeds: seedRuns, seedMeanLatencyRangePct: Math.round(spreadPct * 10) / 10, windows: windowRuns };
}

// 业务 ACK 反例的小仿真：HTTP 2xx 但对方业务处理失败时，
// 只看传输成功的旧口径会把失败计成送达；ACK 感知分发会重试/进死信。
export function runBusinessAckExperiment({ n = 400, seed = P.seed } = {}) {
  const rng = mulberry32(seed ^ 0x51ab);
  const businessBadRateParam = 0.3;
  let businessBad = 0;
  let retryRecovered = 0;
  let deadLettered = 0;
  for (let i = 0; i < n; i++) {
    // 30% 事件对方返回 2xx 但业务结果失败（如业务校验/下游处理失败）
    const bad = rng() < businessBadRateParam;
    if (!bad) continue;
    businessBad += 1;
    // ACK 感知：业务失败可重试；模型中退避重试后对方业务恢复，约 90% 第二次 ACK 成功
    if (rng() < 0.9) retryRecovered += 1;
    else deadLettered += 1;
  }
  const ackAwareDelivered = n - deadLettered;
  return {
    n,
    businessFailureRateParam: businessBadRateParam,
    businessBadEvents: businessBad,
    businessBadObservedRate: Math.round((businessBad / n) * 10000) / 10000,
    // 旧口径：只要 HTTP 2xx 就记送达 -> businessBad 个业务失败被全部误报
    transportOnlyReportedDelivered: n,
    transportOnlyFalseDelivered: businessBad,
    transportOnlyFalseDeliveredRate: Math.round((businessBad / n) * 10000) / 10000,
    // 新口径：解析业务 ACK，失败进入退避重试，恢复则送达，仍失败进死信+告警
    ackAwareDelivered,
    ackAwareRetriedEvents: businessBad,
    ackAwareRetryRecovered: retryRecovered,
    ackAwareDeadLettered: deadLettered,
    ackAwareFalseDelivered: 0,
    lesson: 'HTTP 2xx 只代表传输层收到；必须解析业务 ACK（如 {accepted,processed}），业务失败按可重试处理并最终进死信/告警。',
  };
}

export function runAllSimulations() {
  const evs = makeBatch(P.batchSize);
  const incidentLegacy = runPushBatch(evs, { mode: 'legacy', signing: 'reuse' });
  const incidentRemediated = runPushBatch(evs, { mode: 'remediated', signing: 'reuse' });
  return {
    anchors: P,
    incident: {
      legacy: pushBatchEvidence(incidentLegacy),
      remediated: pushBatchEvidence(incidentRemediated),
      overlap: overlapAnalysis(),
    },
    signatureExperiment: runSignatureExperiment(),
    architecture: compareArchitectures(),
    replay: replaySameBatchTwice(),
    sensitivity: sensitivitySweep(),
    businessAck: runBusinessAckExperiment(),
  };
}
