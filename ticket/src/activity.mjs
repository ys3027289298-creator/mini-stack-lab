
// 最后活动与自动关闭。
// 旧规则用创建时间算静默时长，客户中途回复后仍会被关；
// 关闭条件必须是 now - 最后活动时间 > 阈值，且活动类型不能漏类。

// 活动类型的范围由客服实际操作习惯定出：
// 回复、状态变更、附件上传都刷新最后活动时间，漏掉一类就等于没算。
export const ACTIVITY_TYPES = Object.freeze(['reply', 'status_change', 'attachment']);

// 事件是否计入最后活动。未知类型默认不计，避免脏数据意外续命；
// 新增操作类型时先改 ACTIVITY_TYPES，保证"定义范围"显式可见。
export function isActivity(event) {
  return ACTIVITY_TYPES.includes(event?.type) && Number.isFinite(event.at);
}

// 最后活动时间：创建时间作为兜底（工单刚创建时本身就是一次活动），
// 之后任何一类有效活动都会刷新。
export function lastActivityAt(ticket, now = Date.now()) {
  let last = ticket.createdAt;
  for (const e of ticket.events ?? []) {
    if (isActivity(e) && e.at > last && e.at <= now) last = e.at;
  }
  return last;
}

// 关闭条件：当前时间减最后活动时间大于阈值。
// 阈值由服务等级给出（例如 72h），与创建时间彻底脱钩。
export function shouldAutoClose(ticket, now, { idleMs }) {
  const last = lastActivityAt(ticket, now);
  return { close: now - last > idleMs, lastActivityAt: last, idleMs: now - last };
}

// 确定性重放：给定一串带时间戳的事件，推算系统应当执行自动关闭的时刻。
// 同一串事件重放两次必须得到同一个关闭时刻——函数不读时钟、不依赖遍历顺序以外的状态。
// 每来一次活动，候选关闭时刻就顺延到 活动时间 + 阈值；事件之间的空档一旦超过阈值即关闭。
export function autoCloseAt(ticket, { idleMs }) {
  let last = ticket.createdAt;
  const events = [...(ticket.events ?? [])].filter(isActivity).sort((a, b) => a.at - b.at);
  for (const e of events) {
    if (e.at - last > idleMs) return last + idleMs;
    last = e.at;
  }
  return last + idleMs;
}
