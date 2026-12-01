// chain.mjs：A → B → C 多级调用链的确定性放大演示。
//
// 复盘里的反例：C 慢 → B 等 C 变慢 → A 超时 → A 按固定间隔重试三轮，
// 每一轮重试都变成一次新的 B→C 调用，而 B 在没有熔断时会把这些调用全部
// 转发给 C；加上各层超时预算不一致（A 先超时、B 仍在等 C），被 A 放弃的
// B→C 调用仍在 C 上占用资源，压力被放大最多 (1 + maxRetries) 倍。
//
// 结论对应到实现：熔断要放在 B 调 C 的那一层（placement: 'bc'），
// 而不是只在 A 层保护 A→B。本模块用同一故障时序对比 placement 'none' 与 'bc'。

import { createRng, hash01, jitteredDelayMs, RateCircuitBreaker, MinHeap, faultAt } from './resilience.mjs';

export const CHAIN_DEFAULTS = {
  seed: 20261202,
  clientCount: 40, // 同时首发的 A 调用数
  durationMs: 120000,
  aTimeoutMs: 3000, // A→B 超时（短于 B 等 C 的超时，制造级联超时）
  bTimeoutMs: 8000, // B→C 超时
  intervalMs: 1000,
  maxRetries: 3,
  jitterAmplitude: 0.5,
  healthyLatencyMs: 40,
  healthyFailureRate: 0.02,
  downLatencyMs: 1,
  // B→C 熔断（标定后的三参数由调用方传入）
  placement: 'none', // 'none' | 'bc'
  threshold: 0.1084,
  windowMs: 10000,
  minSamples: 20,
  backoffMs: 30000,
};

export function replayChain(input = {}) {
  const cfg = { ...CHAIN_DEFAULTS, ...input };
  const faults = input.faults ?? input.downstream?.faults ?? [];
  const rng = createRng(cfg.seed ^ 0x517cc1b7);
  const bc = cfg.placement === 'bc'
    ? new RateCircuitBreaker({
        threshold: cfg.threshold,
        windowMs: cfg.windowMs,
        minSamples: cfg.minSamples,
        backoffMs: cfg.backoffMs,
        name: 'B->C(chain)',
      })
    : null;

  const heap = new MinHeap();
  let seq = 0;
  const schedule = (e) => {
    e.seq = seq++;
    heap.push(e);
  };

  const requests = new Map(); // rid -> { done }
  const aAttempts = new Map(); // `rid#attempt` -> { settled }
  const bCalls = new Map(); // `rid#attempt` -> { settled, dispatchT }
  const counts = {
    aRequests: cfg.clientCount,
    aAttempts: 0,
    aRetries: 0,
    aSuccess: 0,
    aExhausted: 0,
    bCallsToC: 0,
    cReceived: 0,
    bShorted: 0,
    cCompleted: 0,
  };
  let cInFlight = 0;
  let cPeakInFlight = 0;

  const aKey = (rid, attempt) => `${rid}#${attempt}`;

  function settleA(rid, attempt, t, ok) {
    const key = aKey(rid, attempt);
    const st = aAttempts.get(key);
    if (!st || st.settled) return;
    st.settled = true;
    if (ok) {
      counts.aSuccess += 1;
      const req = requests.get(rid);
      if (req) req.done = true;
      return;
    }
    if (attempt >= cfg.maxRetries) {
      counts.aExhausted += 1;
      const req = requests.get(rid);
      if (req) req.done = true;
      return;
    }
    const delay = jitteredDelayMs(cfg.intervalMs, cfg.jitterAmplitude, rng());
    schedule({ kind: 'a-attempt', t: t + delay, rid, attempt: attempt + 1 });
  }

  function settleBCall(key, t, ok) {
    const bc2 = bCalls.get(key);
    if (!bc2 || bc2.settled) return;
    bc2.settled = true;
    if (bc) bc.complete(t, ok);
  }

  // C 侧服务时长与结果（确定性）。
  function cService(tDispatch, callSeq) {
    const f = faultAt(faults, tDispatch);
    if (f && f.kind === 'down') return { serviceMs: cfg.downLatencyMs, ok: false };
    if (f && f.kind === 'slow') {
      const latency = Number(f.latencyMs) || 9000;
      return { serviceMs: latency, ok: hash01(callSeq * 5 + 1) >= (f.failureRate ?? 0.0) };
    }
    const serviceMs = Math.round(cfg.healthyLatencyMs * (0.6 + 0.8 * hash01(callSeq * 3 + 1)));
    return { serviceMs, ok: hash01(callSeq * 7 + 13) >= cfg.healthyFailureRate };
  }

  for (let i = 0; i < cfg.clientCount; i++) {
    const rid = `A${i}`;
    requests.set(rid, { done: false });
    schedule({ kind: 'a-attempt', t: 0, rid, attempt: 0 });
  }

  let callSeq = 0;
  while (heap.size) {
    const e = heap.pop();
    if (e.t > cfg.durationMs) break;

    if (e.kind === 'a-attempt') {
      const req = requests.get(e.rid);
      if (!req || req.done) continue;
      const key = aKey(e.rid, e.attempt);
      if (!aAttempts.has(key)) aAttempts.set(key, { settled: false });
      counts.aAttempts += 1;
      if (e.attempt > 0) counts.aRetries += 1;

      // A 的超时兜底：到点 A 不再等 B。
      schedule({ kind: 'a-timeout', t: e.t + cfg.aTimeoutMs, rid: e.rid, attempt: e.attempt });

      // B 调 C：先走 B→C 层熔断（正确落点）。
      const gate = bc ? bc.acquire(e.t) : 'proceed';
      if (gate === 'shorted') {
        counts.bShorted += 1;
        // B 快速返回熔断错误，A 立即按失败处理（其超时事件稍后被去重）。
        settleA(e.rid, e.attempt, e.t, false);
        continue;
      }

      counts.bCallsToC += 1;
      counts.cReceived += 1;
      const bKey = key;
      bCalls.set(bKey, { settled: false, dispatchT: e.t });
      callSeq += 1;
      const svc = cService(e.t, callSeq);
      cInFlight += 1;
      if (cInFlight > cPeakInFlight) cPeakInFlight = cInFlight;
      schedule({ kind: 'c-done', t: e.t + svc.serviceMs, bKey, rid: e.rid, attempt: e.attempt, ok: svc.ok });
      // B 等 C 的超时：到点 B 先于/晚于 C 完成都以此去重。
      schedule({ kind: 'b-timeout', t: e.t + cfg.bTimeoutMs, bKey, rid: e.rid, attempt: e.attempt });
      continue;
    }

    if (e.kind === 'a-timeout') {
      // A 层超时：级联超时的关键——A 放弃等待，但 B→C 调用仍在 C 上。
      settleA(e.rid, e.attempt, e.t, false);
      continue;
    }

    if (e.kind === 'b-timeout') {
      settleBCall(e.bKey, e.t, false);
      // B 向 A 返回超时；若 A 已先超时则 settleA 内部去重。
      settleA(e.rid, e.attempt, e.t, false);
      continue;
    }

    if (e.kind === 'c-done') {
      counts.cCompleted += 1;
      cInFlight = Math.max(0, cInFlight - 1);
      const bc2 = bCalls.get(e.bKey);
      const withinBTimeout = bc2 && e.t <= bc2.dispatchT + cfg.bTimeoutMs;
      if (bc2 && !bc2.settled && withinBTimeout) {
        settleBCall(e.bKey, e.t, e.ok);
        settleA(e.rid, e.attempt, e.t, e.ok);
      } else {
        // C 晚于 B 超时完成：B 已按超时结算，这里只做在途计数。
        settleBCall(e.bKey, e.t, e.ok);
      }
      continue;
    }
  }

  return {
    scenario: 'chain-a-b-c',
    deterministic: true,
    placement: cfg.placement,
    seed: cfg.seed,
    config: {
      clientCount: cfg.clientCount,
      aTimeoutMs: cfg.aTimeoutMs,
      bTimeoutMs: cfg.bTimeoutMs,
      intervalMs: cfg.intervalMs,
      maxRetries: cfg.maxRetries,
      jitterAmplitude: cfg.jitterAmplitude,
      threshold: cfg.threshold,
      windowMs: cfg.windowMs,
      minSamples: cfg.minSamples,
      backoffMs: cfg.backoffMs,
    },
    breakerTrips: bc ? bc.trips : 0,
    tripLog: bc ? bc.tripLog.map((x) => ({ ...x })) : [],
    counts,
    amplification: counts.cReceived / cfg.clientCount,
    cPeakInFlight,
  };
}
