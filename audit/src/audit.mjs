
// 审计日志：链式校验、按条件查询、导出
export function createAudit({ now = () => Date.now() } = {}) {
  const entries = [];
  let head = '0'.repeat(16);
  const hash = (s) => {
    let h1 = 0x811c9dc5, h2 = 0x1000193;
    for (let i = 0; i < s.length; i++) {
      h1 ^= s.charCodeAt(i); h1 = Math.imul(h1, 16777619) >>> 0;
      h2 = (h2 + s.charCodeAt(i) * (i + 1)) >>> 0;
    }
    return (h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0'));
  };
  return {
    // 每条带前一条的哈希，改一条就断链
    append({ actor, action, target, detail }) {
      const body = JSON.stringify({ actor, action, target, detail: detail ?? null, at: now() });
      const prev = head;
      head = hash(prev + body);
      entries.push({ seq: entries.length + 1, body, prev, hash: head });
      return entries.length;
    },
    verify() {
      let prev = '0'.repeat(16);
      for (const e of entries) {
        const want = hash(prev + e.body);
        if (e.prev !== prev || e.hash !== want) return { ok: false, at: e.seq };
        prev = e.hash;
      }
      return { ok: true, count: entries.length };
    },
    query({ actor, action, from, to } = {}) {
      return entries
        .map((e) => ({ ...e, data: JSON.parse(e.body) }))
        .filter((e) => (actor === undefined || e.data.actor === actor))
        .filter((e) => (action === undefined || e.data.action === action))
        .filter((e) => (from === undefined || e.data.at >= from))
        .filter((e) => (to === undefined || e.data.at <= to));
    },
    export() { return entries.map((e) => e.body); },
    get size() { return entries.length; },
  };
}
