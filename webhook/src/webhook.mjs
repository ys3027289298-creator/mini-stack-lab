
// 出站 webhook：投递、分类、指数退避+抖动重试、签名复用、幂等键
//
// 事故结论（对应 artifacts/report.md 与 artifacts/conclusions.json）：
//   1. 「三次都失败」= 旧策略非 2xx 即重试 + 固定间隔无退避，三个点全落在对方
//      负载高峰的十几秒窗口内（504 处理超时）。修复：指数退避 + 抖动，基数按
//      对方典型恢复耗时标定（WEBHOOK_RELIABILITY.recoveryTypicalMs）。
//   2. 重试时重新取时间戳签名 -> 对方验签缓存按签名做键，三次签名不同被当成三条
//      消息。修复：一个事件只签名一次，所有重试复用同一个冻结信封（signature 与
//      timestamp 都不变）。
//   3. 幂等键由稳定事件身份组成（appId:eventType:eventId，不含时间戳/尝试次数），
//      与签名一起在首次投递前生成、全程复用；对方按 id/键去重才能生效。

// 32 位 FNV-1a（与历史 signPayload 完全一致，保留原哈希行为）
export function fnv1a32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

export function fnv1aHex(str) {
  return fnv1a32(str).toString(16).padStart(8, '0');
}

// 确定性随机数（仿真/测试用）：核心结果不允许 Math.random/Date.now 进入，
// 固定种子下同一批事件重放两次得到完全相同的发送次数与时间线。
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// 三个结论的标定常量（单一事实源；bench 与测试都从这里取数）
// ---------------------------------------------------------------------------

export const IDEMPOTENCY_KEY_PREFIX = 'whk';
export const IDEMPOTENCY_KEY_VERSION = 'v1';

// 事故场景的标定锚点：
//  - recoveryTypicalMs：对方负载高峰/恢复的典型耗时，题述「十几秒」取 12s
//  - signatureWindowMs：对方验签时间窗（也是其去重/验签缓存的最大保留量级），5 分钟
//  - pullPollIntervalMs：对照架构（对方主动拉）的轮询间隔，由可容忍陈旧 60s、
//    容忍 1 次漏轮按最坏收敛反解：(60000-200)/(1+1) ≈ 29900 -> 取 30000
export const WEBHOOK_RELIABILITY = Object.freeze({
  maxAttempts: 3,
  recoveryTypicalMs: 12_000,
  // 旧策略：固定间隔 2s（事故复现用；叠加 3s 处理超时后三次起点为 0/5/10s，
  // 全部落在 12s 高峰窗内，第三次 504 在约 13s 返回，与「十几秒内三次超时」吻合）
  fixedLegacyIntervalMs: 2_000,
  // 退避参数：base = 典型恢复耗时 12s；倍率 2；等抖动使每次延迟落在
  // [base*2^k/2, base*2^k]，既指数拉开又不会像 full jitter 那样把首次重试抖到 0
  backoff: Object.freeze({ baseMs: 12_000, factor: 2, maxMs: 60_000, jitter: 'equal' }),
  // 新策略最坏重试跨度（等抖动上界）：d0<=12s, d1<=24s -> 末次发送 <=36s，
  // 加请求耗时仍远小于 5 分钟去重窗口 —— 「重试久 -> 去重窗口要更长」的量化边界
  maxRetryHorizonMs: 36_000,
  signatureWindowMs: 300_000,
  maxDedupWindowMs: 300_000,
  pullPollIntervalMs: 30_000,
  pullMaxStalenessMs: 60_000,
  ackRttMs: 200,
  partnerProcessingTimeoutMs: 3_000,
  batchSize: 2000,
  seed: 20261206,
});

// 单元测试/轻量调用的默认退避：机制与生产一致（指数+等抖动），基数小、不拖慢套件；
// 生产接线请用 createProductionDispatcher() 或传入 WEBHOOK_RELIABILITY.backoff。
export const DEFAULT_BACKOFF = Object.freeze({
  baseMs: 100,
  factor: 2,
  maxMs: 1_000,
  jitter: 'equal',
});

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 单次退避延迟（纯函数；rng 可注入种子随机）。attempt 为「第几次失败之后」的
// 0 基序号：第一次失败后 attempt=0 -> base*1，第二次失败后 attempt=1 -> base*2。
export function backoffDelayMs(policy, attempt, rng = Math.random) {
  const { baseMs = 100, factor = 2, maxMs = Number.POSITIVE_INFINITY, jitter = 'equal' } = policy || {};
  const exp = baseMs * Math.pow(factor, attempt);
  const capped = Math.min(exp, maxMs);
  switch (jitter) {
    case 'none':
      return capped;
    case 'full':
      return rng() * capped;
    case 'decorrelated': {
      // 去相关抖动：delta = min(cap, base*3)  style；这里保持与指数同尺度的有界抖动
      return Math.min(maxMs, baseMs * 3 * rng());
    }
    case 'equal':
    default:
      // 等抖动：一半确定性指数底 + 一半随机，保证 [capped/2, capped] 不塌缩到 0
      return capped / 2 + rng() * (capped / 2);
  }
}

// 幂等键组成：固定前缀/版本 + 应用(租户) + 事件类型 + 业务事件 id。
// 刻意不含时间戳、签名、尝试次数 —— 这些每次重试都变，不能进键。
export function composeIdempotencyKey({ appId = 'default', eventType = 'event', eventId } = {}) {
  if (eventId === undefined || eventId === null || eventId === '') {
    throw new Error('composeIdempotencyKey: eventId 不能为空（幂等键必须绑定稳定事件身份）');
  }
  const safe = (x) => String(x).replace(/[^A-Za-z0-9._-]/g, '_');
  return [IDEMPOTENCY_KEY_PREFIX, IDEMPOTENCY_KEY_VERSION, safe(appId), safe(eventType), safe(eventId)].join(':');
}

// 签名规范串：把幂等键/事件 id/载荷与时间戳绑定，保证签名覆盖去重身份。
// 接收方必须用同一规范化方式验签。
export function canonicalSignString({ eventId, idempotencyKey, payload, timestamp }, secret) {
  return secret + JSON.stringify({ eventId: String(eventId), idempotencyKey, payload }) + timestamp;
}

export function signEnvelope(envelope, secret) {
  return { signature: fnv1aHex(canonicalSignString(envelope, secret)) };
}

// 事件 -> 一次性冻结的出站信封：时间戳与签名只在这里取一次/算一次，
// 之后所有重试都复用同一个对象（同一 signature、同一 timestamp、同一 key）。
export function prepareWebhookMessage(event = {}, { secret = '', now = () => Date.now() } = {}) {
  const eventId = event.eventId ?? event.id;
  if (eventId === undefined || eventId === null) {
    throw new Error('prepareWebhookMessage: 需要 eventId（或 id）作为稳定事件身份');
  }
  const appId = event.appId ?? 'default';
  const eventType = event.eventType ?? event.type ?? 'event';
  const idempotencyKey = event.idempotencyKey ?? composeIdempotencyKey({ appId, eventType, eventId });
  const timestamp = Number(event.timestamp ?? event.signedAt ?? (typeof now === 'function' ? now() : now));
  const payload = event.payload ?? event.data ?? {};
  const envelope = {
    eventId: String(eventId),
    idempotencyKey,
    timestamp,
    payload,
    signature: secret ? signEnvelope({ eventId, idempotencyKey, payload, timestamp }, secret).signature : (event.signature ?? null),
  };
  return Object.freeze(envelope);
}

// 接收方参考实现（正确的验签/时间窗/幂等流水线）：
// 验签 -> 时间窗 -> 验签缓存(按签名) -> 幂等键去重，任何一步失败都不处理业务。
// 我们发出的稳定信封让「按签名缓存」与「按 id 去重」两层看到的身份始终一致。
export function createWebhookReceiver({ secret = '', windowMs = WEBHOOK_RELIABILITY.signatureWindowMs, now = () => Date.now() } = {}) {
  const seenKeys = new Set();
  const seenSignatures = new Set();
  let processed = 0;
  return {
    // 返回 { ok, reason, duplicate }
    accept(envelope) {
      if (secret) {
        const expected = signEnvelope(envelope, secret).signature;
        if (envelope.signature !== expected) return { ok: false, reason: 'bad_signature' };
      }
      if (typeof envelope.timestamp !== 'number' || !Number.isFinite(envelope.timestamp)) {
        return { ok: false, reason: 'bad_timestamp' };
      }
      const current = typeof now === 'function' ? now() : now;
      if (Math.abs(current - envelope.timestamp) > windowMs) return { ok: false, reason: 'expired' };
      if (envelope.signature && seenSignatures.has(envelope.signature)) {
        return { ok: false, reason: 'signature_cached', duplicate: true };
      }
      if (envelope.signature) seenSignatures.add(envelope.signature);
      if (envelope.idempotencyKey && seenKeys.has(envelope.idempotencyKey)) {
        return { ok: false, reason: 'duplicate_key', duplicate: true };
      }
      if (envelope.idempotencyKey) seenKeys.add(envelope.idempotencyKey);
      processed += 1;
      return { ok: true, reason: 'processed' };
    },
    stats() {
      return { processed, seenKeys: seenKeys.size, seenSignatures: seenSignatures.size };
    },
    reset() {
      seenKeys.clear();
      seenSignatures.clear();
      processed = 0;
    },
  };
}

// 出站分发器：分类、重试、指数退避+抖动、签名信封复用、投递历史。
// options:
//   maxAttempts  总尝试次数（含首次），默认 3（与事故三次一致）
//   timeoutMs    透传给 send 的超时提示
//   backoff      退避策略（默认轻量 DEFAULT_BACKOFF；生产传 WEBHOOK_RELIABILITY.backoff）
//   rng/sleep/now 可注入随机/等待/时钟，测试与仿真用虚拟时间保证确定性
//   secret       配置后 deliver 会在循环外构造一次签名信封并在所有重试复用
//   isBusinessSuccess(body)  2xx 后的业务 ACK 判定；返回 false 视为业务失败（可重试），
//                            解决「只看传输成功、对方业务失败我们不知道」的反例
export function createDispatcher({
  maxAttempts = 3,
  timeoutMs = 1000,
  backoff = DEFAULT_BACKOFF,
  rng = Math.random,
  sleep = realSleep,
  now = () => Date.now(),
  secret = '',
  isBusinessSuccess = null,
} = {}) {
  const log = [];

  function normalizeSendResult(result) {
    if (typeof result === 'number') return { status: result, body: undefined };
    if (result && typeof result === 'object') {
      return { status: Number(result.status ?? result.code), body: result.body ?? result.data };
    }
    return { status: undefined, body: undefined };
  }

  return {
    // 投递失败返回可重试标记，4xx 不重试（对方明确拒绝）
    classify(status) {
      if (status >= 200 && status < 300) return 'ok';
      if (status === 429 || status >= 500) return 'retry';
      return 'drop';
    },

    async deliver(input, send) {
      const { url } = input;
      // 信封在重试循环之外构造一次：签名/时间戳/幂等键全程复用
      let envelope = null;
      if (input.message) {
        envelope = input.message;
      } else if (input.event) {
        envelope = prepareWebhookMessage(input.event, { secret: input.secret ?? secret, now });
      } else if (input.secret || secret || input.eventId || input.id || input.idempotencyKey) {
        envelope = prepareWebhookMessage(
          { ...input, eventId: input.eventId ?? input.id, payload: input.payload },
          { secret: input.secret ?? secret, now },
        );
      }
      const stableRequest = envelope ?? input.payload;

      let last;
      for (let i = 0; i < maxAttempts; i++) {
        try {
          const raw = await send(url, stableRequest, timeoutMs, { attempt: i + 1, envelope });
          const { status, body } = normalizeSendResult(raw);
          const kind = this.classify(status);
          let effective = kind;
          let businessOk = true;
          if (kind === 'ok' && typeof isBusinessSuccess === 'function') {
            businessOk = Boolean(isBusinessSuccess(body, { status, envelope }));
            if (!businessOk) effective = 'business_fail';
          }
          log.push({
            url,
            status,
            attempt: i + 1,
            kind: effective,
            ...(envelope ? { idempotencyKey: envelope.idempotencyKey, signature: envelope.signature, timestamp: envelope.timestamp } : {}),
          });
          if (effective === 'ok') {
            return {
              ok: true,
              attempts: i + 1,
              ...(envelope ? { idempotencyKey: envelope.idempotencyKey, signature: envelope.signature, timestamp: envelope.timestamp } : {}),
            };
          }
          if (kind === 'drop') {
            return { ok: false, reason: 'rejected', status, attempts: i + 1, ...(envelope ? { idempotencyKey: envelope.idempotencyKey } : {}) };
          }
          // retry 或 business_fail：记录最后状态，继续退避重试
          last = effective === 'business_fail' ? 'business_failed' : status;
        } catch (e) {
          log.push({ url, error: e.message, attempt: i + 1, kind: 'error' });
          last = 'error';
        }
        if (i < maxAttempts - 1) {
          const delay = backoffDelayMs(backoff, i, rng);
          await sleep(delay);
        }
      }
      return { ok: false, reason: 'exhausted', last, attempts: maxAttempts, ...(envelope ? { idempotencyKey: envelope.idempotencyKey } : {}) };
    },
    history() {
      return [...log];
    },
  };
}

// 生产接线：标定后的退避参数 + 真实时钟/随机/等待。
// 业务代码用 createProductionDispatcher({ secret, isBusinessSuccess }) 即可获得
// 与 bench 仿真一致的重试节奏（基数=对方典型恢复耗时 12s，指数 2 倍 + 等抖动）。
export function createProductionDispatcher(options = {}) {
  return createDispatcher({
    maxAttempts: WEBHOOK_RELIABILITY.maxAttempts,
    backoff: WEBHOOK_RELIABILITY.backoff,
    ...options,
  });
}

// 签名载荷：带时间戳，接收方校验时间窗防重放（历史 API，保持不变）
export function signPayload(payload, secret, timestamp) {
  const s = secret + JSON.stringify(payload) + timestamp;
  return { sig: fnv1aHex(s), timestamp };
}
