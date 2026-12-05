
// 评价：分数聚合、加权、异常剔除、展示规则
export function aggregate(list, { weights = {} } = {}) {
  if (!list.length) return { avg: null, count: 0 };
  let sum = 0, wsum = 0;
  for (const r of list) {
    const w = weights[r.source] ?? 1;
    sum += r.score * w; wsum += w;
  }
  return { avg: sum / wsum, count: list.length };
}

// 异常：同一个人短时间连续差评可能是有组织的，要单独标出来而不是直接删
export function suspicious(list, { windowMs = 60000, maxPerUser = 3 } = {}) {
  const byUser = new Map();
  const flagged = [];
  for (const r of list) {
    const arr = byUser.get(r.user) ?? [];
    arr.push(r);
    byUser.set(r.user, arr);
  }
  for (const [user, arr] of byUser) {
    const sorted = [...arr].sort((a, b) => a.at - b.at);
    let i = 0;
    while (i < sorted.length) {
      let j = i;
      while (j + 1 < sorted.length && sorted[j + 1].at - sorted[i].at <= windowMs) j++;
      if (j - i + 1 >= maxPerUser) flagged.push({ user, count: j - i + 1, from: sorted[i].at });
      i = j + 1;
    }
  }
  return flagged;
}

// 展示：好评率的分母要排除「没有评价」的，而不是算成 0 分
export function positiveRate(list, { goodAt = 4 } = {}) {
  const rated = list.filter((r) => typeof r.score === 'number' && r.score > 0);
  if (!rated.length) return null;
  return rated.filter((r) => r.score >= goodAt).length / rated.length;
}

// 分布：算各档占比，用于展示柱状
export function distribution(list, max = 5) {
  const out = new Array(max).fill(0);
  for (const r of list) {
    const i = Math.min(max, Math.max(1, Math.round(r.score))) - 1;
    out[i]++;
  }
  return out;
}
