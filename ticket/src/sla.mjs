
import { workingElapsed, zonedParts, isWorkday, DAY_MS, HOUR_MS } from './calendar.mjs';

// SLA 计时：剩余时间按工单服务等级绑定的日历算，日历自带客户时区。
// 手动关闭必须同时终止计时，否则报表会把已关闭工单算成超时。

// 实时算路：每次查询用当前最新日历，在 [创建, now] 上累计工作毫秒。
// 日历在线更新后，未到期工单下次查询自动按新节假日表算，无需回写工单。
export function remainingMs(ticket, now, cal, { targetMs, pausedMs = 0 } = {}) {
  const end = ticket.closedAt != null ? Math.min(now, ticket.closedAt) : now;
  const used = workingElapsed(ticket.createdAt, end, cal) - pausedMs;
  return Math.max(0, targetMs - Math.max(0, used));
}

// 创建时算好到期时刻的算路：只在创建那一刻查一次日历，之后不再查表。
// 一旦日历更新（节假日调整），存下来的到期时刻就是旧日历的结果，适应性差，
// 因此仅在日历冻结不变时才等价，保留它用于两条路的对照与选型。
export function deadlineAtCreation(ticket, cal, { targetMs }) {
  const [whStart, whEnd] = cal.workHours ?? [9, 18];
  let budget = targetMs;
  let t = ticket.createdAt;
  // 按客户当地自然日步进，逐窗扣减工作预算，扣完的时刻即到期时刻
  while (budget > 0) {
    const parts = zonedParts(t, cal.timeZone);
    const nextDayStart = parts.dayStartUtc + DAY_MS;
    if (!isWorkday(parts, cal)) { t = nextDayStart; continue; }
    const winStart = parts.dayStartUtc + whStart * HOUR_MS;
    const winEnd = parts.dayStartUtc + whEnd * HOUR_MS;
    const from = Math.max(t, winStart);
    const win = Math.max(0, winEnd - from);
    if (win >= budget) return from + budget;
    budget -= win;
    t = nextDayStart;
  }
  return t;
}

// 手动关闭：关闭时刻落库并终止 SLA 计时。重复关闭返回既有结果，保证幂等。
export function closeManually(ticket, at) {
  if (ticket.closedAt != null) return { ok: false, reason: 'already_closed', closedAt: ticket.closedAt };
  return { ok: true, closedAt: at, timerStopped: true };
}

// 工单在某时刻的 SLA 视图：已关闭工单的计时冻结在关闭时刻，不再继续跑。
export function slaState(ticket, now, cal, opts) {
  const left = remainingMs(ticket, now, cal, opts);
  const closed = ticket.closedAt != null;
  return {
    closed,
    timerStopped: closed,
    remainingMs: left,
    breached: left <= 0,
    // 关闭后再查询，剩余时间不会继续变化
    frozenAt: closed ? ticket.closedAt : null,
  };
}

// 两条算路按两个指标对照：每次查询的日历查询开销、日历变更的适应性。
// 实时算每次查缓存（命中 O(1)），且天然适应在线更新；
// 创建时算只查一次，但节假日更新后已建工单的到期时刻全部失真。
export function compareStrategies() {
  return [
    {
      strategy: 'realtime',
      queryCostPerCheck: '一次缓存读取，未命中才查日历',
      adaptsToCalendarChange: true,
      note: '更新对未到期工单立即生效，配合版本缓存开销可接受',
    },
    {
      strategy: 'deadline_at_creation',
      queryCostPerCheck: '零查询，到期时刻已落库',
      adaptsToCalendarChange: false,
      note: '节假日调整后存下的到期时刻不回写即错误',
    },
  ];
}

// 选型规则：适应性优先（日历每年都要调整），查询开销由缓存兜住，选实时算路。
export function chooseStrategy({ preferAdaptivity = true } = {}) {
  const rows = compareStrategies();
  return preferAdaptivity
    ? rows.find((r) => r.strategy === 'realtime')
    : rows.find((r) => r.strategy === 'deadline_at_creation');
}

// 全天候客户的反例守卫：7x24 日历下工作时长必须等于墙钟时长，
// 防止又被全局 5x8 日历凭空延长 SLA。
export function assertAllDayCalendar(cal, windowMs = 24 * HOUR_MS) {
  const got = workingElapsed(0, windowMs, cal);
  return { ok: got === windowMs, expected: windowMs, got };
}
