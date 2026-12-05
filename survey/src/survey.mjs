
// 问卷：跳题逻辑、必答校验、进度、去重
export function next(questions, answers, current) {
  const q = questions[current];
  if (!q) return { end: true };
  const a = answers[q.id];
  // 有跳转规则就按规则走，否则顺序往下
  if (q.jump && a !== undefined && q.jump[a] !== undefined) return { index: q.jump[a] };
  return current + 1 < questions.length ? { index: current + 1 } : { end: true };
}

// 校验：必答未填的列出来，跳过的题不算未答
export function validate(questions, answers, visited = new Set()) {
  const missing = [];
  for (const q of questions) {
    if (!visited.has(q.id)) continue;
    if (!q.required) continue;
    const a = answers[q.id];
    if (a === undefined || a === null || a === '' || (Array.isArray(a) && !a.length)) missing.push(q.id);
  }
  return { ok: missing.length === 0, missing };
}

// 进度：分母是实际会访问到的题，不是总题数，否则进度条永远走不完
export function progress(questions, visited) {
  const reachable = questions.filter((q) => visited.has(q.id)).length;
  const done = [...visited].length;
  return { done, reachable: Math.max(reachable, done), ratio: reachable ? done / reachable : 0 };
}

// 去重：同一用户重复提交只算最后一次，且要标记为已更新
export function dedupe(list) {
  const m = new Map();
  for (const r of list) {
    const prev = m.get(r.user);
    if (!prev || r.at >= prev.at) m.set(r.user, { ...r, updated: !!prev });
  }
  return [...m.values()];
}
