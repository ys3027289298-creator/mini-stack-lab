
// 实时推送：心跳、断线重连、消息去重
export function createChannel({ heartbeatMs = 100, now = () => Date.now(), maxSeen = 64 } = {}) {
  const seen = new Set();
  const order = [];
  let lastBeat = now();
  let connected = true;
  return {
    touch() { lastBeat = now(); },
    tick() {
      if (!connected) return 'closed';
      if (now() - lastBeat > heartbeatMs) { connected = false; return 'timeout'; }
      return 'alive';
    },
    receive(msg) {
      if (!connected) return { accepted: false, reason: 'disconnected' };
      if (msg.id != null && seen.has(msg.id)) return { accepted: false, reason: 'duplicate' };
      if (msg.id != null) {
        seen.add(msg.id);
        order.push(msg.id);
        if (order.length > maxSeen) seen.delete(order.shift());
      }
      return { accepted: true };
    },
    seenCount() { return seen.size; },
    reconnect() { connected = true; lastBeat = now(); return 'connected'; },
    get connected() { return connected; },
  };
}

// 轮询间隔：可接受最大不一致时长的一半；修改均匀到达时平均滞后 = 间隔/2 = 上界/4
export function pollingInterval(maxStalenessMs) {
  return maxStalenessMs / 2
}

// 推送看门狗：连续 missThreshold 次心跳无响应才回退轮询，检测耗时 ≈ heartbeatMs × missThreshold
export function createHeartbeatGuard({
  heartbeatMs = 10_000,
  missThreshold = 3,
  now = () => Date.now(),
} = {}) {
  let mode = 'push'
  let misses = 0
  let lastBeat = now()
  return {
    pong() { misses = 0; lastBeat = now() },
    tick() {
      if (mode !== 'push') return mode
      if (now() - lastBeat > heartbeatMs) {
        misses += 1
        if (misses >= missThreshold) mode = 'polling'
      }
      return mode
    },
    recovered() { mode = 'push'; misses = 0; lastBeat = now() },
    get mode() { return mode },
    get misses() { return misses },
    get detectionMs() { return heartbeatMs * missThreshold },
  }
}

// 三种传输的单位时间请求数与一致延迟：
// - WebSocket：只有心跳算新请求，数据帧复用连接，延迟约一个单程
// - 长轮询：每个 hold 超时一次请求，每次变更还要立即重建一次请求，延迟约一个单程
// - 短轮询：固定间隔请求，变更平均滞后间隔的一半
export function compareTransports({
  heartbeatMs = 30_000,
  longPollTimeoutMs = 30_000,
  writesPerSecond = 0.1,
  oneWayLatencyMs = 100,
  pollIntervalMs = 30_000,
} = {}) {
  const perSecond = (ms) => 1000 / ms
  const transports = {
    websocket: {
      requestsPerSecond: perSecond(heartbeatMs),
      consistencyLatencyMs: oneWayLatencyMs,
    },
    longPolling: {
      requestsPerSecond: perSecond(longPollTimeoutMs) + writesPerSecond,
      consistencyLatencyMs: oneWayLatencyMs,
    },
    shortPolling: {
      requestsPerSecond: perSecond(pollIntervalMs),
      consistencyLatencyMs: pollIntervalMs / 2,
    },
  }
  const rank = (a, b) =>
    a.requestsPerSecond - b.requestsPerSecond ||
    a.consistencyLatencyMs - b.consistencyLatencyMs
  const ranking = Object.keys(transports).sort((a, b) => rank(transports[a], transports[b]))
  return { transports, ranking, choice: ranking[0] }
}

// 乱序缓冲：按 seq 连续投递，缺口等待，超时放弃
export function createReorderBuffer({ timeoutMs = 100, now = () => Date.now() } = {}) {
  let expected = 1;
  const pending = new Map();
  const arrivedAt = new Map();
  return {
    push(seq, payload) {
      if (seq < expected) return { deliver: [] };
      pending.set(seq, payload);
      arrivedAt.set(seq, now());
      const out = [];
      while (pending.has(expected)) {
        out.push(pending.get(expected));
        pending.delete(expected);
        arrivedAt.delete(expected);
        expected++;
      }
      return { deliver: out };
    },
    flushStale() {
      const out = [];
      for (const [seq, t] of [...arrivedAt]) {
        if (now() - t > timeoutMs) {
          out.push(pending.get(seq));
          pending.delete(seq);
          arrivedAt.delete(seq);
          expected = seq + 1;
        }
      }
      return out;
    },
    get next() { return expected; },
  };
}
