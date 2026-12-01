
// SSR：渲染成 HTML、注水数据序列化、XSS 转义
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ESC[c]);
}

export function renderToString(tree) {
  if (typeof tree === 'string' || typeof tree === 'number') return escapeHtml(tree);
  const { tag, props = {}, children = [] } = tree;
  const attrs = Object.entries(props)
    .filter(([k]) => k !== 'dangerouslySetInnerHTML')
    .map(([k, v]) => ` ${escapeHtml(k)}="${escapeHtml(v)}"`).join('');
  const inner = props.dangerouslySetInnerHTML != null
    ? String(props.dangerouslySetInnerHTML)
    : children.map(renderToString).join('');
  return `<${tag}${attrs}>${inner}</${tag}>`;
}

// 注水脚本必须转义 < 和 U+2028/2029，否则会破 HTML 或 JS
export function serializeState(state) {
  return JSON.stringify(state)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function hydrateScript(id, state) {
  return `<script id="${escapeHtml(id)}" type="application/json">${serializeState(state)}</script>`;
}

export function parseHydrate(html, id) {
  const re = new RegExp(`<script id="${id}"[^>]*>([\\s\\S]*?)</script>`);
  const m = re.exec(html);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

// 可执行注水：window.__S__ = {...}。JSON 数据岛用 hydrateScript，
// 这条给必须内联执行的场景，转义更严格（注释开头也要挡）
export function inlineStateScript(varName, state) {
  return `<script>${varName}=${serializeForInlineScript(state)};</script>`;
}

export function serializeForInlineScript(state) {
  return JSON.stringify(state)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    // U+2028/U+2029 在 ES2019 前是 JS 字符串字面量里的非法字符，必须转义
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

// 水合一致性：结构比对，返回第一个不一致的位置，一致返回 null
export function diffTrees(serverTree, clientTree, path = '$') {
  if (typeof serverTree !== 'object' || serverTree === null ||
      typeof clientTree !== 'object' || clientTree === null) {
    return serverTree === clientTree ? null : { path, server: serverTree, client: clientTree };
  }
  if (serverTree.tag !== clientTree.tag) {
    return { path, server: serverTree.tag, client: clientTree.tag };
  }
  const sp = serverTree.props ?? {};
  const cp = clientTree.props ?? {};
  const keys = new Set([...Object.keys(sp), ...Object.keys(cp)]);
  for (const k of keys) {
    if (sp[k] !== cp[k]) return { path: `${path}.props.${k}`, server: sp[k], client: cp[k] };
  }
  const sc = serverTree.children ?? [];
  const cc = clientTree.children ?? [];
  if (sc.length !== cc.length) {
    return { path: `${path}.children.length`, server: sc.length, client: cc.length };
  }
  for (let i = 0; i < sc.length; i++) {
    const d = diffTrees(sc[i], cc[i], `${path}.children[${i}]`);
    if (d) return d;
  }
  return null;
}

export function assertHydrationMatch(serverTree, clientTree) {
  const mismatch = diffTrees(serverTree, clientTree);
  if (mismatch) {
    throw new Error(`水合不一致 @ ${mismatch.path}: 服务端=${JSON.stringify(mismatch.server)} 客户端=${JSON.stringify(mismatch.client)}`);
  }
}

// 同一输入渲染两次必须逐字节相同；有差异说明渲染路径里混入了不确定值（时间/随机数等）
export function checkDeterministic(render, tree) {
  const first = render(tree);
  const second = render(tree);
  if (first !== second) return { deterministic: false, first, second };
  return { deterministic: true, html: first };
}

// 用户区块缓存策略：按用户分键的命中率上界是 1/N，低于可接受下界就改走客户端渲染
// 默认下界 0.8：命中率跌到 80% 以下，分键缓存已不划算
export function userBlockStrategy(userCount, { minHitRate = 0.8 } = {}) {
  if (!Number.isInteger(userCount) || userCount <= 0) {
    throw new Error('userCount 必须是正整数');
  }
  const hitRate = 1 / userCount;
  return hitRate >= minHitRate
    ? { strategy: 'vary-user', cacheKey: (url, userId) => `u=${userId}|${url}`, hitRate }
    : { strategy: 'client-only', hitRate, reason: `1/${userCount}=${hitRate.toFixed(3)} < 下界 ${minHitRate}` };
}
