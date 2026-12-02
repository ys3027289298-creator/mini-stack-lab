
// GraphQL 风格查询：嵌套选择、别名、变量、错误聚合
// 防护三件套：复杂度阈值、深度上限、批量加载粒度（见 DEFAULT_LIMITS）

// 嵌套列表的代价是乘法：外层 10 条 × 内层 10 条 × 最内 50 条，
// 最内层解析要跑 5000 次、每次一次数据库查询。
// 单条列表字段缺省按 1 条估，first/last 参数给出声明条数。
const DEFAULT_FANOUT = 1;

// 把查询文本切成 token：标识符、冒号、括号、花括号、数字
function tokenize(text) {
  const re = /[A-Za-z_][\w]*|[{}():]|\d+/g;
  return text.match(re) ?? [];
}

// 解析一层选择集，遇到 { 递归下钻
function parseSelections(tokens, i) {
  const sel = [];
  while (i < tokens.length && tokens[i] !== '}') {
    const tok = tokens[i++];
    if (tok === 'query' || tok === 'mutation') {
      // query 后面可能跟 { 也可能直接跟字段，都跳过关键字本身
      if (tokens[i] === '{') i = parseSelections(tokens, i + 1).next;
      continue;
    }
    let alias = null;
    let name = tok;
    if (tokens[i] === ':') {
      i++;
      alias = tok;
      name = tokens[i++];
    }
    let first = null;
    if (tokens[i] === '(') {
      i++;
      while (i < tokens.length && tokens[i] !== ')') {
        const arg = tokens[i++];
        if ((arg === 'first' || arg === 'last') && tokens[i] === ':') {
          first = Number(tokens[++i]);
        }
      }
      i++; // 吃掉 )
    }
    let children = [];
    if (tokens[i] === '{') {
      const r = parseSelections(tokens, i + 1);
      children = r.sel;
      i = r.next;
    }
    sel.push({ name, alias, first, children });
  }
  return { sel, next: i + 1 };
}

// 解析查询；无括号的扁平字段（id name）与旧行为兼容
export function parseQuery(text) {
  return parseSelections(tokenize(text), 0).sel;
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

function fanout(node) {
  return node.first ?? DEFAULT_FANOUT;
}

// 深度：根选择集算第 1 层，每层嵌套 +1
export function queryDepth(selection) {
  if (!selection.length) return 0;
  return 1 + Math.max(0, ...selection.map((n) => queryDepth(n.children)));
}

// 复杂度按「每层返回条数 × 该层字段数」累加：
// 某层的返回条数 = 从根到该层各层 fanout 的乘积，正是嵌套列表的乘法项。
// 返回总解析次数估算（≈ 数据库查询次数，未做批量加载时）。
export function complexity(selection, parentCount = 1) {
  if (!selection.length) return 0;
  // 兼容旧签名 complexity(selection, depth)：depth 为旧入参，忽略其旧语义
  const count = typeof parentCount === 'number' && parentCount >= 1 ? parentCount : 1;
  let total = count * selection.length;
  for (const node of selection) {
    if (node.children.length) {
      total += complexity(node.children, count * fanout(node));
    }
  }
  return total;
}

// 一次给出深度与复杂度，重放同一条查询两次结果必须相同（纯函数、无随机项）
export function queryStats(selection) {
  return { depth: queryDepth(selection), complexity: complexity(selection) };
}

// 三个数：阈值由「单查询可接受的最大解析次数」定，深度由「业务真实最大层级」定，
// 批量粒度由单次 IN 查询能承受的 id 数定。误差不超过两成（±20%）。
export const DEFAULT_LIMITS = Object.freeze({
  maxComplexity: 10000, // 单查询最大解析次数
  maxDepth: 5,          // 业务真实需要的最大层级
  batchSize: 100,       // 批量加载每批 id 数
});

// 按预算反推阈值：允许 ±20% 的取值带，供配置评审时核对
export function limitBand(recommended, tolerance = 0.2) {
  return { min: recommended * (1 - tolerance), max: recommended * (1 + tolerance) };
}

export function validateLimits(limits = DEFAULT_LIMITS) {
  const checks = [
    ['maxComplexity', limits.maxComplexity],
    ['maxDepth', limits.maxDepth],
    ['batchSize', limits.batchSize],
  ];
  return checks.map(([key, value]) => {
    const band = limitBand(DEFAULT_LIMITS[key]);
    return { key, value, withinTolerance: value >= band.min && value <= band.max, band };
  });
}

// 第一道闸：超复杂度或超深度直接拒绝，提示拆成多次查询。
// 深度超限多半是滥用或客户端写错，单独给原因。
export function guardQuery(selection, limits = DEFAULT_LIMITS) {
  const stats = queryStats(selection);
  const reasons = [];
  if (stats.depth > limits.maxDepth) {
    reasons.push({ code: 'DEPTH_EXCEEDED', limit: limits.maxDepth, actual: stats.depth });
  }
  if (stats.complexity > limits.maxComplexity) {
    reasons.push({ code: 'COMPLEXITY_EXCEEDED', limit: limits.maxComplexity, actual: stats.complexity });
  }
  if (reasons.length) {
    return {
      allowed: false,
      ...stats,
      reasons,
      hint: '查询过于复杂，请按层拆成多次查询后分别请求',
    };
  }
  return { allowed: true, ...stats, reasons: [] };
}

// 批量加载后查询次数 = 层数 × 每层批数，与总条数无关。
// 同一层的多个 id 合并成一次 IN 查询，每批最多 batchSize 个 id。
export function batchCount(idCount, batchSize) {
  if (idCount <= 0 || batchSize <= 0) return 0;
  return Math.ceil(idCount / batchSize);
}

// 估算整棵树在批量加载下的数据库查询次数：
// 每个带嵌套的列表层按该层去重后的 id 数算批数，层数即这样的列表层数。
export function batchedQueryCount(selection, idCounts = {}, batchSize = DEFAULT_LIMITS.batchSize, path = 'root') {
  let batches = 0;
  for (const node of selection) {
    if (!node.children.length) continue;
    const nodePath = `${path}.${node.name}`;
    const ids = idCounts[nodePath] ?? idCounts[node.name] ?? 0;
    batches += batchCount(ids, batchSize);
    batches += batchedQueryCount(node.children, idCounts, batchSize, nodePath);
  }
  return batches;
}

// 批量加载器：同一 tick 内同 key 的多次 load 合并，按 batchSize 切片调用一次 fetcher。
// fetcher 收到一批 id，返回 id -> row 的映射；结果按请求顺序 resolve。
export function createBatchLoader(fetcher, { batchSize = DEFAULT_LIMITS.batchSize, scheduler = (fn) => Promise.resolve().then(fn) } = {}) {
  const pending = new Map(); // key -> [{ id, resolve, reject }]
  function flush(key) {
    const queue = pending.get(key);
    pending.delete(key);
    const ids = [...new Set(queue.map((q) => q.id))];
    const run = (batch) =>
      Promise.resolve(fetcher(key, batch))
        .then((rows) => {
          for (const q of queue.filter((x) => batch.includes(x.id))) {
            q.resolve(rows?.[q.id] ?? null);
          }
        })
        .catch((err) => {
          for (const q of queue.filter((x) => batch.includes(x.id))) q.reject(err);
        });
    for (let i = 0; i < ids.length; i += batchSize) run(ids.slice(i, i + batchSize));
  }
  return {
    load(key, id) {
      if (!pending.has(key)) {
        pending.set(key, []);
        scheduler(() => flush(key));
      }
      return new Promise((resolve, reject) => pending.get(key).push({ id, resolve, reject }));
    },
    pendingKeys: () => [...pending.keys()],
  };
}

// 网关按请求数限流时，一条重查询和一个轻查询权重相同，重查询可绕过。
// 限流要按复杂度加权：每个请求消耗「复杂度」个令牌，而非 1 个。
export function createWeightedRateLimiter({ capacity = DEFAULT_LIMITS.maxComplexity, refillPerMs = capacity / 1000, now = () => Date.now() } = {}) {
  let tokens = capacity;
  let last = now();
  return function take(weight) {
    const t = now();
    tokens = Math.min(capacity, tokens + (t - last) * refillPerMs);
    last = t;
    if (weight > tokens) return { allowed: false, tokens, weight };
    tokens -= weight;
    return { allowed: true, tokens, weight };
  };
}

// 动态熔断（执行时防护）：按实际解析次数累计，跑超预算立即跳闸，
// 不用等整条查询跑完。跳闸前已产生部分解析，这是它相对静态分析的代价。
export function createRuntimeGuard({ budget = DEFAULT_LIMITS.maxComplexity } = {}) {
  let used = 0;
  let tripped = false;
  return {
    // 每解析一个字段调一次，count 为本批解析数
    observe(count = 1) {
      if (tripped) return { state: 'tripped', used, budget };
      used += count;
      if (used > budget) {
        tripped = true;
        return { state: 'tripped', used, budget };
      }
      return { state: 'running', used, budget };
    },
    reset() {
      used = 0;
      tripped = false;
    },
    get state() {
      return tripped ? 'tripped' : 'running';
    },
    get used() {
      return used;
    },
  };
}

// 静态分析 vs 动态熔断的取舍：按误拒率、拦截延迟两项排序选一个。
// 静态：能提前拒绝（延迟≈0）但估算偏保守、误拒率高；
// 动态：估算准、误拒率低，但要先跑一部分才知道（拦截延迟>0）。
export function compareStrategies(candidates) {
  return [...candidates].sort((a, b) => {
    const fr = a.falseRejectRate - b.falseRejectRate;
    if (Math.abs(fr) > 1e-9) return fr;
    return a.interceptionMs - b.interceptionMs;
  });
}
