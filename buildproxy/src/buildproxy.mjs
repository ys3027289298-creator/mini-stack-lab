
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
