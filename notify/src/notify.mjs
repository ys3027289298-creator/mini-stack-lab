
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
