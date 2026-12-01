
// 会话：跨端共享、刷新令牌轮换、并发刷新只放行一个

// 百分位（nearest-rank）。没有样本时返回 dflt
export function percentile(values, p = 0.99, dflt = 0) {
  if (!values?.length) return dflt;
  const xs = [...values].sort((a, b) => a - b);
  const rank = Math.min(xs.length - 1, Math.max(0, Math.ceil(p * xs.length) - 1));
  return xs[rank];
}

// 刷新接口耗时的滚动窗口。阈值取分位（默认 p99），不取均值：
// 均值约 120 ms，而尾部（弱网、冷连接）能到几百 ms，用均值会让这批请求提前放弃
export function createLatencyWindow({ window = 200, p = 0.99, dfltMs = 500, minSamples = 20 } = {}) {
  const samples = [];
  return {
    record(ms) {
      if (!Number.isFinite(ms) || ms < 0) return;
      samples.push(ms);
      if (samples.length > window) samples.shift();
    },
    get count() { return samples.length; },
    get p() { return p; },
    percentile(q = p) { return percentile(samples, q, dfltMs); },
    // 样本太少时 p99 没有意义，退回默认阈值，冷启动也能用
    thresholdMs() {
      return samples.length < minSamples ? dfltMs : percentile(samples, p, dfltMs);
    },
  };
}

export function createSessionStore({ now = () => Date.now(), seqStart = 0 } = {}) {
  const sessions = new Map();
  const fences = new Map(); // `${userId}\0${device}` -> 撤销时刻的 epoch
  let seq = seqStart;
  let epoch = 0;

  const keyOf = (userId, device) => `${userId}\u0000${device}`;
  // 撤销栅栏：epoch <= 栅栏的会话一律失效；撤销后重新登录的 epoch 更大，可用
  const isRevoked = (s) => {
    const fence = fences.get(keyOf(s.userId, s.device));
    return fence !== undefined && s.epoch <= fence;
  };
  // 撤销的会话留在表里只作墓碑，供 validate 区分 revoked / not_found；
  // 所有读路径都先过栅栏，墓碑不会重新变成有效会话
  const sweep = () => {
    for (const [id, s] of sessions) {
      if (isRevoked(s) || now() - s.at >= s.ttlMs) sessions.delete(id);
    }
  };
  const issue = (s) => {
    s.epoch = ++epoch;
    const id = `s_${s.userId}_${s.device}_${now()}_${seq++}`;
    sessions.set(id, s);
    return id;
  };

  function beginRefresh(id) {
    const s = sessions.get(id);
    if (!s) return null;
    if (isRevoked(s)) { sessions.delete(id); return null; }
    if (now() - s.at >= s.ttlMs) return null;
    return { id, epoch: s.epoch, userId: s.userId, device: s.device };
  }

  // 提交前再校验一次：begin 之后落地的撤销，也要让这次刷新失败，不能复活会话
  function commitRefresh(ticket) {
    const s = ticket ? sessions.get(ticket.id) : undefined;
    if (!s || s.epoch !== ticket.epoch || isRevoked(s)) return null;
    if (now() - s.at >= s.ttlMs) return null;
    sessions.delete(ticket.id);
    return issue({ ...s, at: now(), refreshed: s.refreshed + 1 });
  }

  return {
    create(userId, { ttlMs = 1000, device = 'web' } = {}) {
      return issue({ userId, device, at: now(), ttlMs, refreshed: 0 });
    },
    validate(id) {
      const s = sessions.get(id);
      if (!s) return { ok: false, reason: 'not_found' };
      if (isRevoked(s)) return { ok: false, reason: 'revoked' };
      if (now() - s.at >= s.ttlMs) return { ok: false, reason: 'expired' };
      return { ok: true, userId: s.userId, device: s.device };
    },
    beginRefresh,
    commitRefresh,
    // 刷新令牌：旧令牌立即失效，防止重放
    refresh(id) {
      const t = beginRefresh(id);
      return t ? commitRefresh(t) : null;
    },
    // 按设备撤销：写 epoch 栅栏，该设备在途与后续的刷新都立即失败，不等令牌过期
    revokeDevice(userId, device) {
      // 只写栅栏、不动表：撤销前已发出的刷新在 commit 时看到栅栏会失败，
      // 不会把删掉的会话重新插回来
      let n = 0;
      for (const s of sessions.values()) {
        if (s.userId === userId && s.device === device && !isRevoked(s)) n++;
      }
      fences.set(keyOf(userId, device), ++epoch);
      return n;
    },
    devicesOf(userId) {
      return [...new Set(
        [...sessions.values()]
          .filter((s) => s.userId === userId && !isRevoked(s))
          .map((s) => s.device),
      )];
    },
    // 墓碑与过期项按需清理
    sweep,
  };
}

// 等待封顶：底层刷新不中断，只是告诉调用方已经超过预算，应由调用方转重新登录
function withTimeout(p, ms) {
  if (!(ms > 0)) return p;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(`refresh_timeout:${ms}`);
      err.code = 'refresh_timeout';
      err.timeoutMs = ms;
      reject(err);
    }, ms);
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

// 并发刷新：同一个旧令牌只换一次，其余等同一结果；
// 等待预算 = 刷新接口 p99，样本不足时用默认值
export function createRefreshGate(
  refreshFn,
  { timeoutMs, latency = createLatencyWindow(), now = () => Date.now() } = {},
) {
  const inflight = new Map();

  function start(id) {
    const started = now();
    const p = Promise.resolve()
      .then(() => refreshFn(id))
      .then(
        (v) => { latency.record(now() - started); return v; },
        (err) => { latency.record(now() - started); throw err; },
      );
    // 预算在入口处定死，后来加入的等待者复用同一份，不会各自再等一轮
    const entry = { p, budgetMs: timeoutMs ?? latency.thresholdMs() };
    inflight.set(id, entry);
    const done = () => { if (inflight.get(id) === entry) inflight.delete(id); };
    p.then(done, done);
    return entry;
  }

  return {
    refresh(id) {
      const entry = inflight.get(id) ?? start(id);
      return withTimeout(entry.p, entry.budgetMs);
    },
    get pending() { return inflight.size; },
    get timeoutMs() { return timeoutMs ?? latency.thresholdMs(); },
    get latency() { return latency; },
  };
}
