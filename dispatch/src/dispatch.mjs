
// 审核结果分发：通过后通知商家走消息队列，队列至少一次投递 + 失败重试。
// 重试会让同一条审核结论被投递多次，因此每条通知带确定性幂等键，
// 消费端按键去重：无论重试多少次，商家只收到一次通知。

// 指数退避：attempt 从 1 开始（第 1 次失败后的等待），带上限与可选抖动
export function retryDelay(attempt, { baseMs = 1000, factor = 2, maxMs = 30000, jitterMs = 0, rng = Math.random } = {}) {
  const n = Math.max(1, Math.floor(attempt));
  const exp = Math.min(maxMs, baseMs * Math.pow(factor, n - 1));
  const jitter = jitterMs > 0 ? Math.floor(rng() * jitterMs) : 0;
  return exp + jitter;
}

// 幂等键：同一审核结论（同一审核单 + 商品 + 结论）的任何重投必须算出同一个键；
// 商家重新提交产生新审核单，键不同，属于应当通知的新事件。
export function notificationKey({ reviewId, productId, decision = 'approved', channel = 'merchant_notify' } = {}) {
  const subject = reviewId ?? productId ?? 'unknown';
  return `notify:${channel}:${subject}:${String(decision).toLowerCase()}`;
}

export function createDispatch({
  now = () => Date.now(),
  maxRetries = 3,
  baseMs = 1000,
  factor = 2,
  maxDelayMs = 30000,
} = {}) {
  const queue = [];
  const dedup = new Map(); // idempotencyKey -> { at, receipt }
  const sentLog = []; // 真正生效的通知副作用
  const retryLog = []; // 每次重试调度
  const deadLetters = []; // 超过重试上限的消息

  function keyOf(event) {
    return event.idempotencyKey ?? notificationKey(event);
  }

  // 生产：审核结论产生后入队一条通知消息
  function publish(event) {
    const key = keyOf(event);
    const msg = { msgId: event.msgId ?? `msg_${queue.length + 1}`, key, event, attempts: 0 };
    queue.push(msg);
    return msg;
  }

  // 消费一次投递（含重试后的再投递与 broker 重投）。
  // send(event, key) 是真正通知商家的副作用；失败抛错会触发退避重试。
  async function consume(msg, send) {
    msg.attempts += 1;
    const key = msg.key;
    if (dedup.has(key)) {
      return { delivered: false, duplicate: true, key, attempt: msg.attempts };
    }
    try {
      const receipt = await send(msg.event, key);
      dedup.set(key, { at: now(), receipt });
      sentLog.push({ key, at: now(), receipt, event: msg.event });
      return { delivered: true, duplicate: false, key, attempt: msg.attempts, receipt };
    } catch (err) {
      const error = err?.message ?? String(err);
      if (msg.attempts > maxRetries) {
        deadLetters.push({ msg, error, at: now() });
        return { delivered: false, dead: true, key, attempt: msg.attempts, error };
      }
      const delay = retryDelay(msg.attempts, { baseMs, factor, maxMs: maxDelayMs });
      retryLog.push({ key, attempt: msg.attempts, delay, at: now() });
      return { delivered: false, retry: true, delay, key, attempt: msg.attempts };
    }
  }

  // 驱动队列：逐条投递，失败按退避重试直到成功或进死信；sleep 可注入（测试不等待）
  async function drain(send, { sleep = async () => {} } = {}) {
    const msgs = queue.splice(0, queue.length);
    const summary = { messages: msgs.length, delivered: 0, retries: 0, duplicates: 0, dead: 0 };
    for (const msg of msgs) {
      let r = await consume(msg, send);
      while (r.retry) {
        summary.retries += 1;
        await sleep(r.delay, r);
        r = await consume(msg, send);
        if (r.duplicate) summary.duplicates += 1;
      }
      if (r.dead) summary.dead += 1;
      else if (r.delivered) summary.delivered += 1;
    }
    return summary;
  }

  // 模拟队列/broker 把已处理消息再次投递（ack 丢失、重复投递等）
  function redeliver(msg, send) {
    return consume(msg, send);
  }

  return {
    publish,
    consume,
    drain,
    redeliver,
    sent: () => [...sentLog],
    retries: () => [...retryLog],
    deadLetters: () => [...deadLetters],
    isDuplicate(key) {
      return dedup.has(key);
    },
    dedupSize: () => dedup.size,
    queueSize: () => queue.length,
  };
}
