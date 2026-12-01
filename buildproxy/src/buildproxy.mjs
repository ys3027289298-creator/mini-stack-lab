
// 跨端构建代理：环境变量解析、代理路由、产物指纹
export function resolveEnv(raw, { defaults = {} } = {}) {
  const out = { ...defaults };
  for (const [k, v] of Object.entries(raw ?? {})) {
    if (v === undefined || v === null || v === '') continue;
    if (v === 'true') out[k] = true;
    else if (v === 'false') out[k] = false;
    else if (/^-?\d+(\.\d+)?$/.test(String(v))) out[k] = Number(v);
    else out[k] = v;
  }
  return out;
}

// 代理规则：最长前缀匹配
export function createProxy(rules = []) {
  const sorted = [...rules].sort((a, b) => b.prefix.length - a.prefix.length);
  return {
    match(path) {
      for (const r of sorted) {
        if (path === r.prefix || path.startsWith(r.prefix.endsWith('/') ? r.prefix : r.prefix + '/')) {
          return { target: (r.target ?? '') + path.slice(r.prefix.length), rule: r };
        }
      }
      return null;
    },
    list() { return sorted.map((r) => r.prefix); },
  };
}

// 多环境配置：一套文件放多套环境，启动时选一套。
// 优先级：启动参数 > 环境变量 > 配置默认；同一份输入必然选中同一套环境（确定性）。
export function selectEnvironment(config, { arg, envVar } = {}) {
  const envs = config?.environments ?? {};
  const names = Object.keys(envs).sort();
  if (names.length === 0) throw new Error('配置里没有 environments');
  const name = arg ?? envVar ?? config.defaultEnv ?? names[0];
  const env = envs[name];
  if (!env) throw new Error(`未知环境 "${name}"，可选：${names.join(', ')}`);
  return { name, ...env };
}

// 改写目标值由「测试环境信任的域名列表」定出：
// 优先取与转发目标同域的信任源，取不到就用列表第一项（列表顺序即白名单优先级）。
export function pickTrustedOrigin(env) {
  const list = env?.trustedOrigins ?? [];
  if (list.length === 0) return null;
  let targetHost = null;
  try { targetHost = new URL(env.target).host; } catch { /* 无 target 时退化为列表首项 */ }
  if (targetHost) {
    const hit = list.find((o) => {
      try { return new URL(o).host === targetHost; } catch { return false; }
    });
    if (hit) return hit;
  }
  return list[0];
}

// 风控必改的头：Origin / Referer，缺了会被测试环境当成攻击直接拒绝
export const ESSENTIAL_HEADERS = ['origin', 'referer'];

// 单次转发改写耗时 ≈ (头部条数 + cookie 条数) × 单条改写耗时。
// 条数越多单次转发越慢，超过预算就该只改必要的几条。
export function estimateRewriteCost(headerCount, cookieCount, perRewriteMs) {
  return (headerCount + cookieCount) * perRewriteMs;
}

// 请求头改写：Origin/Referer 改成信任源，外加 env.rewriteHeaders 里风控要求的自定义头。
// preserveReferer 留给依赖 Referer 做防盗链的接口——改写后防盗链能过、
// 但拿到的可能是别的资源，排查时容易误以为是缓存问题，这类接口要跳过改写。
// budgetMs 超支时裁到只剩必要头：改写全则兼容好但慢，改写少则快但可能漏掉风控需要的头。
export function rewriteRequestHeaders(headers, env, {
  budgetMs,
  perRewriteMs = 0.05,
  preserveReferer = false,
} = {}) {
  const origin = pickTrustedOrigin(env);
  const plan = [];
  if (origin && headers.origin != null) plan.push('origin');
  if (origin && headers.referer != null && !preserveReferer) plan.push('referer');
  for (const h of Object.keys(env?.rewriteHeaders ?? {})) plan.push(h);

  let chosen = plan;
  if (budgetMs != null && estimateRewriteCost(plan.length, 0, perRewriteMs) > budgetMs) {
    chosen = plan.filter((h) => ESSENTIAL_HEADERS.includes(h));
    const affordable = Math.floor(budgetMs / perRewriteMs);
    if (chosen.length > affordable) chosen = chosen.slice(0, affordable);
  }

  const out = { ...headers };
  for (const h of chosen) {
    if (h === 'origin') out.origin = origin;
    else if (h === 'referer') out.referer = origin + '/';
    else out[h] = env.rewriteHeaders[h];
  }
  return { headers: out, rewritten: chosen, trimmed: plan.filter((h) => !chosen.includes(h)) };
}

// Set-Cookie 重写：domain 改回本地、path 统一为 /。
// 不改 domain，浏览器不会把 cookie 发回 localhost——表现为登录成功后下一次请求又是未登录。
export function rewriteSetCookie(line, { domain = 'localhost', path = '/' } = {}) {
  const [pair, ...attrs] = String(line).split(';').map((p) => p.trim());
  let hasDomain = false, hasPath = false;
  const out = [pair];
  for (const attr of attrs) {
    const key = attr.slice(0, attr.indexOf('=') < 0 ? undefined : attr.indexOf('=')).trim().toLowerCase();
    if (key === 'domain') { out.push(`Domain=${domain}`); hasDomain = true; }
    else if (key === 'path') { out.push(`Path=${path}`); hasPath = true; }
    else out.push(attr);
  }
  if (!hasDomain) out.push(`Domain=${domain}`);
  if (!hasPath) out.push(`Path=${path}`);
  return out.join('; ');
}

export function rewriteSetCookieAll(lines, opts) {
  return (lines ?? []).map((l) => rewriteSetCookie(l, opts));
}

// 三种切换方式对照：各算一次切换耗时与误配风险，按两项加权排序。
// 启动参数显式但重启才生效；配置文件可热加载；环境变量免重启但要防泄漏。
export function compareSwitchMethods({ restartMs = 3000, hotMs = 200, riskPenalty = { low: 0, medium: 500, high: 2000 } } = {}) {
  const methods = [
    { method: 'cli-arg', switchMs: restartMs, restart: true, misconfigRisk: 'low', leakRisk: 'low' },
    { method: 'config-file', switchMs: hotMs, restart: false, misconfigRisk: 'medium', leakRisk: 'low' },
    { method: 'env-var', switchMs: hotMs, restart: false, misconfigRisk: 'high', leakRisk: 'high' },
  ];
  return methods
    .map((m) => ({ ...m, score: m.switchMs + riskPenalty[m.misconfigRisk] + riskPenalty[m.leakRisk] }))
    .sort((a, b) => a.score - b.score);
}

// 产物指纹：内容变了才换名，用于长效缓存
export function contentHash(str) {
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < str.length; i++) {
    h1 ^= str.charCodeAt(i); h1 = Math.imul(h1, 16777619) >>> 0;
    h2 = (h2 + str.charCodeAt(i) * (i + 1)) >>> 0;
  }
  return (h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0')).slice(0, 12);
}

export function assetName(file, content) {
  const dot = file.lastIndexOf('.');
  const base = dot < 0 ? file : file.slice(0, dot);
  const ext = dot < 0 ? '' : file.slice(dot);
  return `${base}.${contentHash(content)}${ext}`;
}
