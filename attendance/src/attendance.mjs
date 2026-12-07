
// 考勤：打卡归集、迟到早退、跨天班次、补卡
export function day(records, shift, { tz = 0 } = {}) {
  const start = shift.start;
  const end = shift.end > shift.start ? shift.end : shift.end + 1440;
  const inRange = records
    .map((r) => ({ ...r, mins: Math.floor((r.at / 60000 - tz * 60) % 1440) }))
    .filter((r) => r.mins >= start - 60 && r.mins <= end + 60);
  const first = inRange.filter((r) => r.type === "in").sort((a, b) => a.mins - b.mins)[0];
  const last = inRange.filter((r) => r.type === "out").sort((a, b) => b.mins - a.mins)[0];
  return {
    checkIn: first?.mins ?? null,
    checkOut: last?.mins ?? null,
    lateMinutes: first ? Math.max(0, first.mins - start) : null,
    earlyMinutes: last ? Math.max(0, end - last.mins) : null,
  };
}

// 补卡：一个月最多补几次，超了要审批
export function makeup(used, { max = 3 } = {}) {
  return used < max ? { allowed: true, left: max - used } : { allowed: false, reason: "over_limit", max };
}

// 跨天：夜班的下班时间落在第二天，不能算成缺卡
export function isNightShift(shift) {
  return shift.end <= shift.start;
}

// 汇总：按状态计数，缺卡单独统计
export function summary(days) {
  const out = { normal: 0, late: 0, early: 0, missing: 0 };
  for (const d of days) {
    if (d.checkIn === null || d.checkOut === null) out.missing++;
    else if (d.lateMinutes > 0) out.late++;
    else if (d.earlyMinutes > 0) out.early++;
    else out.normal++;
  }
  return out;
}

// ============================================================================
// 班次口径对账（月末 1842 vs 2631 事故复盘）
//
// 同一批打卡记录，两种切法：
//   - 考勤表按自然日切（00:00–24:00）：跨零点夜班被午夜切成两半，每段单独
//     对照日标准工时都不超时，合起来才超——差额正好是被午夜边界切掉的部分。
//   - 车间台账按班次切：20:00 到次日 08:00 算同一个班次（排班表已有定义）。
// 修复原则：归属以班次为单位，打卡记录归属于它所属的班次，而不是落在哪个
// 日历日；班次定义读排班表。自然日切保留为对照口径，用来量化两边差异。
// 打卡时间一律以服务端时间为准，tzMin 只决定自然日边界落在哪个时区。
// ============================================================================

export const MINUTE_MS = 60_000;
export const DAY_MINUTES = 24 * 60;
export const DAY_MS = DAY_MINUTES * MINUTE_MS;
export const STANDARD_DAILY_MINUTES = 8 * 60; // 日标准工时 8 小时

const pad2 = (n) => String(n).padStart(2, "0");
const toHours = (minutes) => Math.round((minutes / 60) * 100) / 100;

// 把 epoch 毫秒换算成厂区时区下的日历日键 'YYYY-MM-DD'（东八区 tzMin=480）
export function dateKey(ms, tzMin = 480) {
  const d = new Date(ms + tzMin * MINUTE_MS);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

export function parseDateKey(key) {
  const [y, m, d] = key.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

// 某个日历日 00:00（厂区时区）对应的 epoch 毫秒
export function dayStartMs(key, tzMin = 480) {
  return parseDateKey(key) - tzMin * MINUTE_MS;
}

export function addDateKey(key, deltaDays) {
  return dateKey(parseDateKey(key) + deltaDays * DAY_MS, 0);
}

export function minutesOfDay(ms, tzMin = 480) {
  return Math.floor(((ms + tzMin * MINUTE_MS) % DAY_MS) / MINUTE_MS);
}

// 把一段工作区间按当地午夜切成自然日片段（零点到零点）
export function splitAtMidnight(startAt, endAt, tzMin = 480) {
  if (!Number.isFinite(startAt) || !Number.isFinite(endAt) || endAt <= startAt) return [];
  const pieces = [];
  let cursor = startAt;
  let guard = 0;
  while (cursor < endAt && guard++ < 64) {
    const key = dateKey(cursor, tzMin);
    const nextMidnight = dayStartMs(addDateKey(key, 1), tzMin);
    const end = Math.min(endAt, nextMidnight);
    pieces.push({
      date: key,
      startAt: cursor,
      endAt: end,
      minutes: (end - cursor) / MINUTE_MS,
    });
    cursor = end;
  }
  return pieces;
}

// ----------------------------------------------------------------------------
// 排班表：班次定义落到具体排班日，跨零点班次整体是一个区间
// ----------------------------------------------------------------------------

// 班次定义 { id, name, start, end（分钟，end<=start 表示跨零点）, kind, tolerance? }
// 生成某一天的班次实例（排班表一行）：绝对时间区间 + 覆盖的日历日
export function shiftOccurrence(shift, startDate, { tzMin = 480, workerId } = {}) {
  const cross = shift.end <= shift.start;
  const wid = shift.workerId ?? workerId ?? null;
  const startAt = dayStartMs(startDate, tzMin) + shift.start * MINUTE_MS;
  const endAt =
    dayStartMs(startDate, tzMin) + (shift.end + (cross ? DAY_MINUTES : 0)) * MINUTE_MS;
  return {
    id:
      shift.occurrenceId ??
      `${shift.id ?? "shift"}@${startDate}${wid != null ? `@${wid}` : ""}`,
    shiftId: shift.id ?? null,
    name: shift.name ?? shift.id ?? "班次",
    kind: shift.kind ?? (cross ? "night" : "day"),
    workerId: wid,
    date: startDate,
    endDate: dateKey(endAt, tzMin),
    startAt,
    endAt,
    startMin: shift.start,
    endMin: shift.end,
    crossesMidnight: cross,
    temporary: Boolean(shift.temporary),
    tolerance: shift.tolerance ?? resolveTolerance(shift.kind, shift.toleranceProfiles),
  };
}

// 排班表行可能已是绝对区间，也可能只有分钟定义；统一成标准实例
export function normalizeOccurrence(o) {
  if (o.startAt != null && o.endAt != null) {
    const cross =
      o.crossesMidnight ??
      (o.startMin != null && o.endMin != null ? o.endMin <= o.startMin : dateKey(o.startAt) !== dateKey(o.endAt));
    return {
      id: o.id ?? `${o.shiftId ?? "shift"}@${o.date ?? dateKey(o.startAt)}`,
      shiftId: o.shiftId ?? null,
      name: o.name ?? o.shiftId ?? "班次",
      kind: o.kind ?? (cross ? "night" : "day"),
      workerId: o.workerId ?? null,
      date: o.date ?? dateKey(o.startAt),
      endDate: o.endDate ?? dateKey(o.endAt),
      startAt: o.startAt,
      endAt: o.endAt,
      startMin: o.startMin ?? null,
      endMin: o.endMin ?? null,
      crossesMidnight: cross,
      temporary: Boolean(o.temporary),
      tolerance: o.tolerance ?? resolveTolerance(o.kind),
    };
  }
  return shiftOccurrence(o, o.date ?? dateKey(o.startAt ?? 0));
}

// 班次覆盖的日历日：跨零点为 [起始日, 次日]，边界由班次定义算出，不是固定一天
export function occurrenceDates(occ) {
  const o = normalizeOccurrence(occ);
  if (!o.crossesMidnight) return [o.date];
  const end = o.endDate ?? addDateKey(o.date, 1);
  const dates = [o.date];
  let cur = o.date;
  let guard = 0;
  while (cur < end && guard++ < 8) {
    cur = addDateKey(cur, 1);
    dates.push(cur);
  }
  return dates;
}

// 补卡界面的可选日期范围：夜班下班卡在第二天早上，必须能选到班次覆盖的日期
export function makeupWindow(occ) {
  const dates = occurrenceDates(occ);
  return { from: dates[0], to: dates[dates.length - 1], dates };
}

// 既接受班次实例，也接受 makeupWindow 返回的范围对象
export function makeupDateAllowed(occOrWindow, key) {
  if (Array.isArray(occOrWindow?.dates)) return occOrWindow.dates.includes(key);
  return occurrenceDates(occOrWindow).includes(key);
}

// 补卡申请：先过月额度（makeup），再校验补卡日期落在班次覆盖范围内
export function requestMakeup({ used = 0, max = 3, occurrence = null, date = null } = {}) {
  const quota = makeup(used, { max });
  if (!quota.allowed) return { ...quota, ok: false, stage: "quota" };
  if (occurrence != null && date != null && !makeupDateAllowed(occurrence, date)) {
    return {
      allowed: false,
      ok: false,
      reason: "date_out_of_range",
      stage: "date_range",
      window: makeupWindow(occurrence),
    };
  }
  return { allowed: true, ok: true, left: quota.left, window: occurrence ? makeupWindow(occurrence) : null };
}

// ----------------------------------------------------------------------------
// 容差宽度：由通勤实际分布定出，早班/晚班分开配
// ----------------------------------------------------------------------------

export const DEFAULT_TOLERANCE = Object.freeze({
  day: { beforeStart: 30, afterEnd: 30 },
  morning: { beforeStart: 20, afterEnd: 20 }, // 早班
  evening: { beforeStart: 30, afterEnd: 45 }, // 晚班
  night: { beforeStart: 60, afterEnd: 60 }, // 夜班：通勤 + 交接班
});

// 最近秩分位数（sorted 升序）
export function quantileSorted(sorted, q) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

// 通勤偏移样本（分钟，相对开班/收班时刻的偏差绝对值）→ 容差分钟数
export function commuteTolerance(samples, { quantile = 0.9, min = 5, max = 120 } = {}) {
  const xs = samples
    .map(Number)
    .filter(Number.isFinite)
    .map(Math.abs)
    .sort((a, b) => a - b);
  if (xs.length === 0) return min;
  return Math.min(max, Math.max(min, Math.ceil(quantileSorted(xs, quantile))));
}

// 一个班次类型的容差剖面：开班前缓冲（到岗）与收班后缓冲（离岗）分别由分布定出
export function toleranceProfile({ arrival = [], departure = [], ...opts } = {}) {
  return {
    beforeStart: commuteTolerance(arrival, opts),
    afterEnd: commuteTolerance(departure, opts),
  };
}

export function resolveTolerance(kind, profiles = {}) {
  return profiles?.[kind] ?? DEFAULT_TOLERANCE[kind] ?? DEFAULT_TOLERANCE.day;
}

// ----------------------------------------------------------------------------
// 归属判定：打卡工作区间落在班次区间内的时长占比，超过一半归那个班次
// ----------------------------------------------------------------------------

export function overlapMs(aStart, aEnd, bStart, bEnd) {
  return Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));
}

// span / interval 都是 { startAt, endAt }（epoch 毫秒）
export function overlapRatio(span, interval) {
  const dur = span.endAt - span.startAt;
  if (dur <= 0) return 0;
  return overlapMs(span.startAt, span.endAt, interval.startAt, interval.endAt) / dur;
}

// 超过一半（严格 > 0.5）才归属；刚好一半或都不够 → unassigned，交给异常清单
export function attributeSpan(span, occurrences, { threshold = 0.5 } = {}) {
  const ranked = occurrences
    .map((o) => ({ occurrence: o, ratio: overlapRatio(span, o) }))
    .sort((a, b) => b.ratio - a.ratio);
  const best = ranked[0];
  const second = ranked[1]?.ratio ?? 0;
  if (!best || best.ratio <= threshold) {
    return { status: "unassigned", occurrenceId: null, ratio: best?.ratio ?? 0, candidates: ranked.slice(0, 5) };
  }
  if (best.ratio < 1 && Math.abs(best.ratio - second) < 1e-12) {
    return { status: "ambiguous", occurrenceId: null, ratio: best.ratio, candidates: ranked.slice(0, 5) };
  }
  return {
    status: "assigned",
    occurrenceId: best.occurrence.id,
    occurrence: best.occurrence,
    ratio: best.ratio,
    candidates: ranked.slice(0, 5),
  };
}

// 排班表带 workerId 时，只在该工人自己的班次里判定，避免同时间段多人同班次互相干扰
export function attributionPool(session, occurrences) {
  const ocs = occurrences.map(normalizeOccurrence);
  if (session.workerId != null && ocs.some((o) => o.workerId === session.workerId)) {
    return ocs.filter((o) => o.workerId === session.workerId);
  }
  return ocs;
}

// 打卡记录归并成工作场次：
//  - 记录带 sessionId（终端/服务端已配对）时按 sessionId 分组；
//  - 否则按工人走类型感知配对：连续的 in（同一开班时刻的重复打卡，窗口
//    clusterMinutes 内）算同一个场次的开场；到下一个开场为止的所有打卡
//    归该场次，组内取最早 in、最晚 out（与 day() 同一口径）。
export function groupSessions(records, { clusterMinutes = 120 } = {}) {
  const list = records ?? [];
  if (list.some((r) => r.sessionId != null)) {
    const map = new Map();
    for (const r of list) {
      const key = String(r.sessionId);
      if (!map.has(key)) map.set(key, { id: key, workerId: r.workerId ?? null, punches: [] });
      const s = map.get(key);
      s.punches.push(r);
      if (s.workerId == null && r.workerId != null) s.workerId = r.workerId;
    }
    return [...map.values()].map(finalizeSession);
  }

  const byWorker = new Map();
  for (const r of list) {
    const k = r.workerId ?? "_";
    if (!byWorker.has(k)) byWorker.set(k, []);
    byWorker.get(k).push(r);
  }
  const sessions = [];
  for (const [workerKey, rs] of byWorker) {
    // 同一时刻 out 排在 in 前：边界点上，上一班的下班卡先收口
    const sorted = [...rs].sort((a, b) => a.at - b.at || (a.type === "in" ? 1 : -1));
    let current = null;
    const flush = () => {
      if (current && current.punches.length) {
        sessions.push(
          finalizeSession({
            id: `${workerKey}#${sessions.length + 1}`,
            workerId: workerKey === "_" ? null : workerKey,
            punches: current.punches,
          }),
        );
      }
      current = null;
    };
    for (const r of sorted) {
      if (r.type === "in") {
        if (current && current.firstInAt != null && r.at - current.firstInAt <= clusterMinutes * MINUTE_MS) {
          current.punches.push(r); // 同一班次的重复上班卡
        } else {
          flush();
          current = { firstInAt: r.at, punches: [r] };
        }
      } else if (current) {
        current.punches.push(r);
      } else {
        // 没有对应上班卡的孤立下班卡：单独成组，留给缺卡/异常清单
        current = { firstInAt: null, punches: [r] };
      }
    }
    flush();
  }
  return sessions.sort((a, b) => a.startAt - b.startAt);
}

function finalizeSession(s) {
  const punches = [...s.punches].sort((a, b) => a.at - b.at);
  const ins = punches.filter((r) => r.type === "in");
  const outs = punches.filter((r) => r.type === "out");
  const startAt = ins.length
    ? Math.min(...ins.map((r) => r.at))
    : Math.min(...punches.map((r) => r.at));
  const endAt = outs.length
    ? Math.max(...outs.map((r) => r.at))
    : Math.max(...punches.map((r) => r.at));
  return { ...s, punches, startAt, endAt, complete: ins.length > 0 && outs.length > 0 };
}

// ----------------------------------------------------------------------------
// 两种切法的加班汇总（同一批场次，同一日标准 8h，只换聚合单位）
// ----------------------------------------------------------------------------

export function unitOvertimeMinutes(workedMinutes, standardMinutes = STANDARD_DAILY_MINUTES) {
  return Math.max(0, workedMinutes - standardMinutes);
}

// 自然日口径（旧考勤表）：区间按午夜切片，每一片单独对照日标准
export function calendarCut(sessions, { tzMin = 480, standardMinutes = STANDARD_DAILY_MINUTES } = {}) {
  const pieces = [];
  for (const s of sessions) {
    for (const p of splitAtMidnight(s.startAt, s.endAt, tzMin)) {
      pieces.push({
        sessionId: s.id,
        workerId: s.workerId ?? null,
        date: p.date,
        startAt: p.startAt,
        endAt: p.endAt,
        minutes: Math.round(p.minutes * 100) / 100,
        overtimeMinutes: unitOvertimeMinutes(p.minutes, standardMinutes),
      });
    }
  }
  const overtimeMinutes = pieces.reduce((a, p) => a + p.overtimeMinutes, 0);
  return { pieces, overtimeMinutes, overtimeHours: toHours(overtimeMinutes) };
}

// 班次口径（车间台账 / 修正后服务端汇总）：整个班次区间对照日标准，跨零点不切断
export function shiftCut(sessions, { tzMin = 480, standardMinutes = STANDARD_DAILY_MINUTES } = {}) {
  const items = sessions.map((s) => {
    const workedMinutes = (s.endAt - s.startAt) / MINUTE_MS;
    return {
      sessionId: s.id,
      workerId: s.workerId ?? null,
      workedMinutes: Math.round(workedMinutes * 100) / 100,
      crossesMidnight: splitAtMidnight(s.startAt, s.endAt, tzMin).length > 1,
      overtimeMinutes: unitOvertimeMinutes(workedMinutes, standardMinutes),
    };
  });
  const overtimeMinutes = items.reduce((a, i) => a + i.overtimeMinutes, 0);
  return { items, overtimeMinutes, overtimeHours: toHours(overtimeMinutes) };
}

// ----------------------------------------------------------------------------
// 节假日加班费：跨零点班次横跨节假日边界时按哪一天算倍数，规则写进配置。
// 默认按班次起始日（shift_start）——与当地劳动法对跨零点班次的通常口径一致；
// 可配置为 shift_end 对照。
// ----------------------------------------------------------------------------

export const HOLIDAY_MULTIPLIERS = Object.freeze({
  workday: 1.5, // 工作日延时加班
  restDay: 2, // 休息日加班
  statutoryHoliday: 3, // 法定节假日加班
});

export function dayKind(key, { holidays = [], restDays = [], weekendRest = true } = {}) {
  if (holidays.includes(key)) return "statutoryHoliday";
  if (restDays.includes(key)) return "restDay";
  if (weekendRest) {
    const dow = new Date(parseDateKey(key)).getUTCDay();
    if (dow === 0 || dow === 6) return "restDay";
  }
  return "workday";
}

export function holidayBasisDate(occ, { holidayBasis = "shift_start" } = {}) {
  const o = normalizeOccurrence(occ);
  if (holidayBasis === "shift_end") return o.endDate ?? addDateKey(o.date, 1);
  return o.date;
}

export function multiplierForOccurrence(occ, config = {}) {
  const basisDate = holidayBasisDate(occ, config);
  const kind = dayKind(basisDate, config);
  const multiplier = config.multipliers?.[kind] ?? HOLIDAY_MULTIPLIERS[kind];
  return { basisDate, kind, multiplier };
}

// 加班费 = 加班小时 × 小时工资 × 倍数，金额保留到分
export function overtimePay(overtimeMinutes, hourlyRate, multiplier) {
  return Math.round(((overtimeMinutes / 60) * hourlyRate * multiplier) * 100) / 100;
}

export function holidayBreakdown(rows, occurrences, config = {}) {
  const occById = new Map(occurrences.map((o) => [o.id, normalizeOccurrence(o)]));
  const breakdown = { basis: config.holidayBasis ?? "shift_start", rows: [], totalsMinutes: {} };
  for (const r of rows) {
    const occ = occById.get(r.occurrenceId);
    if (!occ) continue;
    const m = multiplierForOccurrence(occ, config);
    breakdown.rows.push({
      sessionId: r.sessionId,
      occurrenceId: occ.id,
      basisDate: m.basisDate,
      kind: m.kind,
      multiplier: m.multiplier,
      overtimeMinutes: r.shiftOvertimeMinutes,
    });
    breakdown.totalsMinutes[m.kind] = (breakdown.totalsMinutes[m.kind] ?? 0) + r.shiftOvertimeMinutes;
  }
  return breakdown;
}

// ----------------------------------------------------------------------------
// 临时调班：排班表的前提是班次提前确定；临时调班让归属失效，必须单独标出
// ----------------------------------------------------------------------------

function applyChanges(changes, occs) {
  const tempIds = new Set();
  const flags = [];
  for (const ch of changes ?? []) {
    let matched = null;
    if (ch.occurrenceId != null) matched = occs.find((o) => o.id === ch.occurrenceId) ?? null;
    if (!matched && (ch.workerId != null || ch.date)) {
      matched =
        occs.find(
          (o) =>
            (ch.workerId == null || o.workerId === ch.workerId) &&
            o.date === ch.date &&
            (ch.shiftId == null || o.shiftId === ch.shiftId),
        ) ?? null;
    }
    if (matched) {
      matched.temporary = true;
      tempIds.add(matched.id);
    }
    flags.push({ type: "temporary_change", reason: ch.reason ?? "临时调班", matched: Boolean(matched), ...ch });
  }
  return { tempIds, flags };
}

// 服务端按月汇总的主入口：读打卡记录 + 排班实例，输出两种口径、差额、
// 差额的跨零点解释、异常标记和节假日拆分。口径错误不会自己报错，所以结果里
// 同时给出两套数和 balances 恒等式，让口径差异在汇总时可见。
export function reconcileMonth({ records = [], sessions: explicitSessions, occurrences = [], changes = [], config = {} } = {}) {
  const tzMin = config.tzMin ?? 480;
  const standardMinutes = config.standardMinutes ?? STANDARD_DAILY_MINUTES;
  const occs = occurrences.map(normalizeOccurrence);
  const sessions = explicitSessions ?? groupSessions(records);
  const { tempIds, flags: changeFlags } = applyChanges(changes, occs);

  const rows = sessions.map((s) => {
    const attr = attributeSpan(s, attributionPool(s, occs));
    const pieces = splitAtMidnight(s.startAt, s.endAt, tzMin);
    const calendarOt = pieces.reduce(
      (acc, p) => acc + unitOvertimeMinutes(p.minutes, standardMinutes),
      0,
    );
    const workedMinutes = (s.endAt - s.startAt) / MINUTE_MS;
    const shiftOt = unitOvertimeMinutes(workedMinutes, standardMinutes);
    return {
      sessionId: s.id,
      workerId: s.workerId ?? null,
      complete: s.complete !== false,
      crossesMidnight: pieces.length > 1,
      workedMinutes: Math.round(workedMinutes * 100) / 100,
      shiftOvertimeMinutes: shiftOt,
      calendarOvertimeMinutes: calendarOt,
      // 每个班次被午夜切走、自然日口径没认出的加班
      strandedMinutes: shiftOt - calendarOt,
      attributionStatus: attr.status,
      occurrenceId: attr.occurrenceId,
      ratio: Math.round(attr.ratio * 1000) / 1000,
    };
  });

  const calendarMinutes = rows.reduce((a, r) => a + r.calendarOvertimeMinutes, 0);
  const shiftMinutes = rows.reduce((a, r) => a + r.shiftOvertimeMinutes, 0);
  const strandedMinutes = rows.reduce((a, r) => a + r.strandedMinutes, 0);
  const deltaMinutes = shiftMinutes - calendarMinutes;

  const flags = [...changeFlags];
  for (const r of rows) {
    if (r.attributionStatus !== "assigned") {
      flags.push({
        type: `attribution_${r.attributionStatus}`,
        sessionId: r.sessionId,
        workerId: r.workerId,
        ratio: r.ratio,
      });
    }
    if (r.occurrenceId && tempIds.has(r.occurrenceId)) {
      flags.push({
        type: "drift_invalid",
        sessionId: r.sessionId,
        workerId: r.workerId,
        occurrenceId: r.occurrenceId,
        reason: "临时调班：排班提前确定的假设失效，该班次归属需人工复核",
      });
    }
    if (!r.complete) {
      flags.push({ type: "missing_punch", sessionId: r.sessionId, workerId: r.workerId });
    }
  }

  const flaggedSessionIds = new Set(flags.filter((f) => f.sessionId).map((f) => f.sessionId));
  const validShiftMinutes = rows
    .filter((r) => !flaggedSessionIds.has(r.sessionId))
    .reduce((a, r) => a + r.shiftOvertimeMinutes, 0);

  return {
    month: config.month ?? (sessions[0] ? dateKey(sessions[0].startAt, tzMin).slice(0, 7) : null),
    caliber: "shift-based-v1",
    rule: "打卡记录归属于其所属班次；跨零点班次算同一个；归属按区间重叠时长占比超过一半判定",
    tzMin,
    standardMinutes,
    sessionCount: sessions.length,
    calendar: { overtimeMinutes: calendarMinutes, overtimeHours: toHours(calendarMinutes) },
    shift: {
      overtimeMinutes: shiftMinutes,
      overtimeHours: toHours(shiftMinutes),
      validOvertimeMinutes: validShiftMinutes,
      validOvertimeHours: toHours(validShiftMinutes),
    },
    delta: {
      minutes: deltaMinutes,
      hours: toHours(deltaMinutes),
      pctOfShift: shiftMinutes ? Math.round((deltaMinutes / shiftMinutes) * 10000) / 10000 : 0,
    },
    strandedCrossMidnightMinutes: strandedMinutes,
    // 恒等式：总差额 = 各班次被午夜切走的部分之和
    balances: deltaMinutes === strandedMinutes,
    rows,
    flags,
    flaggedSessionCount: flaggedSessionIds.size,
    holiday: config.holidays ? holidayBreakdown(rows, occs, config) : null,
  };
}

// 服务端按月汇总接口的收数入口：口径固定为班次（shift-based-v1），
// 同时带回自然日对照与交叉项——口径一旦定错接口不会报错，但差额会暴露。
export function monthlySummary(payload = {}) {
  const result = reconcileMonth(payload);
  return {
    ...result,
    endpoint: "attendance/monthly",
    serverTime: new Date().toISOString(),
    crossCheck: {
      calendarHours: result.calendar.overtimeHours,
      shiftHours: result.shift.overtimeHours,
      deltaHours: result.delta.hours,
      balanced: result.balances,
    },
  };
}

// ----------------------------------------------------------------------------
// 两个方案各算一次准确率和维护成本：按班次 vs 按自然日
// ----------------------------------------------------------------------------

export function compareCaliberApproaches({
  sessions,
  occurrences,
  truth = [],
  config = {},
  maintenance = {},
} = {}) {
  const tzMin = config.tzMin ?? 480;
  const standardMinutes = config.standardMinutes ?? STANDARD_DAILY_MINUTES;
  const occs = occurrences.map(normalizeOccurrence);
  const truthById = new Map(truth.map((t) => [t.sessionId, t]));

  let attributionCorrect = 0;
  for (const s of sessions) {
    const attr = attributeSpan(s, attributionPool(s, occs));
    const t = truthById.get(s.id);
    if (t && attr.status === "assigned" && attr.occurrenceId === t.occurrenceId) attributionCorrect++;
  }

  const cal = calendarCut(sessions, { tzMin, standardMinutes });
  const shf = shiftCut(sessions, { tzMin, standardMinutes });
  const trueOt = truth.reduce((a, t) => a + (t.overtimeMinutes ?? 0), 0);
  const agreement = (pred, truthValue) =>
    truthValue > 0 ? Math.max(0, 1 - Math.abs(pred - truthValue) / truthValue) : pred === 0 ? 1 : 0;

  const shiftDefinitions =
    maintenance.shiftDefinitions ?? new Set(occs.map((o) => o.shiftId).filter(Boolean)).size;
  const changeCount = maintenance.changeCount ?? 0;
  const cost = {
    perDefinitionMinutes: maintenance.perDefinitionMinutes ?? 10, // 维护一个班次模板/月
    perOccurrenceMinutes: maintenance.perOccurrenceMinutes ?? 1, // 排一个班次实例
    perChangeMinutes: maintenance.perChangeMinutes ?? 15, // 一次临时调班
  };
  const shiftMaintenanceMinutes =
    shiftDefinitions * cost.perDefinitionMinutes +
    occs.length * cost.perOccurrenceMinutes +
    changeCount * cost.perChangeMinutes;

  return {
    sampleCount: sessions.length,
    truthOvertimeMinutes: trueOt,
    byShift: {
      attributionAccuracy: sessions.length ? attributionCorrect / sessions.length : 1,
      overtimeAccuracy: agreement(shf.overtimeMinutes, trueOt),
      overtimeMinutes: shf.overtimeMinutes,
      maintenanceMinutes: shiftMaintenanceMinutes,
      maintenanceHours: toHours(shiftMaintenanceMinutes),
      maintenanceDrivers: { shiftDefinitions, occurrences: occs.length, changes: changeCount, ...cost },
    },
    byCalendarDay: {
      attributionAccuracy: null, // 自然日切不回答“属于哪个班次”
      overtimeAccuracy: agreement(cal.overtimeMinutes, trueOt),
      overtimeMinutes: cal.overtimeMinutes,
      maintenanceMinutes: maintenance.calendarMaintenanceMinutes ?? 0, // 不维护排班表
      maintenanceHours: 0,
    },
    conclusion: "按班次算准但要维护排班表；按自然日算省事但跨零点必错。临时调班的班次两边都要单独标记。",
  };
}
