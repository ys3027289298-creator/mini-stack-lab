
// 富文本渲染一致性：审核台与商品详情页必须共用同一套渲染规则，
// 对同一份富文本各自算出同一份渲染树；树指纹不同就报警。
// 隐藏样式（display:none / visibility:hidden / opacity:0 / 文字与背景同色）
// 会被显式标注在树上，既参与比对，也能被合规扫描直接捞出来。
import { createHash } from 'node:crypto';

const VOID_TAGS = new Set(['br', 'img', 'hr', 'input', 'meta', 'link', 'col', 'embed', 'source', 'wbr']);

const NAMED_COLORS = {
  white: 'ffffff', black: '000000', red: 'ff0000', green: '008000',
  blue: '0000ff', yellow: 'ffff00', gray: '808080', grey: '808080',
};

export function normalizeColor(input) {
  if (input == null) return null;
  const s = String(input).trim().toLowerCase();
  if (NAMED_COLORS[s]) return NAMED_COLORS[s];
  let m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(s);
  if (m) {
    let hex = m[1];
    if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
    return hex;
  }
  m = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*/.exec(s);
  if (m) {
    return [m[1], m[2], m[3]].map((n) => Number(n).toString(16).padStart(2, '0')).join('');
  }
  return null;
}

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—', ndash: '–',
};

export function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (_, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try {
        return String.fromCodePoint(code);
      } catch {
        return `&${e};`;
      }
    }
    return ENTITIES[e.toLowerCase()] ?? `&${e};`;
  });
}

// 解析 inline style 声明，键值统一小写，保证写法不同语义相同
export function parseStyle(styleText) {
  const out = {};
  for (const decl of String(styleText ?? '').split(';')) {
    const i = decl.indexOf(':');
    if (i <= 0) continue;
    const k = decl.slice(0, i).trim().toLowerCase();
    const v = decl.slice(i + 1).trim().toLowerCase();
    if (k && v) out[k] = v;
  }
  return out;
}

// 解析极简样式表：只支持 选择器{声明}，选择器可为 .cls / tag / #id 及其复合
export function parseStylesheet(css) {
  const rules = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(String(css ?? '')))) {
    const decls = parseStyle(m[2]);
    for (const selector of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
      rules.push({ selector, decls });
    }
  }
  return rules;
}

export function parseAttrs(attrText) {
  const attrs = {};
  const re = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(attrText ?? ''))) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}

function selectorMatches(sel, el) {
  const tokens = sel.match(/[.#]?[A-Za-z][\w-]*|\*/g) ?? [];
  if (!tokens.length) return false;
  return tokens.every((tok) => {
    if (tok === '*') return true;
    if (tok.startsWith('.')) return el.classes.includes(tok.slice(1));
    if (tok.startsWith('#')) return el.attrs.id === tok.slice(1);
    return el.tag === tok.toLowerCase();
  });
}

function extractBlocks(html, tag) {
  const blocks = [];
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'gi');
  const rest = html.replace(re, (_, body) => {
    blocks.push(body);
    return '';
  });
  return { blocks, rest };
}

// 共享渲染规则：审核台与详情页都调用这一个函数，杜绝两套渲染口径
export function buildRenderTree(html, options = {}) {
  const background = normalizeColor(options.background ?? '#ffffff') ?? 'ffffff';
  const inlineStylesheet = parseStylesheet(options.stylesheet ?? '');
  const styleBlocks = extractBlocks(String(html ?? ''), 'style');
  const rules = [...inlineStylesheet];
  for (const body of styleBlocks.blocks) rules.push(...parseStylesheet(body));
  const scriptBlocks = extractBlocks(styleBlocks.rest, 'script');

  const root = { type: 'root', children: [] };
  const stack = [root];
  const tokenRe = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\/?[a-zA-Z][^>]*>|[^<]+/g;
  let m;
  while ((m = tokenRe.exec(scriptBlocks.rest))) {
    const tok = m[0];
    if (tok.startsWith('<!--') || tok.startsWith('<![CDATA[')) continue;

    if (tok[0] !== '<') {
      const text = decodeEntities(tok);
      if (text.length === 0) continue;
      stack[stack.length - 1].children.push({ type: 'text', text });
      continue;
    }

    const tagMatch = /^<\/?\s*([a-zA-Z][\w-]*)/.exec(tok);
    const tag = tagMatch[1].toLowerCase();
    if (tok.startsWith('</')) {
      // 容错：闭合标签弹到最近的同名元素
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === tag) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const nameEnd = tagMatch[0].length;
    const attrText = tok.slice(nameEnd, tok.endsWith('/>') ? tok.length - 2 : tok.length - 1);
    const attrs = parseAttrs(attrText);
    const el = {
      type: 'element',
      tag,
      attrs,
      classes: attrs.class ? attrs.class.split(/\s+/).filter(Boolean) : [],
      style: parseStyle(attrs.style),
      children: [],
      hiddenBy: null,
    };

    // 汇总样式表命中规则与内联声明（内联优先级最高），判定自身是否隐藏
    const computed = {};
    for (const rule of rules) {
      if (selectorMatches(rule.selector, el)) Object.assign(computed, rule.decls);
    }
    Object.assign(computed, el.style);
    el.computedStyle = computed;

    let hiddenBy = null;
    if (attrs.hidden !== undefined) hiddenBy = 'hidden-attr';
    else if (computed.display === 'none') hiddenBy = 'display:none';
    else if (computed.visibility === 'hidden' || computed.visibility === 'collapse') {
      hiddenBy = `visibility:${computed.visibility}`;
    } else if (computed.opacity !== undefined && Number(computed.opacity) === 0) {
      hiddenBy = 'opacity:0';
    } else {
      const fg = normalizeColor(computed.color);
      const bg = normalizeColor(computed['background-color'] ?? computed.background) ?? background;
      if (fg && fg === bg) hiddenBy = 'color-matches-background';
    }
    el.hiddenBy = hiddenBy;

    stack[stack.length - 1].children.push(el);
    const selfClosing = tok.endsWith('/>') || VOID_TAGS.has(tag);
    if (!selfClosing) stack.push(el);
  }

  // 祖先隐藏会向下传导：display:none 的子树整体不可见
  const annotate = (node, ancestorHiddenBy) => {
    for (const child of node.children ?? []) {
      if (child.type === 'element') {
        child.effectiveHiddenBy = child.hiddenBy ?? ancestorHiddenBy;
        child.effectiveVisible = !child.effectiveHiddenBy;
        annotate(child, child.effectiveHiddenBy);
      } else {
        child.effectiveHiddenBy = ancestorHiddenBy;
        child.effectiveVisible = !ancestorHiddenBy;
      }
    }
  };
  annotate(root, null);
  return root;
}

// 规范化成与写法无关的结构，用于稳定指纹（属性顺序、样式大小写不影响）
export function canonicalTree(node) {
  if (node.type === 'text') {
    return { t: 'text', text: node.text, v: node.effectiveVisible ? 1 : 0, h: node.effectiveHiddenBy ?? null };
  }
  if (node.type === 'root') {
    return { t: 'root', children: (node.children ?? []).map(canonicalTree) };
  }
  const attrs = Object.entries(node.attrs ?? {})
    .filter(([k]) => k !== 'style')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => [k, String(v)]);
  const style = Object.entries(node.style ?? {})
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => [k, v]);
  return {
    t: 'el',
    tag: node.tag,
    attrs,
    style,
    v: node.effectiveVisible ? 1 : 0,
    h: node.effectiveHiddenBy ?? null,
    children: (node.children ?? []).map(canonicalTree),
  };
}

export function renderFingerprint(tree) {
  return createHash('sha256').update(JSON.stringify(canonicalTree(tree))).digest('hex');
}

// 两棵渲染树的结构化差异，路径定位到具体节点
export function diffTrees(a, b, path = '$', out = []) {
  if (!a || !b) {
    out.push({ path, kind: 'missing', review: Boolean(a), detail: Boolean(b) });
    return out;
  }
  if (a.type !== b.type) {
    out.push({ path, kind: 'type', review: a.type, detail: b.type });
    return out;
  }
  if (a.type === 'text') {
    if (a.text !== b.text) out.push({ path, kind: 'text', review: a.text, detail: b.text });
    if (Boolean(a.effectiveVisible) !== Boolean(b.effectiveVisible)) {
      out.push({ path, kind: 'visible', review: a.effectiveVisible, detail: b.effectiveVisible });
    }
    return out;
  }
  if (a.type === 'element') {
    if (a.tag !== b.tag) out.push({ path, kind: 'tag', review: a.tag, detail: b.tag });
    if (Boolean(a.effectiveVisible) !== Boolean(b.effectiveVisible)) {
      out.push({ path, kind: 'visible', review: a.effectiveVisible, detail: b.effectiveVisible });
    }
    if ((a.effectiveHiddenBy ?? null) !== (b.effectiveHiddenBy ?? null)) {
      out.push({ path, kind: 'hidden_by', review: a.effectiveHiddenBy, detail: b.effectiveHiddenBy });
    }
    // style 原始字符串写法不同不算差异：比较解析并小写规范化后的声明
    const sa = Object.entries(a.style ?? {}).sort(([x], [y]) => (x < y ? -1 : 1));
    const sb = Object.entries(b.style ?? {}).sort(([x], [y]) => (x < y ? -1 : 1));
    if (JSON.stringify(sa) !== JSON.stringify(sb)) {
      out.push({ path, kind: 'style', review: Object.fromEntries(sa), detail: Object.fromEntries(sb) });
    }
    const ak = Object.keys(a.attrs ?? {}).filter((k) => k !== 'style').sort();
    const bk = Object.keys(b.attrs ?? {}).filter((k) => k !== 'style').sort();
    if (ak.join(',') !== bk.join(',')) out.push({ path, kind: 'attrs_keys', review: ak, detail: bk });
    for (const k of ak) {
      if (b.attrs[k] !== a.attrs[k]) {
        out.push({ path: `${path}.@${k}`, kind: 'attr', review: a.attrs[k], detail: b.attrs[k] });
      }
    }
  }
  const ac = a.children ?? [];
  const bc = b.children ?? [];
  if (ac.length !== bc.length) out.push({ path, kind: 'child_count', review: ac.length, detail: bc.length });
  const n = Math.min(ac.length, bc.length);
  for (let i = 0; i < n; i++) diffTrees(ac[i], bc[i], `${path}.children[${i}]`, out);
  return out;
}

// 内容复杂度：比对开销按它定
export function complexity(tree) {
  const cx = { nodes: 0, elements: 0, textChars: 0, styleDecls: 0, hiddenNodes: 0, maxDepth: 0 };
  const walk = (n, depth) => {
    cx.nodes += 1;
    cx.maxDepth = Math.max(cx.maxDepth, depth);
    if (n.type === 'element') {
      cx.elements += 1;
      cx.styleDecls += Object.keys(n.style ?? {}).length;
      if (!n.effectiveVisible) cx.hiddenNodes += 1;
    } else if (n.type === 'text') {
      cx.textChars += n.text.length;
    }
    for (const c of n.children ?? []) walk(c, depth + 1);
  };
  walk(tree, 0);
  return cx;
}

// 比对工作量模型：节点遍历 + 文本比对 + 样式规则，复杂度越高开销越大
export function compareCost(cx) {
  const units = cx.elements * 4 + cx.textChars + cx.styleDecls * 6 + cx.maxDepth;
  const tier = units < 120 ? 'light' : units < 600 ? 'normal' : 'heavy';
  return { units, tier, estimatedOps: units * 3 };
}

export function estimateCompareCost(html, options = {}) {
  const tree = buildRenderTree(html, options);
  const cx = complexity(tree);
  return { complexity: cx, cost: compareCost(cx), fingerprint: renderFingerprint(tree) };
}

// 自动比对入口：审核台与详情页对同一份内容各出一棵树，不同即报警。
// 入参可以是 HTML 字符串（走共享规则构建）或已经由共享规则算出的树。
export function parityCheck({ review, detail, options } = {}) {
  const rt = typeof review === 'string' ? buildRenderTree(review, options) : review;
  const dt = typeof detail === 'string' ? buildRenderTree(detail, options) : detail;
  const diffs = diffTrees(rt, dt);
  const fingerprintReview = renderFingerprint(rt);
  const fingerprintDetail = renderFingerprint(dt);
  const cx = complexity(rt);
  return {
    equal: diffs.length === 0 && fingerprintReview === fingerprintDetail,
    alarm: diffs.length > 0 || fingerprintReview !== fingerprintDetail,
    diffs,
    fingerprintReview,
    fingerprintDetail,
    complexity: cx,
    cost: compareCost(cx),
  };
}

// 批量巡检：一次跑一批双端比对，汇总报警与总开销
export function batchParity(pairs, options = {}) {
  const results = pairs.map((p) => ({ id: p.id, ...parityCheck({ review: p.review, detail: p.detail, options }) }));
  const alarms = results.filter((r) => r.alarm);
  return {
    total: results.length,
    alarmCount: alarms.length,
    alarms: alarms.map((r) => ({ id: r.id, diffs: r.diffs })),
    costUnits: results.reduce((s, r) => s + r.cost.units, 0),
    results,
  };
}

// 捞出所有隐藏子树里的文本——隐藏本身就是规避审核的高危信号
export function collectHiddenText(tree) {
  const hits = [];
  const walk = (n, path) => {
    if (n.type === 'text') {
      if (!n.effectiveVisible && n.text.trim()) {
        hits.push({ path, text: n.text, reason: n.effectiveHiddenBy });
      }
      return;
    }
    (n.children ?? []).forEach((c, i) => walk(c, `${path}.children[${i}]`));
  };
  walk(tree, '$');
  return hits;
}

// 违禁词扫描：隐藏样式里的词也要扫到，并标注 hidden 与隐藏原因
export function scanProhibited(tree, words) {
  const list = Array.isArray(words) ? words : [words];
  const hits = [];
  const walk = (n, path) => {
    if (n.type === 'text') {
      for (const word of list) {
        if (word && n.text.includes(word)) {
          hits.push({
            word,
            text: n.text,
            path,
            hidden: !n.effectiveVisible,
            reason: n.effectiveHiddenBy ?? null,
          });
        }
      }
      return;
    }
    (n.children ?? []).forEach((c, i) => walk(c, `${path}.children[${i}]`));
  };
  walk(tree, '$');
  return hits;
}

// 旧审核台的做法：只抽纯文本，不应用任何样式规则（因此没有可见性概念）
export function plainText(html) {
  const stripped = extractBlocks(String(html ?? ''), 'style').rest;
  const noScript = extractBlocks(stripped, 'script').rest;
  return decodeEntities(noScript.replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

// 把旧纯文本投影包成一棵单文本树，用于和共享渲染树做差异告警
export function plainTextTree(html) {
  return { type: 'root', children: [{ type: 'text', text: plainText(html), effectiveVisible: true, effectiveHiddenBy: null }] };
}
