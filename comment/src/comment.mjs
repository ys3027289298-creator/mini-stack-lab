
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

// 分页：根级分页，子评论跟着根一起带走
export function paginateRoots(roots, page, perPage) {
  if (perPage <= 0) return { items: [], pages: 0 };
  const pages = Math.ceil(roots.length / perPage) || 1;
  const p = Math.max(1, Math.min(pages, page));
  return { items: roots.slice((p - 1) * perPage, p * perPage), pages, page: p };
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
