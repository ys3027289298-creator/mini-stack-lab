// 事故复盘标准用例：按月末对账的真实数字重建的同一批打卡。
//
// 构成（所有数字都由 attendance.mjs 的同一套算式从打卡时间算出）：
//   - 441 个不跨零点的白班/晚班场次，加班合计 1842 小时。
//     这部分在自然日切和班次切下完全一致，就是考勤表上的 1,842。
//   - 197 个标准夜班 20:00→次日08:00（每班 12h，按 8h 标准每班加班 4h）
//     + 1 个夜班 22:00→次日07:00（加班 1h），合计 789 小时。
//     这些班次被午夜切成两片（240min+480min、120min+420min），
//     每片单独都不超过 8h，自然日口径认不出加班；班次口径下全部成立——
//     这正是被切掉的 789 小时，也是主任台账的 2,631 = 1,842 + 789。

import { MINUTE_MS, shiftOccurrence } from "./attendance.mjs";

export const HEADLINE = Object.freeze({
  month: "2026-11",
  tzMin: 480, // 厂区在东八区，时间以服务端为准
  standardMinutes: 8 * 60,
  expected: {
    calendarHours: 1842, // 考勤表（自然日切）
    shiftHours: 2631, // 车间主任台账（班次切）
    deltaHours: 789, // 被午夜边界切掉的部分
  },
});

// 不跨天班次：[id, 名称, 开班分钟, 收班分钟（当天）, 场次数]
// 每班加班 = 工时 - 480：2h/3h/4h/5h/6h
const DAY_SHIFTS = [
  { id: "day-0818", name: "白班 08:00-18:00", start: 480, end: 1080, kind: "day", count: 61 },
  { id: "day-0819", name: "白班 08:00-19:00", start: 480, end: 1140, kind: "day", count: 80 },
  { id: "day-0820", name: "白班 08:00-20:00", start: 480, end: 1200, kind: "day", count: 100 },
  { id: "day-0821", name: "白班 08:00-21:00", start: 480, end: 1260, kind: "day", count: 120 },
  { id: "day-0822", name: "白班 08:00-22:00", start: 480, end: 1320, kind: "day", count: 80 },
];

// 跨零点夜班：end <= start；切分后两片都 ≤ 480min，自然日口径加班为 0
const NIGHT_SHIFTS = [
  { id: "night-2008", name: "夜班 20:00-次日08:00", start: 1200, end: 480, kind: "night", count: 197 },
  { id: "night-2207", name: "夜班 22:00-次日07:00", start: 1320, end: 420, kind: "night", count: 1 },
];

export function buildHeadlineMonth() {
  const { tzMin, standardMinutes } = HEADLINE;
  const records = [];
  const occurrences = [];
  const truth = [];
  let i = 0;

  for (const def of [...DAY_SHIFTS, ...NIGHT_SHIFTS]) {
    for (let k = 0; k < def.count; k++) {
      // 30 天轮转；每 30 个连续实例分配给同一个工人，保证同一工人每天至多一个班次
      const date = `2026-11-${String((i % 30) + 1).padStart(2, "0")}`;
      const workerId = `W${String(Math.floor(i / 30) % 30 + 1).padStart(2, "0")}`;
      const sessionId = `S${String(i + 1).padStart(4, "0")}`;
      const occ = shiftOccurrence(
        { ...def, workerId, occurrenceId: `${sessionId}@${workerId}` },
        date,
        { tzMin },
      );
      occurrences.push(occ);
      // 终端只负责上传打卡，时间以服务端为准；这里用服务端时间戳
      records.push({ workerId, at: occ.startAt, type: "in", sessionId });
      records.push({ workerId, at: occ.endAt, type: "out", sessionId });
      const workedMinutes = (occ.endAt - occ.startAt) / MINUTE_MS;
      truth.push({
        sessionId,
        occurrenceId: occ.id,
        overtimeMinutes: Math.max(0, workedMinutes - standardMinutes),
      });
      i++;
    }
  }

  return {
    month: HEADLINE.month,
    tzMin,
    standardMinutes,
    expected: { ...HEADLINE.expected },
    records,
    occurrences,
    truth,
    shiftSpec: { day: DAY_SHIFTS, night: NIGHT_SHIFTS },
  };
}
