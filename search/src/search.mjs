
// 搜索页：查询解析、高亮片段、分页、空态
export function parseQuery(input) {
  const raw = String(input ?? '').trim();
  const tokens = raw.split(/\s+/).filter(Boolean);
  const must = [];
  const exclude = [];
  const plain = [];
  for (const t of tokens) {
    if (t.startsWith('-') && t.length > 1) exclude.push(t.slice(1));
    else if (t.startsWith('+') && t.length > 1) must.push(t.slice(1));
    else plain.push(t);
  }
  return { plain, must, exclude, empty: raw.length === 0 };
}

// 片段：截取命中词周围的一段，前后加省略号
export function snippet(text, term, { radius = 20 } = {}) {
  const s = String(text ?? '');
  const i = s.toLowerCase().indexOf(String(term).toLowerCase());
  if (i < 0) return null;
  const from = Math.max(0, i - radius), to = Math.min(s.length, i + term.length + radius);
  return (from > 0 ? '…' : '') + s.slice(from, to) + (to < s.length ? '…' : '');
}

// 分页：页数按总数与每页算，超出范围夹住
export function paginate(total, page, perPage) {
  if (perPage <= 0) return { pages: 0, page: 1, from: 0, to: 0 };
  const pages = Math.ceil(total / perPage);
  const p = Math.max(1, Math.min(pages || 1, page));
  return { pages, page: p, from: (p - 1) * perPage, to: Math.min(total, p * perPage) };
}

// 空态：查询为空与无结果是两种情况，文案不一样
export function emptyState(query, resultCount) {
  if (!query.trim()) return 'idle';
  if (resultCount === 0) return 'no_result';
  return 'ready';
}
