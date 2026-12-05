
// GraphQL 风格查询：字段选择、别名、变量、错误聚合
export function parseQuery(text) {
  const sel = [];
  const re = /([A-Za-z_][\w]*)\s*(?::\s*([A-Za-z_][\w]*))?/g;
  let m;
  while ((m = re.exec(text))) {
    // 有第二组时：第一组是别名、第二组是字段名；否则第一组就是字段名
    const alias = m[2] ? m[1] : null;
    const name = m[2] ?? m[1];
    if (name === 'query' || name === 'mutation') continue;
    sel.push({ name, alias });
  }
  return sel;
}

// 从后端对象里按选择投影，缺字段记错误
export function project(selection, data, path = '') {
  const out = {};
  const errors = [];
  for (const s of selection) {
    const key = s.name;
    if (data == null || !(key in data)) {
      errors.push({ path: path ? `${path}.${key}` : key, reason: 'missing' });
      continue;
    }
    out[s.alias ?? key] = data[key];
  }
  return { data: out, errors };
}

// 错误聚合：多个 resolver 的错误合并，路径拼成点号
export function aggregateErrors(errs) {
  const byPath = new Map();
  for (const e of errs) {
    const p = e.path ?? 'unknown';
    const cur = byPath.get(p) ?? { path: p, messages: [] };
    cur.messages.push(e.message ?? 'error');
    byPath.set(p, cur);
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}

// 复杂度估算：字段数乘嵌套深度
export function complexity(selection, depth = 1) {
  return selection.length * depth;
}
