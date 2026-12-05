
// 文件管理：命名冲突、路径安全、大小限制、版本
export function resolveName(existing, name) {
  if (!existing.includes(name)) return name;
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let i = 1;
  let cand;
  do { cand = `${base} (${i})${ext}`; i++; } while (existing.includes(cand));
  return cand;
}

// 路径安全：不允许跳出根目录，也不允许绝对路径
export function safeJoin(root, relative) {
  if (/^([a-zA-Z]:|\\|\/)/.test(relative)) return { ok: false, reason: 'absolute' };
  const parts = [];
  for (const seg of String(relative).split(/[\\/]+/)) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!parts.length) return { ok: false, reason: 'escape' };
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return { ok: true, path: [root, ...parts].join('/') };
}

// 大小：单位要统一到字节，展示时再折算
export function parseSize(text) {
  const m = /^\s*([\d.]+)\s*(B|KB|MB|GB)?\s*$/i.exec(String(text ?? ''));
  if (!m) return null;
  const unit = (m[2] ?? 'B').toUpperCase();
  const mul = { B: 1, KB: 1024, MB: 1048576, GB: 1073741824 }[unit];
  return Math.round(parseFloat(m[1]) * mul);
}

export function limit(size, { max = 10485760 } = {}) {
  return { ok: size <= max, max, over: Math.max(0, size - max) };
}

// 版本：同名文件的多个版本按时间排序，最新的给个标记
export function versions(list) {
  const sorted = [...list].sort((a, b) => b.at - a.at);
  return sorted.map((v, i) => ({ ...v, latest: i === 0 }));
}
