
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
