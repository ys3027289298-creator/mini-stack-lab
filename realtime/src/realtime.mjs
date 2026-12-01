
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
