
// 问答：采纳、排序、相似问题归并、未答处理
export function rank(list) {
  return [...list].sort((a, b) => {
    // 已采纳的永远在最前，其次按赞减踩，再次按时间
    if (a.accepted !== b.accepted) return a.accepted ? -1 : 1;
    const sa = (a.up ?? 0) - (a.down ?? 0);
    const sb = (b.up ?? 0) - (b.down ?? 0);
    if (sa !== sb) return sb - sa;
    return (b.at ?? 0) - (a.at ?? 0);
  });
}

// 归并：问题文本相似度超过阈值就合并，保留回答多的那个为主
export function merge(list, { threshold = 0.8 } = {}) {
  const groups = [];
  for (const q of list) {
    let hit = null;
    for (const g of groups) if (similar(g[0].text, q.text) >= threshold) { hit = g; break; }
    if (hit) hit.push(q); else groups.push([q]);
  }
  return groups.map((g) => {
    const main = [...g].sort((a, b) => (b.answers ?? 0) - (a.answers ?? 0))[0];
    return { main: main.id, merged: g.filter((x) => x !== main).map((x) => x.id) };
  });
}

function similar(a, b) {
  const A = new Set(String(a)), B = new Set(String(b));
  let i = 0;
  for (const c of A) if (B.has(c)) i++;
  return i / Math.max(1, Math.min(A.size, B.size));
}

// 采纳：每个问题只能采纳一个答案，再次采纳要先取消之前的
export function accept(question, answerId) {
  if (question.acceptedId === answerId) return { ok: false, reason: 'already' };
  if (!(question.answers ?? []).includes(answerId)) return { ok: false, reason: 'not_found' };
  return { ok: true, previous: question.acceptedId ?? null, acceptedId: answerId };
}

// 未答：超过一定时间没有回答的要提醒，但只提醒一次
export function unanswered(list, now, { staleMs = 86400000 } = {}) {
  return list
    .filter((q) => (q.answers ?? 0) === 0 && !q.remindedAt && now - q.at >= staleMs)
    .map((q) => q.id);
}
