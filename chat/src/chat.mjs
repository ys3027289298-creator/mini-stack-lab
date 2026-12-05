
// 即时通讯：消息合并、未读计数、撤回、排序
export function createRoom() {
  const msgs = [];
  const readAt = new Map();
  let seq = 0;
  return {
    send({ from, text, at }) {
      const m = { id: ++seq, from, text, at, revoked: false };
      msgs.push(m);
      return m;
    },
    // 排序按时间，时间相同按序号，保证稳定
    sorted() {
      return [...msgs].sort((a, b) => a.at - b.at || a.id - b.id);
    },
    // 合并：同一人连续发言、间隔小于阈值，合并成一条
    merge({ gapMs = 60000 } = {}) {
      const out = [];
      for (const m of this.sorted()) {
        const last = out[out.length - 1];
        if (last && last.from === m.from && m.at - last.at <= gapMs && !last.revoked && !m.revoked) {
          last.text += '\n' + m.text;
          last.at = m.at;
          last.count = (last.count ?? 1) + 1;
        } else {
          out.push({ ...m, count: 1 });
        }
      }
      return out;
    },
    revoke(id) {
      const m = msgs.find((x) => x.id === id);
      if (!m) return { ok: false, reason: 'not_found' };
      m.revoked = true;
      m.text = '';
      return { ok: true };
    },
    // 未读：按人记录已读到哪条，撤回的消息不算未读
    markRead(user, id) { readAt.set(user, id); },
    unread(user) {
      const at = readAt.get(user) ?? 0;
      return msgs.filter((m) => m.id > at && !m.revoked && m.from !== user).length;
    },
    get size() { return msgs.length; },
  };
}
