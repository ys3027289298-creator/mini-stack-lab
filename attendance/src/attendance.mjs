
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
