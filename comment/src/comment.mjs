
// 评论：嵌套、分页、排序、敏感词
export function buildTree(list) {
  const byId = new Map(list.map((c) => [c.id, { ...c, children: [] }]));
  const roots = [];
  for (const c of byId.values()) {
    const parent = c.parentId ? byId.get(c.parentId) : null;
    if (parent) parent.children.push(c); else roots.push(c);
  }
  return roots;
}

// 嵌套深度：超过上限要把深层收平，否则前端渲染会爆
export function flattenDeep(tree, { maxDepth = 3, depth = 0 } = {}) {
  const out = [];
  for (const c of tree) {
    out.push({ ...c, depth, collapsed: depth >= maxDepth });
    if (depth < maxDepth && c.children?.length) out.push(...flattenDeep(c.children, { maxDepth, depth: depth + 1 }));
  }
  return out;
}

// 偏移分页：只适合不会插入新数据的静态列表。
// 评论流里翻页请用 pageComments：新评论插进来后，偏移量会整体错位，导致重复或漏条。
export function paginateRoots(roots, page, perPage) {
  if (perPage <= 0) return { items: [], pages: 0 };
  const pages = Math.ceil(roots.length / perPage) || 1;
  const p = Math.max(1, Math.min(pages, page));
  return { items: roots.slice((p - 1) * perPage, p * perPage), pages, page: p };
}

// 排序键：[时间, id]。主导排序是时间倒序，时间相同用 id 兜底。
// 第二排序键的作用是让键唯一：光标只带时间时，同一毫秒的多条评论会跨页重复。
function sortKey(c) {
  return [c.at ?? 0, c.id ?? 0];
}

// 比较排序键的第 i 位：数字直接相减，字符串按字典序，两者都支持
function cmpAt(a, b, i) {
  const x = a[i], y = b[i];
  if (typeof x === 'number' && typeof y === 'number') return x - y;
  return x < y ? -1 : x > y ? 1 : 0;
}

// 倒序比较：a 排在 b 前面返回 -1
function cmpKey(a, b) {
  const d = cmpAt(a, b, 0);
  return d !== 0 ? -d : -cmpAt(a, b, 1);
}

// 正序比较：回复挂载用，先来先显示
function cmpAsc(a, b) {
  const d = cmpAt(a, b, 0);
  return d !== 0 ? d : cmpAt(a, b, 1);
}

// 游标是上一页末条的排序键，编码后对客户端不透明
export function encodeCursor(c) {
  return Buffer.from(JSON.stringify(sortKey(c))).toString('base64url');
}

// 带了游标但解不开要报错，不能悄悄当成刷新，否则客户端看到的是重复页
export function decodeCursor(cursor) {
  if (cursor == null) return null;
  let raw;
  try {
    raw = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
  } catch {
    throw new RangeError('invalid cursor');
  }
  const scalar = (v) => (typeof v === 'number' && Number.isFinite(v)) || (typeof v === 'string' && v.length > 0);
  if (!Array.isArray(raw) || raw.length !== 2 || !raw.every(scalar)) throw new RangeError('invalid cursor');
  return raw;
}

// 主评论分页：传游标是翻页，不传是刷新。
// 翻页从「上一页末条的排序键之后」取；刷新从头取，才能看到刚进来的新评论。
export function pageComments(list, { cursor = null, perPage = 20, withReplies = false } = {}) {
  const limit = Math.floor(perPage);
  const mode = cursor == null ? 'refresh' : 'page';
  if (limit <= 0) return { mode, items: [], nextCursor: null, hasMore: false };

  const key = decodeCursor(cursor);
  const ids = new Set(list.map((c) => c.id));
  // 父条不在本批数据里（或被删了）就按根处理，与 buildTree 的口径一致
  const isRoot = (c) => !c.parentId || !ids.has(c.parentId);
  const roots = list.filter(isRoot).sort((a, b) => cmpKey(sortKey(a), sortKey(b)));
  const rest = key ? roots.filter((c) => cmpKey(sortKey(c), key) > 0) : roots;
  const slice = rest.slice(0, limit);
  const hasMore = rest.length > slice.length;

  const items = slice.map((root) => {
    const replies = list.filter((c) => c.parentId && ids.has(c.parentId) && c.parentId === root.id)
      .sort((a, b) => cmpAsc(sortKey(a), sortKey(b)));
    const item = { ...root, replyCount: replies.length };
    // 回复是否需要与主评论同时展示：默认只给计数，展开时再按 rootId 拉取
    if (withReplies) item.replies = replies;
    return item;
  });

  return {
    mode,
    items,
    nextCursor: hasMore ? encodeCursor(slice[slice.length - 1]) : null,
    hasMore,
  };
}

// 按需取回复：一次给多个主评论取，返回 rootId -> 正序回复数组
export function loadReplies(list, rootIds) {
  const wanted = new Set(rootIds);
  const out = new Map(rootIds.map((id) => [id, []]));
  for (const c of list) {
    if (c.parentId != null && wanted.has(c.parentId)) out.get(c.parentId).push(c);
  }
  for (const arr of out.values()) arr.sort((a, b) => cmpAsc(sortKey(a), sortKey(b)));
  return out;
}

// 两种游标做对照：按时间、按自增主键。按唯一性和语义清晰度各打一次分，两项加总排序。
export const CURSOR_STRATEGIES = Object.freeze([
  { name: 'time', uniqueness: 0.5, clarity: 1, note: '语义直观；时间重复时必须再带第二排序键' },
  { name: 'id', uniqueness: 1, clarity: 0.5, note: '键唯一；但与业务上的时间排序可能不一致' },
  { name: 'time+id', uniqueness: 1, clarity: 0.9, note: '时间为主、id 兜底；唯一且语义清楚' },
]);

export function rankCursorStrategies() {
  return [...CURSOR_STRATEGIES]
    .sort((a, b) => (b.uniqueness + b.clarity) - (a.uniqueness + a.clarity) || a.name.localeCompare(b.name))
    .map((s) => ({ ...s, total: s.uniqueness + s.clarity }));
}

// 敏感词：命中要打码，长度保持不变，避免用户从长度反推
export function mask(text, words) {
  let s = String(text ?? '');
  for (const w of words) {
    if (!w) continue;
    s = s.split(w).join('*'.repeat(w.length));
  }
  return s;
}
