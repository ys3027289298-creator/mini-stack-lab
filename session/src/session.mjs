
// 会话：跨端共享、刷新令牌轮换、并发刷新只放行一个
export function createSessionStore({ now = () => Date.now() } = {}) {
  const sessions = new Map();
  return {
    create(userId, { ttlMs = 1000, device = 'web' } = {}) {
      const id = `s_${userId}_${device}_${now()}`;
      sessions.set(id, { userId, device, at: now(), ttlMs, refreshed: 0 });
      return id;
    },
    validate(id) {
      const s = sessions.get(id);
      if (!s) return { ok: false, reason: 'not_found' };
      if (now() - s.at >= s.ttlMs) return { ok: false, reason: 'expired' };
      return { ok: true, userId: s.userId, device: s.device };
    },
    // 刷新令牌：旧令牌立即失效，防止重放
    refresh(id) {
      const s = sessions.get(id);
      if (!s) return null;
      if (now() - s.at >= s.ttlMs) return null;
      sessions.delete(id);
      const next = `s_${s.userId}_${s.device}_${now()}_r${s.refreshed + 1}`;
      sessions.set(next, { ...s, at: now(), refreshed: s.refreshed + 1 });
      return next;
    },
    revokeDevice(userId, device) {
      let n = 0;
      for (const [id, s] of [...sessions]) {
        if (s.userId === userId && s.device === device) { sessions.delete(id); n++; }
      }
      return n;
    },
    devicesOf(userId) {
      return [...new Set([...sessions.values()].filter((s) => s.userId === userId).map((s) => s.device))];
    },
  };
}

// 并发刷新：同一个旧令牌只换一次，其余拿同一个新令牌
export function createRefreshGate(refreshFn) {
  const inflight = new Map();
  return {
    async refresh(id) {
      if (inflight.has(id)) return inflight.get(id);
      const p = refreshFn(id).finally(() => inflight.delete(id));
      inflight.set(id, p);
      return p;
    },
    get pending() { return inflight.size; },
  };
}
