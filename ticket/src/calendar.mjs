
// SLA 日历：不再用写死在代码里的全局日历。
// 日历由工单所属服务等级定出，时区跟着客户的合同走而不是服务器，
// 法定节假日在线更新，版本号让更新能覆盖已创建但未到期的工单。
export const DAY_MS = 86400000;
export const HOUR_MS = 3600000;

// 把 UTC 时刻换算成客户当地的挂钟分量。SLA 的工作日和工作时段都按当地时间解释，
// 跨时区的差异（含夏令时）由 IANA 时区表处理，不依赖服务器时区。
export function zonedParts(utcMs, timeZone) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(
    f.formatToParts(new Date(utcMs)).filter((x) => x.type !== 'literal').map((x) => [x.type, x.value]),
  );
  const minuteOfDay = Number(p.hour) * 60 + Number(p.minute);
  const date = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day));
  return {
    year: Number(p.year), month: Number(p.month), day: Number(p.day),
    hour: Number(p.hour), minute: Number(p.minute), second: Number(p.second),
    minuteOfDay,
    weekday: new Date(date).getUTCDay(),
    dateKey: `${p.year}-${p.month}-${p.day}`,
    // 当地零点对应的 UTC 时刻，便于按当地自然日步进
    dayStartUtc: utcMs - minuteOfDay * 60000 - Number(p.second) * 1000,
  };
}

// 日历来源：服务等级 -> 日历 id，日历自带时区与节假日表。
// 7x24 与 5x8 是两份不同的日历，不能再共用一份全局日历。
export function calendarForLevel(level, { calendars = {}, levelCalendar = {} } = {}) {
  const id = levelCalendar[level];
  if (!id || !calendars[id]) return { ok: false, reason: 'calendar_not_bound' };
  return { ok: true, calendar: calendars[id] };
}

// 当地某天是否工作日：节假日表优先，其次调休补班，最后看周历。
export function isWorkday(parts, cal) {
  if ((cal.holidays ?? []).includes(parts.dateKey)) return false;
  if ((cal.extraWorkdays ?? []).includes(parts.dateKey)) return true;
  return (cal.workdays ?? []).includes(parts.weekday);
}

// 落在日历工作时段内的累计毫秒，按客户当地自然日切片。
// 7x24 日历（workHours [0,24] 且七天工作）直接退化为墙钟时长。
export function workingElapsed(startMs, endMs, cal) {
  if (endMs <= startMs) return 0;
  const allDay = cal.workHours?.[0] === 0 && cal.workHours?.[1] === 24
    && (cal.workdays ?? []).length === 7 && (cal.holidays ?? []).length === 0;
  if (allDay) return endMs - startMs;
  const [whStart, whEnd] = cal.workHours ?? [9, 18];
  let t = startMs;
  let ms = 0;
  // 每次循环把 t 推到它所在当地日的下一天零点，跨时区也不会重复或漏算
  while (t < endMs) {
    const parts = zonedParts(t, cal.timeZone);
    const nextDayStart = parts.dayStartUtc + DAY_MS;
    if (isWorkday(parts, cal)) {
      const winStart = parts.dayStartUtc + whStart * HOUR_MS;
      const winEnd = parts.dayStartUtc + whEnd * HOUR_MS;
      const from = Math.max(t, winStart);
      const to = Math.min(endMs, winEnd, nextDayStart);
      if (to > from) ms += to - from;
    }
    t = nextDayStart;
  }
  return ms;
}

// 带版本的日历仓库：在线更新只追加新版本，读未到期工单时按版本取到当时生效的日历；
// 热路径走内存缓存，loader 只在未命中时调用一次，兼顾实时计算的查询开销。
export function createCalendarStore(loader) {
  const cache = new Map();
  const stats = { hits: 0, misses: 0 };
  return {
    stats,
    async get(calendarId, version = 'latest') {
      const key = `${calendarId}@${version}`;
      const hit = cache.get(key);
      if (hit) { stats.hits += 1; return hit; }
      stats.misses += 1;
      const cal = await loader(calendarId, version);
      if (!cal) return null;
      cache.set(key, cal);
      return cal;
    },
    // 管理端发布新节假日表：新版本对所有尚未到期的工单立即生效
    publish(calendarId, next) {
      const version = (next.version ?? 0);
      cache.set(`${calendarId}@${version}`, next);
      cache.set(`${calendarId}@latest`, next);
      return { ok: true, calendarId, version };
    },
  };
}
