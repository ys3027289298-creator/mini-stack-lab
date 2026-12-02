
// 通知中心：多通道、去重、聚合、已读状态
export function createCenter({ now = () => Date.now(), mergeMs = 1000 } = {}) {
  const items = [];
  const seen = new Set();
  const read = new Set();
  return {
    // 同 key 在窗口内合并成一条，只累加计数
    push({ key, channel = 'inbox', title, body }) {
      if (key && seen.has(key)) {
        const cur = items.find((i) => i.key === key);
        if (cur && now() - cur.at < mergeMs) {
          cur.count++;
          cur.title = title ?? cur.title;
          return { ok: true, merged: true, id: cur.id };
        }
        return { ok: false, reason: 'duplicate' };
      }
      if (key) seen.add(key);
      const id = items.length + 1;
      items.push({ id, key, channel, title, body, at: now(), count: 1 });
      return { ok: true, merged: false, id };
    },
    // 按通道分发：每个通道有自己的配额
    forChannel(channel, limit = 50) {
      return items.filter((i) => i.channel === channel).slice(-limit).reverse();
    },
    markRead(id) { read.add(id); return true; },
    unread(channel) {
      return items.filter((i) => i.channel === channel && !read.has(i.id)).length;
    },
    all() { return [...items]; },
    clear(channel) {
      for (let i = items.length - 1; i >= 0; i--) if (items[i].channel === channel) items.splice(i, 1);
      return items.length;
    },
  };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// 唯一键 = 业务类型 + 业务 id + 状态。
// 多个生产方、重试投递都落到同一个键；状态变了才是新事件。
// 缺项返回 null：宁可不去重，也不把不同事件误合。
export function dedupeKey({ type, id, status } = {}) {
  if (!type || id == null || id === '' || !status) return null;
  return `${type}:${id}:${status}`;
}

// 聚合窗口由用户平均查看通知的间隔决定，并夹在上下限内：
// 太短会吵，太长会积压重要更新。
export function aggregationWindow({ viewIntervalMs = 2 * HOUR, minMs = 15 * MINUTE, maxMs = 8 * HOUR } = {}) {
  if (!Number.isFinite(viewIntervalMs) || viewIntervalMs <= 0) return minMs;
  return Math.min(maxMs, Math.max(minMs, viewIntervalMs));
}

// 从已读时间戳算出平均查看间隔；同一时刻的多次已读算一次。
// 少于两次查看没有间隔可算，返回 null，由调用方用默认值。
export function averageViewInterval(viewTimes = []) {
  const t = viewTimes.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (t.length < 2) return null;
  let sum = 0, n = 0;
  for (let i = 1; i < t.length; i++) {
    const d = t[i] - t[i - 1];
    if (d > 0) { sum += d; n++; }
  }
  return n ? sum / n : null;
}

// 按类型的聚合策略。聚合维度固定为业务实体（type + id），不按用户维度，
// 否则同一用户的多笔订单会被并成一条，点进去还要再找。
export const TYPE_POLICY = Object.freeze({
  transactional: Object.freeze({ aggregate: false, factor: 0 }), // 支付/退款：逐条即时
  logistics: Object.freeze({ aggregate: true, factor: 1 }),     // 物流：跟查看间隔
  marketing: Object.freeze({ aggregate: true, factor: 4 }),     // 营销：强聚合
  default: Object.freeze({ aggregate: true, factor: 1 }),
});

// 业务侧各自的叫法归到三类，否则订单状态会落进 default 被聚合
const TYPE_ALIASES = Object.freeze({
  order: 'transactional', payment: 'transactional', refund: 'transactional',
  invoice: 'transactional', shipping: 'logistics', delivery: 'logistics',
  promo: 'marketing', campaign: 'marketing',
});

export function policyFor(type) {
  const cat = TYPE_ALIASES[type] ?? type;
  return TYPE_POLICY[cat] ?? TYPE_POLICY.default;
}

export function windowFor(type, { viewIntervalMs, minMs, maxMs } = {}) {
  const p = policyFor(type);
  if (!p.aggregate) return 0;
  const cap = maxMs ?? 8 * HOUR;
  return Math.min(cap, aggregationWindow({ viewIntervalMs, minMs, maxMs }) * p.factor);
}

// 聚合后条数 ≈ 事件数 /（窗口内事件密度 × 窗口小时数）。
// 一个窗口里平均能合并 density * window 条事件，商就是大致剩余条数。
// 向上取整：第一个事件开一个窗口。
export function estimateAggregatedCount({ events = 0, densityPerHour = 0, windowMs = 0 } = {}) {
  if (!(events > 0)) return 0;
  if (!(densityPerHour > 0) || !(windowMs > 0)) return events;
  const perBucket = densityPerHour * (windowMs / HOUR);
  return Math.min(events, Math.max(1, Math.ceil(events / perBucket)));
}

// 按业务实体估：把每个实体自己的事件流按「事件数 ÷ 该实体窗口内密度」算，
// 再求和。全局密度会把不同实体的事件摊平，估出的条数会偏低。
// 密度用活跃时长算（每个间隔封顶一个窗口），长静默段不稀释密度；
// 长时间安静之后再来的事件本来就会另起一条，不该拉低密度。
export function estimateByEntity(events = [], { viewIntervalMs } = {}) {
  const groups = new Map();
  for (const e of events) {
    if (e?.type == null || e.id == null) continue;
    const k = `${e.type}:${e.id}`;
    const g = groups.get(k) ?? { type: e.type, ats: [], count: 0 };
    if (Number.isFinite(e.at)) g.ats.push(e.at);
    g.count++;
    groups.set(k, g);
  }
  let total = 0;
  const byType = {};
  for (const g of groups.values()) {
    const w = windowFor(g.type, { viewIntervalMs });
    const ats = [...g.ats].sort((a, b) => a - b);
    const n = g.count;
    let density = 0;
    let count = ats.length;
    if (w > 0 && count) {
      let active = 0;
      for (let i = 1; i < count; i++) active += Math.min(ats[i] - ats[i - 1], w);
      density = active > 0 ? count / (active / HOUR) : count; // 全部同一窗口：整串算作 1 个活跃小时
    }
    const est = estimateAggregatedCount({ events: n, densityPerHour: density, windowMs: w });
    total += est;
    byType[g.type] = (byType[g.type] ?? 0) + est;
  }
  return { total, byType };
}

// 通知管线：先按键去重，再按业务实体聚合，按类型策略决定窗口。
// 同一串事件重放两次（全新管线）条数一致；重放已见过的键不新增。
export function createPipeline({
  now = () => Date.now(),
  viewIntervalMs = 2 * HOUR,
  minMs = 15 * MINUTE,
  maxMs = 8 * HOUR,
  ttlMs = 24 * HOUR,
} = {}) {
  const baseMs = aggregationWindow({ viewIntervalMs, minMs, maxMs });
  const seen = new Map(); // 去重键 -> 首次到达时间，按 ttl 清理
  const buckets = new Map(); // 业务实体 -> 聚合中的事件
  const delivered = [];
  const stats = { sent: 0, duplicates: 0, merged: 0 };
  let seq = 0;

  function prune(t) {
    for (const [k, at] of seen) if (t - at >= ttlMs) seen.delete(k);
  }

  function build(type, bizId, events, since, at, windowMs) {
    seq++;
    const last = events[events.length - 1];
    const n = {
      id: seq, type, bizId, entityKey: `${type}:${bizId}`,
      status: last.status, statuses: events.map((e) => e.status),
      title: events.length === 1 ? last.title : `${last.title ?? '更新'} 等 ${events.length} 条`,
      body: last.body,
      count: events.length, aggregated: events.length > 1,
      at, since, windowMs,
    };
    delivered.push(n);
    stats.sent++;
    stats.merged += events.length - 1;
    return n;
  }

  // 同一业务实体的不同状态各自是一个事件；只有完全相同的键才算重复。
  // 这些键来自多个生产方和重试，都落到这里。
  function flushDue(t) {
    const out = [];
    for (const [bk, b] of [...buckets]) {
      if (t - b.since >= b.windowMs) {
        buckets.delete(bk);
        out.push(build(b.type, b.bizId, b.events, b.since, t, b.windowMs));
      }
    }
    return out;
  }

  function openBucket(event, t) {
    const bk = `${event.type}:${event.id}`;
    let b = buckets.get(bk);
    if (!b) {
      const p = policyFor(event.type);
      b = { type: event.type, bizId: event.id, since: t, windowMs: Math.min(maxMs, baseMs * p.factor), events: [] };
      buckets.set(bk, b);
    }
    return b;
  }

  return {
    ingest(event = {}) {
      const t = now();
      prune(t);
      const due = flushDue(t);
      const key = dedupeKey(event);
      if (key && seen.has(key)) {
        stats.duplicates++;
        return { emitted: due, duplicate: true };
      }
      if (key) seen.set(key, t);

      const p = policyFor(event.type);
      const ev = { status: event.status, title: event.title, body: event.body, at: t };
      if (!p.aggregate || !event.type || event.id == null) {
        const n = build(event.type, event.id, [ev], t, t, 0);
        return { emitted: [...due, n], duplicate: false };
      }
      openBucket(event, t).events.push(ev);
      return { emitted: due, duplicate: false };
    },
    // 收尾：把还在窗口里的聚合立即发出
    flush() {
      const t = now();
      const out = [];
      for (const [bk, b] of [...buckets]) {
        buckets.delete(bk);
        out.push(build(b.type, b.bizId, b.events, b.since, t, b.windowMs));
      }
      return out;
    },
    all() { return [...delivered]; },
    pending() { return buckets.size; },
    stats() { return { ...stats, stateKeys: seen.size + buckets.size }; },
  };
}

// 两种去重实现对照：
// - sender 发送前用集合去重：重复到达率 0，但要维护去重键 + 在途重试记录
// - receiver 接收端按键幂等：实现简单，但重复投递会先到达用户
// rankBy 决定排序主项：默认先比重复率（低者优先），同分再比状态量。
export function compareDedupeStrategies({ attempts = 0, unique = 0, retryState = 0, rankBy = 'duplicateRate' } = {}) {
  const a = Math.max(0, Math.trunc(attempts));
  const u = Math.min(a, Math.max(0, Math.trunc(unique)));
  const r = Math.max(0, Math.trunc(retryState));
  const dup = a - u;
  const rows = [
    { strategy: 'sender', duplicateArrivals: 0, duplicateRate: 0, stateKeys: u + r },
    { strategy: 'receiver', duplicateArrivals: dup, duplicateRate: a ? dup / a : 0, stateKeys: u },
  ];
  const cmp = rankBy === 'stateKeys'
    ? (x, y) => x.stateKeys - y.stateKeys || x.duplicateRate - y.duplicateRate
    : (x, y) => x.duplicateRate - y.duplicateRate || x.stateKeys - y.stateKeys;
  rows.sort(cmp);
  return rows;
}

// 发送前集合去重：同键在 ttl 内只放行一次
export function createSenderDedupe({ ttlMs = 24 * HOUR, now = () => Date.now() } = {}) {
  const seen = new Map();
  return {
    check(key) {
      if (!key) return { send: true };
      const t = now();
      for (const [k, at] of seen) if (t - at >= ttlMs) seen.delete(k);
      if (seen.has(key)) return { send: false, reason: 'duplicate' };
      seen.set(key, t);
      return { send: true };
    },
    size() { return seen.size; },
  };
}

// 接收端按键幂等：先接收再按 key 丢弃，键数有上限（LRU 淘汰）
export function createReceiverDedupe({ maxKeys = 1024 } = {}) {
  const seen = new Set();
  const order = [];
  return {
    accept(key) {
      if (!key) return true;
      if (seen.has(key)) return false;
      seen.add(key);
      order.push(key);
      if (order.length > maxKeys) seen.delete(order.shift());
      return true;
    },
    size() { return seen.size; },
  };
}
