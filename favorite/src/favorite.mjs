
// 收藏：去重、分组、排序、上限
export function add(list, item, { limit = 1000 } = {}) {
  if (list.some((x) => x.id === item.id)) return { ok: false, reason: 'exists', list };
  if (list.length >= limit) return { ok: false, reason: 'full', limit };
  return { ok: true, list: [{ ...item, at: item.at ?? 0 }, ...list] };
}

export function remove(list, id) {
  const next = list.filter((x) => x.id !== id);
  return { ok: next.length !== list.length, list: next };
}

// 分组：按类型分，未分类的归到默认组
export function group(list, { defaultGroup = 'other' } = {}) {
  const m = new Map();
  for (const x of list) {
    const k = x.group ?? defaultGroup;
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(x);
  }
  return [...m.entries()].map(([group, items]) => ({ group, items, count: items.length }));
}

// 排序：最近收藏的在前，同时间按 id 保证稳定
export function sorted(list) {
  return [...list].sort((a, b) => (b.at - a.at) || String(a.id).localeCompare(String(b.id)));
}

// 是否已收藏：判断要给按钮显示什么状态
export function has(list, id) {
  return list.some((x) => x.id === id);
}
