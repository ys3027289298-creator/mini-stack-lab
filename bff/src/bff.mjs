
// BFF 聚合：并行拉取、部分失败降级、超时熔断
export async function aggregate(sources, { timeoutMs = 50 } = {}) {
  const results = {};
  const errors = {};
  const settled = await Promise.allSettled(
    Object.entries(sources).map(([k, fn]) =>
      Promise.race([
        fn(),
        new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout:${k}`)), timeoutMs)),
      ]).then((v) => ({ k, v }))
    )
  );
  for (const s of settled) {
    if (s.status === 'fulfilled') results[s.value.k] = s.value.v;
    else {
      const m = /timeout:(\w+)/.exec(s.reason?.message ?? '');
      errors[m ? m[1] : 'unknown'] = s.reason?.message ?? 'error';
    }
  }
  return { data: results, errors, ok: Object.keys(errors).length === 0 };
}

// 熔断：连续失败到阈值后短路，冷却期后放一个探测
export function createBreaker({ threshold = 3, cooldownMs = 100, now = () => Date.now() } = {}) {
  let fails = 0;
  let openedAt = 0;
  let state = 'closed';
  return {
    async run(fn) {
      if (state === 'open') {
        if (now() - openedAt < cooldownMs) return { shorted: true };
        state = 'half';
      }
      try {
        const v = await fn();
        fails = 0; state = 'closed';
        return { ok: true, value: v };
      } catch (err) {
        fails++;
        if (fails >= threshold) { state = 'open'; openedAt = now(); }
        throw err;
      }
    },
    get state() { return state; },
  };
}

// ---------- 聚合层的边界 ----------
// 聚合层只该服务值得为它多一跳的页面：
// - 只有一个来源时没有可合并的，直接前端请求；
// - 访问量占比低于阈值时，多一个部署单元的成本摊不平，前端并发请求更划算。
// 决定部署形态，不决定运行时行为。
export function chooseLayer({ trafficShare = 1, sourceCount = 0, minShare = 0.05 } = {}) {
  if (!Number.isInteger(sourceCount) || sourceCount < 0) return null;
  if (!Number.isFinite(trafficShare) || !Number.isFinite(minShare)) return null;
  if (sourceCount <= 1) return { layer: 'direct', reason: 'no_aggregation' };
  if (trafficShare < minShare) return { layer: 'direct', reason: 'low_traffic' };
  return { layer: 'bff', reason: 'aggregation_pays_off' };
}

// ---------- 缓存 ----------
// 稳定序列化：对象按键名排序，数组保持顺序，undefined/函数不参与键。
// 同一份聚合配置重算两次（字段顺序不同、对象重新构造）都会得到同一个键。
function stable(v, seen) {
  if (v === undefined) return undefined;
  if (v === null) return 'null';
  const t = typeof v;
  if (t === 'string') return JSON.stringify(v);
  if (t === 'number') return Number.isFinite(v) ? String(v) : 'null';
  if (t === 'boolean') return v ? 'true' : 'false';
  if (t === 'bigint') return `${v}n`;
  if (t === 'function' || t === 'symbol') return undefined;
  if (t !== 'object') return undefined;
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (seen.has(v)) return JSON.stringify('[Circular]');
  seen.add(v);
  let out;
  if (Array.isArray(v)) {
    out = '[' + v.map((x) => stable(x, seen) ?? 'null').join(',') + ']';
  } else {
    const keys = Object.keys(v)
      .filter((k) => stable(v[k], seen) !== undefined)
      .sort();
    out = '{' + keys.map((k) => JSON.stringify(k) + ':' + stable(v[k], seen)).join(',') + '}';
  }
  seen.delete(v);
  return out;
}

// 页面参数组合 → 缓存键。BFF 的键是页面维度，不是下游的资源 id。
export function cacheKey(config) {
  return stable(config, new WeakSet()) ?? 'null';
}

// 页面维度：页面名 + 参数 + 聚合配置 + 来源清单。来源名排序后入键，顺序不影响结果。
export function pageCacheKey({ page = '', params = {}, config = {}, sources } = {}) {
  return cacheKey({
    page,
    params,
    config,
    sources: Array.isArray(sources) ? [...sources].sort() : sources,
  });
}

// 两级缓存的 TTL：BFF 必须明显短于下游，差值（陈旧窗口）按下游数据变化频率算。
// 变化越快，差值越大；但至少保留两成（明显短），至多八成（BFF 仍要有可用期）。
export function planTtl({
  downstreamTtlMs,
  changeIntervalMs,
  tolerance = 0.2,
  minGapRatio = 0.2,
  maxGapRatio = 0.8,
} = {}) {
  if (!Number.isFinite(downstreamTtlMs) || downstreamTtlMs <= 0) return null;
  if (!Number.isFinite(changeIntervalMs) || changeIntervalMs < 0) return null;
  if (!Number.isFinite(tolerance) || tolerance < 0) return null;
  const desiredGapMs = changeIntervalMs;
  const minGapMs = Math.max(1, Math.round(downstreamTtlMs * minGapRatio));
  const maxGapMs = Math.max(minGapMs, Math.round(downstreamTtlMs * maxGapRatio));
  const gapMs = Math.min(maxGapMs, Math.max(minGapMs, Math.round(desiredGapMs)));
  const bffTtlMs = downstreamTtlMs - gapMs;
  const clamped = desiredGapMs < minGapMs || desiredGapMs > maxGapMs;
  return {
    downstreamTtlMs,
    bffTtlMs,
    gapMs,
    desiredGapMs,
    clamped,
    withinTolerance: gapWithinTolerance(gapMs, desiredGapMs, tolerance),
    tolerance,
  };
}

// 实际陈旧窗口与目标窗口的误差，默认两成以内算合格
export function gapWithinTolerance(actualGapMs, desiredGapMs, tolerance = 0.2) {
  if (!Number.isFinite(actualGapMs) || !Number.isFinite(desiredGapMs)) return false;
  if (!Number.isFinite(tolerance) || tolerance < 0) return false;
  if (desiredGapMs <= 0) return true;
  return Math.abs(actualGapMs - desiredGapMs) / desiredGapMs <= tolerance;
}

// 简单 TTL 缓存：页面级的键，到期即失效，容量按写入顺序淘汰
export function createTtlCache({ now = () => Date.now(), maxEntries = 1000 } = {}) {
  const entries = new Map();
  return {
    get(key) {
      const e = entries.get(key);
      if (!e) return { hit: false, reason: 'miss' };
      const ageMs = now() - e.at;
      if (ageMs >= e.ttlMs) {
        entries.delete(key);
        return { hit: false, reason: 'expired' };
      }
      return { hit: true, value: e.value, ageMs, remainingMs: e.ttlMs - ageMs };
    },
    set(key, value, ttlMs) {
      if (!key || !Number.isFinite(ttlMs) || ttlMs <= 0) return false;
      if (!entries.has(key) && entries.size >= maxEntries) {
        entries.delete(entries.keys().next().value);
      }
      entries.set(key, { value, at: now(), ttlMs });
      return true;
    },
    delete(key) { return entries.delete(key); },
    clear() { entries.clear(); },
    get size() { return entries.size; },
  };
}

// ---------- 一致性降级 ----------
function isSupported(spec) {
  return spec !== null && typeof spec === 'object' && spec.supportsConsistentRead === true;
}

async function runSource(key, spec, { asOf, timeoutMs, now }) {
  const fetch = typeof spec === 'function' ? spec : spec?.fetch;
  if (typeof fetch !== 'function') throw new TypeError(`source_not_callable:${key}`);
  const supported = isSupported(spec);
  // 支持一致性读的下游收到时间戳；不支持的不传，事后只能标记
  const call = supported ? fetch({ asOf }) : fetch();
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`timeout:${key}`);
      err.code = 'TIMEOUT';
      err.key = key;
      reject(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  try {
    const out = await Promise.race([Promise.resolve(call), guard]);
    // 支持一致性读的下游应回显读到的数据时间点，用来验证它确实按 asOf 读。
    // 没回显就不拿本地时钟冒充——本地收数时刻不等于下游数据版本。
    if (supported && out && typeof out === 'object' && 'value' in out) {
      return {
        value: out.value,
        at: Number.isFinite(out.asOf) ? out.asOf : null,
        fetchedAt: now(),
        supported,
      };
    }
    return { value: out, at: null, fetchedAt: now(), supported };
  } finally {
    clearTimeout(timer);
  }
}

// 聚合快照：尽量让下游按同一个时间点读；读不了就接受最终一致，
// 把时间对不齐、以及无法验证的来源逐个标出来，不假装是同一时刻的数据。
export async function aggregateConsistent(
  sources,
  { timeoutMs = 50, asOf = null, toleranceMs = 0, now = () => Date.now() } = {}
) {
  const list = Object.entries(sources ?? {});
  const support = new Map(list.map(([k, spec]) => [k, isSupported(spec)]));
  const settled = await Promise.all(
    list.map(async ([k, spec]) => {
      try {
        return { k, ok: true, ...(await runSource(k, spec, { asOf, timeoutMs, now })) };
      } catch (err) {
        return { k, ok: false, message: err?.message ?? 'error', timedOut: err?.code === 'TIMEOUT' };
      }
    })
  );

  const data = {};
  const errors = {};
  const meta = {};
  for (const r of settled) {
    if (r.ok) {
      data[r.k] = r.value;
      meta[r.k] = {
        at: r.at, fetchedAt: r.fetchedAt, supported: r.supported, failed: false,
        unverified: r.supported && r.at == null,
      };
    } else {
      errors[r.k] = r.message;
      meta[r.k] = { at: null, fetchedAt: null, supported: support.get(r.k) === true, failed: true };
    }
  }

  const okKeys = settled.filter((r) => r.ok).map((r) => r.k);
  // 只拿下游回显的数据时间点比较；不回显的既不能算一致也不能算不一致
  const stampKeys = okKeys.filter((k) => meta[k].supported && meta[k].at != null);
  const stampTimes = stampKeys.map((k) => meta[k].at);
  const skewMs = stampTimes.length > 1
    ? Math.max(...stampTimes) - Math.min(...stampTimes)
    : 0;
  const referenceMs = asOf != null
    ? asOf
    : (stampTimes.length ? Math.max(...stampTimes) : null);

  const marks = [];
  for (const k of okKeys) {
    const m = meta[k];
    if (!m.supported) {
      marks.push({ key: k, reason: 'unsupported', at: null, fetchedAt: m.fetchedAt });
      continue;
    }
    if (m.unverified) {
      marks.push({ key: k, reason: 'unverified', at: null, fetchedAt: m.fetchedAt });
      continue;
    }
    if (referenceMs != null && Math.abs(m.at - referenceMs) > toleranceMs) {
      marks.push({ key: k, reason: 'skew', at: m.at, referenceMs });
    }
  }

  const errorCount = Object.keys(errors).length;
  const consistent = marks.length === 0 && errorCount === 0;
  return {
    data,
    errors,
    ok: errorCount === 0,
    consistency: {
      requestedAsOf: asOf ?? null,
      consistent,
      degraded: !consistent,
      toleranceMs,
      skewMs,
      referenceMs,
      unsupported: okKeys.filter((k) => !meta[k].supported),
      inconsistent: marks.map((m) => m.key),
      marks,
      sources: meta,
    },
  };
}

// ---------- 组合 ----------
// 一个页面的聚合层：边界判定 + 页面级缓存 + 带着一致性标记的聚合。
export function createBff({
  page = '',
  sources = {},
  config = {},
  downstreamTtlMs,
  changeIntervalMs,
  trafficShare = 1,
  minShare = 0.05,
  timeoutMs = 50,
  toleranceMs = 0,
  now = () => Date.now(),
  cache,
} = {}) {
  const decision = chooseLayer({ trafficShare, sourceCount: Object.keys(sources).length, minShare });
  const ttl = planTtl({ downstreamTtlMs, changeIntervalMs });
  const store = cache ?? createTtlCache({ now });
  const sourceNames = Object.keys(sources).sort();
  // 键含页面、参数和聚合配置；不含函数本身，配置里该放能标识来源版本的字段
  const keyFor = (params = {}) => pageCacheKey({ page, params, config, sources: sourceNames });

  return {
    decision,
    ttl,
    keyFor,
    async fetch(params = {}, { asOf = null, force = false } = {}) {
      const key = keyFor(params);
      // 只有走 BFF 的页面才需要页面级缓存；一致性读的时间点不进页面键，直接绕过
      const cacheable = decision?.layer === 'bff' && ttl != null && asOf == null;

      if (cacheable && !force) {
        const hit = store.get(key);
        if (hit.hit) {
          return {
            ...hit.value,
            layer: 'bff',
            cache: { hit: true, key, ageMs: hit.ageMs, remainingMs: hit.remainingMs },
          };
        }
      }

      const result = await aggregateConsistent(sources, { timeoutMs, asOf, toleranceMs, now });
      const out = {
        ...result,
        layer: decision?.layer ?? 'direct',
        cache: {
          hit: false,
          key,
          ttlMs: cacheable ? ttl.bffTtlMs : null,
          reason: decision?.layer !== 'bff'
            ? 'direct_layer'
            : (asOf != null ? 'consistent_read' : 'miss'),
        },
      };
      // 部分失败的结果不缓存，避免把错误固定一整个 TTL；降级快照缓存但带着标记
      if (cacheable && result.ok) {
        store.set(key, {
          data: result.data,
          errors: result.errors,
          ok: result.ok,
          consistency: result.consistency,
        }, ttl.bffTtlMs);
      }
      return out;
    },
    invalidate(params = {}) { return store.delete(keyFor(params)); },
    clear() { store.clear(); },
    get cacheSize() { return store.size; },
  };
}
