
// 跨端状态一致性：版本向量、冲突检测、字段级合并
export function createVersionVector(initial = {}) {
  const vv = { ...initial };
  return {
    get: () => ({ ...vv }),
    bump(node) { vv[node] = (vv[node] ?? 0) + 1; return { ...vv }; },
    merge(other) {
      for (const k of Object.keys(other)) vv[k] = Math.max(vv[k] ?? 0, other[k]);
      return { ...vv };
    },
    compare(a, b) {
      const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
      let aFront = false, bFront = false;
      for (const k of keys) {
        const x = a[k] ?? 0, y = b[k] ?? 0;
        if (x > y) aFront = true;
        if (y > x) bFront = true;
      }
      if (aFront && bFront) return 'concurrent';
      if (aFront) return 'ahead';
      if (bFront) return 'behind';
      return 'equal';
    },
  };
}

// 冲突合并：字段级时间戳，后写覆盖；同时刻按节点 id 定序
export function mergeFields(local, remote, strategy = 'lww') {
  if (strategy === 'local') return { ...local };
  if (strategy === 'remote') return { ...remote };
  const out = {};
  for (const k of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    const a = local[k], b = remote[k];
    if (!a) { out[k] = b; continue; }
    if (!b) { out[k] = a; continue; }
    if (a.at > b.at) out[k] = a;
    else if (a.at < b.at) out[k] = b;
    else out[k] = (a.node ?? '') >= (b.node ?? '') ? a : b;
  }
  return out;
}
