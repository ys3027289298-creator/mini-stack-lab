
// 物流：轨迹去重、状态推进、时效计算、异常判定
export function push(track, node) {
  // 同一条轨迹会被多个来源重复推送，按「时间加描述」去重
  const key = `${node.at}|${node.desc}`;
  if (track.some((t) => `${t.at}|${t.desc}` === key)) return { ok: false, reason: 'duplicate', track };
  return { ok: true, track: [...track, node].sort((a, b) => a.at - b.at) };
}

// 状态：只能往前走，不允许回退
const ORDER = ['created', 'picked', 'in_transit', 'delivering', 'signed'];
export function advance(current, next) {
  const a = ORDER.indexOf(current), b = ORDER.indexOf(next);
  if (b < 0) return { ok: false, reason: 'unknown_state' };
  if (b <= a) return { ok: false, reason: 'regress', current };
  return { ok: true, state: next };
}

// 时效：从揽收到签收，排除异常停留
export function duration(nodes, { exclude = ['exception'] } = {}) {
  const valid = nodes.filter((n) => !exclude.includes(n.type));
  if (valid.length < 2) return { ms: null, reason: 'not_enough' };
  const t = valid.map((n) => n.at);
  return { ms: Math.max(...t) - Math.min(...t) };
}

// 异常：超过预期时间没更新就要提示
export function stale(nodes, now, { silentHours = 48, hourMs = 3600000 } = {}) {
  if (!nodes.length) return { stale: false, reason: 'no_track' };
  const last = Math.max(...nodes.map((n) => n.at));
  const gap = now - last;
  return { stale: gap > silentHours * hourMs, gapHours: gap / hourMs };
}
