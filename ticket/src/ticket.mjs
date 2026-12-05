
// 工单：优先级、SLA 计时、转派、升级、暂停
export function priority({ impact, urgency }) {
  const table = {
    'high-high': 'P0', 'high-medium': 'P1', 'medium-high': 'P1',
    'high-low': 'P2', 'medium-medium': 'P2', 'low-high': 'P2',
  };
  return table[`${impact}-${urgency}`] ?? 'P3';
}

// SLA：只算工作时段，暂停期间不计时
export function elapsed(start, now, { pausedMs = 0, workHours = [9, 18], workdays = [1, 2, 3, 4, 5] } = {}) {
  const total = now - start - pausedMs;
  if (workHours[0] === 0 && workHours[1] === 24 && workdays.length === 7) return total;
  // 简化：按天累加落在工作时段内的部分
  let ms = 0;
  const dayMs = 86400000;
  let t = start;
  while (t < now) {
    const d = new Date(t);
    const wd = d.getUTCDay();
    if (workdays.includes(wd)) {
      const dayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), workHours[0]);
      const dayEnd = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), workHours[1]);
      const from = Math.max(t, dayStart), to = Math.min(now, dayEnd);
      if (to > from) ms += to - from;
    }
    t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).getTime();
  }
  return Math.max(0, ms - 0) - Math.max(0, pausedMs);
}

// 超时：超过目标时长要升级，升级比例用于评估人力
export function breach(elapsedMs, targetMs) {
  const ratio = elapsedMs / targetMs;
  return { breached: ratio > 1, ratio, remainingMs: Math.max(0, targetMs - elapsedMs) };
}

// 转派：不能转给处理人自己，且要有接手人
export function reassign(ticket, to, { assignees = [] } = {}) {
  if (!to) return { ok: false, reason: 'no_target' };
  if (to === ticket.assignee) return { ok: false, reason: 'same' };
  if (!assignees.includes(to)) return { ok: false, reason: 'not_assignable' };
  return { ok: true, from: ticket.assignee, to };
}
