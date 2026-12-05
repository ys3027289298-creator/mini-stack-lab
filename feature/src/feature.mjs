
// 共享开关：快照版本、端侧缓存、过期降级、一致性
export function createSnapshot({ flags = {}, version = 1, now = () => Date.now() } = {}) {
  let snapshot = { flags: { ...flags }, version, at: now() };
  return {
    get() { return { ...snapshot, flags: { ...snapshot.flags } }; },
    // 端侧拿到的快照有版本号，旧版本的请求不该覆盖新版本
    apply({ flags, version: v }) {
      if (typeof v !== 'number' || v < snapshot.version) return { ok: false, reason: 'stale', serverVersion: snapshot.version };
      snapshot = { flags: { ...flags }, version: v, at: now() };
      return { ok: true, version: v };
    },
    // 快照过期：太久没更新就用默认值，别拿陈旧开关做决策
    isExpired({ maxAgeMs = 60000 } = {}) {
      return now() - snapshot.at > maxAgeMs;
    },
    get version() { return snapshot.version; },
  };
}

// 端侧缓存：先读本地快照避免白屏，再异步拉新的
export function resolveLocal({ local, remote, isExpired }) {
  if (local && !isExpired) return { use: local, refresh: false };
  if (remote) return { use: remote, refresh: false };
  if (local) return { use: local, refresh: true };
  return { use: null, refresh: true };
}

// 评估：开关值可以是布尔，也可以是按用户分桶的百分比
export function evaluate(def, user, bucketOf) {
  if (!def) return false;
  if (typeof def === 'boolean') return def;
  if (typeof def.percent === 'number') {
    if (!user) return false;
    const b = bucketOf ? bucketOf(user) : 0;
    return b < def.percent;
  }
  return false;
}
