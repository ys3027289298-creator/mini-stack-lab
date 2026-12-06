
// 审核台缩略图缓存：TTL 默认 24 小时。
// 缓存条目记录它所源自的商品图内容哈希；过期条目一律不得再当作当前图返回，
// 调用方必须回源重新取图，而不是把旧缩略图当成审核依据。
export const DEFAULT_THUMB_TTL_MS = 24 * 60 * 60 * 1000;

export function thumbKey(productId, size = 'thumb') {
  return `${productId}:${size}`;
}

export function createThumbCache({ ttlMs = DEFAULT_THUMB_TTL_MS, now = () => Date.now() } = {}) {
  const store = new Map();

  return {
    ttlMs,
    // 写入缩略图缓存；hash 是缩略图对应源图的内容哈希（身份），不是缩略图文件本身
    put(key, { hash = null, at } = {}) {
      const entry = { key, hash, at: at ?? now(), hits: 0 };
      store.set(key, entry);
      return { ...entry };
    },
    // 命中且仍在 TTL 内才返回副本；过期则删除并返回 null
    get(key) {
      const e = store.get(key);
      if (!e) return null;
      if (now() - e.at > ttlMs) {
        store.delete(key);
        return null;
      }
      e.hits += 1;
      return { ...e };
    },
    // 不删除的状态探查：fresh / expired / missing，供审核闸门决定是否回源
    inspect(key, at = now()) {
      const e = store.get(key);
      if (!e) return { state: 'missing' };
      return at - e.at <= ttlMs
        ? { state: 'fresh', entry: { ...e } }
        : { state: 'expired', entry: { ...e } };
    },
    isFresh(key, at = now()) {
      return this.inspect(key, at).state === 'fresh';
    },
    ageMs(key, at = now()) {
      const e = store.get(key);
      return e ? at - e.at : null;
    },
    // 清理所有过期条目，返回清理数量
    purgeExpired(at = now()) {
      let removed = 0;
      for (const [k, e] of store) {
        if (at - e.at > ttlMs) {
          store.delete(k);
          removed += 1;
        }
      }
      return removed;
    },
    size() {
      return store.size;
    },
    clear() {
      store.clear();
    },
  };
}
