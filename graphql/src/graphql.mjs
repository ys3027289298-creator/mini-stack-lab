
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

// 复杂度估算。不能只看字段数乘深度：扁平大列表一万条 × 三字段远贵于嵌套十层 × 每层三字段。
// 按每层「预估返回行数 × 字段数」累加——扁平的宽结果自然大，嵌套深的分支按各自行数叠加。
//
// LIMITS 里的几个数互相校准（标定方法写在这里，阈值本身上线前用线上 P99 重标）：
//   maxDepth=10        深度上限。十层是正常查询的实际上限，十一层起基本是构造出来的。
//   defaultPageSize=100 没给分页参数时每层行数的默认值。它同时是基准查询的成本：
//                      100 行 × 30 字段 = 3000 单位，接近本接口 P99。
//   maxPageSize=10000  分页参数硬上限，只防数值爆炸；大页真正被拦是 maxCost 的功劳
//                      （若把上限设成 1000，一万条的大列表会被截成 3000 而漏过，正好放过真贵的查询）。
//   maxCost=3600       复杂度阈值 = P99 基准 3000 上浮 20%（3000×1.2），误差控制在两成内。
//                      于是：正常 100 行 × 30 字段 = 3000 放行（距阈值 17%）；
//                      扁平 10000 条 × 3 字段 = 30000 被拒（超阈值 8 倍）；
//                      十层 × 每层 3 字段（默认行数）= 3000 放行，深度恰好到上限。
export const LIMITS = {
  maxDepth: 10,
  defaultPageSize: 100,
  maxPageSize: 10000,
  maxCost: 3600,
};

// 每层返回行数：分页参数定，缺省/非法按默认，超上限截到上限
export function estimateRows({ pageSize, limit, size } = {}, limits = LIMITS) {
  const raw = pageSize ?? limit ?? size;
  const n = Number(raw);
  if (raw == null || !Number.isFinite(n) || n <= 0) return limits.defaultPageSize;
  return Math.min(Math.floor(n), limits.maxPageSize);
}

// 结构复杂度：逐层累加「该层预估行数 × 该层字段数」。
// selection 是字段数组，元素形如 { name, alias, fields?, pageSize?, limit? }，嵌套用 fields 表示。
// 每层行数独立由该层分页参数/默认值定出（estimateRows），不做父层相乘：
// 这是按结构算的下界，真实代价还取决于执行计划（同一查询在不同数据量下能差几个数量级）。
// 顶层行数用 rows 参数（列表分页），不给则按默认。
// 返回 { cost, depth, nodes }；depth 为最深分支层数，用于深度上限判定。
export function complexity(selection, { rows, limits = LIMITS } = {}) {
  return walk(Array.isArray(selection) ? selection : [], estimateRows({ pageSize: rows }, limits), limits);
}

function walk(fields, ownRows, limits) {
  const cost = fields.length * ownRows; // 本层：字段数 × 本层行数
  let depth = 1;
  let childCost = 0;
  for (const f of fields) {
    if (!Array.isArray(f?.fields) || !f.fields.length) continue;
    const sub = walk(f.fields, estimateRows(f, limits), limits); // 子层行数由子层自己的分页参数定
    childCost += sub.cost;
    depth = Math.max(depth, 1 + sub.depth);
  }
  return { cost: cost + childCost, depth, nodes: fields.length };
}

// 准入判定：深度上限与复杂度阈值都过才放行，超了带原因和估算值拒绝。
export function checkComplexity(selection, { maxDepth, maxCost, rows, limits = LIMITS } = {}) {
  const lim = {
    ...limits,
    maxDepth: maxDepth ?? limits.maxDepth,
    maxCost: maxCost ?? limits.maxCost,
  };
  const est = complexity(selection, { rows, limits: lim });
  if (est.depth > lim.maxDepth) {
    return { ok: false, reason: 'too_deep', ...est };
  }
  if (est.cost > lim.maxCost) {
    return { ok: false, reason: 'too_complex', ...est };
  }
  return { ok: true, ...est };
}
