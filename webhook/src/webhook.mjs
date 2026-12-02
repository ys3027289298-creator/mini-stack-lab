
// 出站 webhook：投递、重试、去重、超时
export function createDispatcher({ maxAttempts = 3, timeoutMs = 1000 } = {}) {
  const log = [];
  return {
    // 投递失败返回可重试标记，4xx 不重试（对方明确拒绝）
    classify(status) {
      if (status >= 200 && status < 300) return 'ok';
      if (status === 429 || status >= 500) return 'retry';
      return 'drop';
    },
    async deliver({ url, payload }, send) {
      let last;
      for (let i = 0; i < maxAttempts; i++) {
        try {
          const status = await send(url, payload, timeoutMs);
          const kind = this.classify(status);
          log.push({ url, status, attempt: i + 1, kind });
          if (kind === 'ok') return { ok: true, attempts: i + 1 };
          if (kind === 'drop') return { ok: false, reason: 'rejected', status, attempts: i + 1 };
          last = status;
        } catch (e) {
          log.push({ url, error: e.message, attempt: i + 1, kind: 'error' });
          last = 'error';
        }
      }
      return { ok: false, reason: 'exhausted', last, attempts: maxAttempts };
    },
    history() { return [...log]; },
  };
}

// 签名载荷：带时间戳，接收方校验时间窗防重放
export function signPayload(payload, secret, timestamp) {
  let h = 0x811c9dc5;
  const s = secret + JSON.stringify(payload) + timestamp;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return { sig: h.toString(16).padStart(8, '0'), timestamp };
}
