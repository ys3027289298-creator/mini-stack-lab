
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  dateKey,
  addDateKey,
  dayStartMs,
  splitAtMidnight,
  shiftOccurrence,
  makeupWindow,
  makeupDateAllowed,
  requestMakeup,
  commuteTolerance,
  toleranceProfile,
  overlapRatio,
  attributeSpan,
  groupSessions,
  calendarCut,
  shiftCut,
  reconcileMonth,
  monthlySummary,
  multiplierForOccurrence,
  overtimePay,
  compareCaliberApproaches,
  MINUTE_MS,
} from '../src/attendance.mjs';
import { buildHeadlineMonth, HEADLINE } from '../src/headline.mjs';

const TZ = 480; // 东八区

// 2026-11-10 20:00 当地时间 = 2026-11-10 12:00 UTC
const nightStart = dayStartMs('2026-11-10', TZ) + 20 * 60 * MINUTE_MS;
const nightEnd = dayStartMs('2026-11-11', TZ) + 8 * 60 * MINUTE_MS; // 次日 08:00
const nightShift = { id: 'night-2008', name: '夜班 20-08', start: 1200, end: 480, kind: 'night' };

test('日期键按厂区时区切分，UTC 午后算当地当天', () => {
  assert.equal(dateKey(Date.UTC(2026, 10, 10, 12), TZ), '2026-11-10'); // UTC12 = 北京20
  assert.equal(dateKey(Date.UTC(2026, 10, 10, 16), TZ), '2026-11-11'); // UTC16 = 北京次日00
  assert.equal(addDateKey('2026-11-30', 1), '2026-12-01');
});

test('跨零点区间在午夜被切成 240+480 分钟两片', () => {
  const pieces = splitAtMidnight(nightStart, nightEnd, TZ);
  assert.equal(pieces.length, 2);
  assert.equal(pieces[0].date, '2026-11-10');
  assert.equal(pieces[0].minutes, 240);
  assert.equal(pieces[1].date, '2026-11-11');
  assert.equal(pieces[1].minutes, 480);
});

test('班次实例把跨零点班次建成一个完整区间', () => {
  const occ = shiftOccurrence(nightShift, '2026-11-10', { tzMin: TZ });
  assert.equal(occ.crossesMidnight, true);
  assert.equal(occ.date, '2026-11-10');
  assert.equal(occ.endDate, '2026-11-11');
  assert.equal((occ.endAt - occ.startAt) / MINUTE_MS, 720);
});

test('白班不跨零点', () => {
  const occ = shiftOccurrence({ id: 'd', start: 480, end: 1080 }, '2026-11-10', { tzMin: TZ });
  assert.equal(occ.crossesMidnight, false);
  assert.equal(occ.endDate, '2026-11-10');
});

test('补卡范围由班次定义算出，覆盖班次经过的两个日期', () => {
  const win = makeupWindow(shiftOccurrence(nightShift, '2026-11-10', { tzMin: TZ }));
  assert.deepEqual(win.dates, ['2026-11-10', '2026-11-11']);
  assert.equal(win.from, '2026-11-10');
  assert.equal(win.to, '2026-11-11');
  assert.equal(makeupDateAllowed(win, '2026-11-11'), true); // 下班卡当天早上
  assert.equal(makeupDateAllowed(win, '2026-11-12'), false);
});

test('夜班次日早上的补卡申请通过，超出范围被拒', () => {
  const occ = shiftOccurrence(nightShift, '2026-11-10', { tzMin: TZ });
  const ok = requestMakeup({ used: 1, max: 3, occurrence: occ, date: '2026-11-11' });
  assert.equal(ok.allowed, true);
  assert.equal(ok.left, 2);
  const bad = requestMakeup({ used: 1, max: 3, occurrence: occ, date: '2026-11-12' });
  assert.equal(bad.allowed, false);
  assert.equal(bad.reason, 'date_out_of_range');
  assert.deepEqual(bad.window.dates, ['2026-11-10', '2026-11-11']);
});

test('补卡额度优先于日期范围，超额度仍是 over_limit', () => {
  const occ = shiftOccurrence(nightShift, '2026-11-10', { tzMin: TZ });
  const r = requestMakeup({ used: 3, max: 3, occurrence: occ, date: '2026-11-11' });
  assert.equal(r.allowed, false);
  assert.equal(r.reason, 'over_limit');
});

test('容差宽度取通勤分布的高分位并受上下限约束', () => {
  const samples = [5, 6, 7, 8, 9, 10, 11, 12, 14, 15, 18, 20, 22, 25, 30];
  assert.equal(commuteTolerance(samples, { quantile: 0.9 }), 25);
  assert.equal(commuteTolerance([1, 2], { min: 5 }), 5);
  assert.equal(commuteTolerance([500], { max: 120 }), 120);
  assert.equal(commuteTolerance([]), 5);
});

test('早班晚班容差剖面分开配', () => {
  const morning = toleranceProfile({ arrival: [10, 20, 30], departure: [5, 8] });
  const evening = toleranceProfile({ arrival: [40, 60], departure: [30, 90] });
  assert.equal(morning.beforeStart, 30); // p90 最近秩：3 个样本取第 3 个
  assert.equal(morning.afterEnd, 8);
  assert.equal(evening.beforeStart, 60);
  assert.equal(evening.afterEnd, 90);
});

test('重叠占比超过一半才归属', () => {
  const interval = { startAt: 0, endAt: 100 * MINUTE_MS };
  assert.equal(overlapRatio({ startAt: 0, endAt: 100 * MINUTE_MS }, interval), 1);
  // 60 分钟落在 A 区间（0-100），另外 40 分钟在 B（100-200）
  const span = { startAt: 0, endAt: 100 * MINUTE_MS };
  const r = attributeSpan(span, [
    { id: 'A', startAt: 0, endAt: 100 * MINUTE_MS },
    { id: 'B', startAt: 100 * MINUTE_MS, endAt: 200 * MINUTE_MS },
  ]);
  assert.equal(r.status, 'assigned');
  assert.equal(r.occurrenceId, 'A');
  // 构造 60/40：span 0-100，A 区间 0-60
  const r2 = attributeSpan(
    { startAt: 0, endAt: 100 * MINUTE_MS },
    [{ id: 'A', startAt: 0, endAt: 60 * MINUTE_MS }, { id: 'B', startAt: 60 * MINUTE_MS, endAt: 200 * MINUTE_MS }],
  );
  assert.equal(r2.status, 'assigned');
  assert.equal(r2.occurrenceId, 'A');
  assert.ok(r2.ratio > 0.5);
});

test('刚好一半不归属（严格超过一半）', () => {
  const r = attributeSpan(
    { startAt: 0, endAt: 100 * MINUTE_MS },
    [{ id: 'A', startAt: 0, endAt: 50 * MINUTE_MS }, { id: 'B', startAt: 50 * MINUTE_MS, endAt: 150 * MINUTE_MS }],
  );
  assert.equal(r.status, 'unassigned');
  assert.equal(r.occurrenceId, null);
});

test('完全不重叠返回 unassigned', () => {
  const r = attributeSpan(
    { startAt: 0, endAt: 60 * MINUTE_MS },
    [{ id: 'A', startAt: 1000 * MINUTE_MS, endAt: 1100 * MINUTE_MS }],
  );
  assert.equal(r.status, 'unassigned');
});

test('按 sessionId 分组打卡', () => {
  const records = [
    { workerId: 'W1', at: 1000, type: 'in', sessionId: 'S1' },
    { workerId: 'W1', at: 2000, type: 'out', sessionId: 'S1' },
    { workerId: 'W1', at: 3000, type: 'in', sessionId: 'S2' },
    { workerId: 'W1', at: 4000, type: 'out', sessionId: 'S2' },
  ];
  const ss = groupSessions(records);
  assert.equal(ss.length, 2);
  assert.equal(ss[0].id, 'S1');
  assert.equal(ss[0].startAt, 1000);
  assert.equal(ss[0].endAt, 2000);
  assert.equal(ss[0].complete, true);
});

test('无 sessionId 时按 in -cluster 配对，组内取最早 in 最晚 out', () => {
  const base = dayStartMs('2026-11-10', TZ);
  const H = 3600000;
  const records = [
    { workerId: 'W1', at: base + 9 * H, type: 'in' },
    { workerId: 'W1', at: base + 9 * H + 5 * 60000, type: 'in' }, // 开班重复打卡
    { workerId: 'W1', at: base + 17 * H + 30 * 60000, type: 'out' },
    { workerId: 'W1', at: base + 18 * H, type: 'out' }, // 多次 out 取最晚
    // 12 小时后第二个班次（跨零点到次日 06:00）
    { workerId: 'W1', at: base + 21 * H, type: 'in' },
    { workerId: 'W1', at: base + 30 * H, type: 'out' },
  ];
  const ss = groupSessions(records);
  assert.equal(ss.length, 2);
  assert.equal(ss[0].startAt, base + 9 * H);
  assert.equal(ss[0].endAt, base + 18 * H);
  assert.equal(ss[0].complete, true);
  assert.equal(ss[1].startAt, base + 21 * H);
  assert.equal(ss[1].endAt, base + 30 * H);
  assert.equal(splitAtMidnight(ss[1].startAt, ss[1].endAt, TZ).length, 2); // 21:00→次日06:00 跨零点
});

test('自然日口径把夜班两片分别计 OT，班次口径整班计 OT', () => {
  const sessions = [{ id: 'N1', workerId: 'W1', startAt: nightStart, endAt: nightEnd }];
  const cal = calendarCut(sessions, { tzMin: TZ, standardMinutes: 480 });
  const shf = shiftCut(sessions, { tzMin: TZ, standardMinutes: 480 });
  // 240 与 480 两片都不超 8h → 自然日 OT = 0
  assert.equal(cal.overtimeMinutes, 0);
  // 整班 720 分钟 → OT 240
  assert.equal(shf.overtimeMinutes, 240);
  assert.equal(shf.items[0].crossesMidnight, true);
});

test('日班两种口径一致', () => {
  const start = dayStartMs('2026-11-10', TZ) + 8 * 3600000;
  const end = dayStartMs('2026-11-10', TZ) + 20 * 3600000; // 08-20, 12h
  const sessions = [{ id: 'D1', startAt: start, endAt: end }];
  assert.equal(calendarCut(sessions, { standardMinutes: 480 }).overtimeMinutes, 240);
  assert.equal(shiftCut(sessions, { standardMinutes: 480 }).overtimeMinutes, 240);
});

// ---- 事故标准用例：1842 / 2631 / 789 ---------------------------------------

test('标准用例：读排班表后两个口径对上 1842 / 2631 / 789', () => {
  const c = buildHeadlineMonth();
  const r = reconcileMonth({
    records: c.records,
    occurrences: c.occurrences,
    config: { month: HEADLINE.month, tzMin: c.tzMin, standardMinutes: c.standardMinutes },
  });
  assert.equal(r.calendar.overtimeHours, HEADLINE.expected.calendarHours);
  assert.equal(r.shift.overtimeHours, HEADLINE.expected.shiftHours);
  assert.equal(r.delta.hours, HEADLINE.expected.deltaHours);
  assert.ok(Math.abs(r.delta.pctOfShift - 789 / 2631) < 1e-4); // 接近三成
  assert.equal(r.balances, true);
  assert.equal(r.strandedCrossMidnightMinutes, 789 * 60);
  assert.equal(r.flags.length, 0); // 全部干净归属、无缺卡、无调班
  assert.equal(r.sessionCount, 639);
  assert.ok(r.rows.every((x) => x.attributionStatus === 'assigned' && x.ratio === 1));
});

test('标准用例的差额全部来自跨零点夜班，白班零切损', () => {
  const c = buildHeadlineMonth();
  const r = reconcileMonth({ records: c.records, occurrences: c.occurrences, config: { tzMin: TZ } });
  const dayRows = r.rows.filter((x) => !x.crossesMidnight);
  const nightRows = r.rows.filter((x) => x.crossesMidnight);
  assert.equal(dayRows.reduce((a, x) => a + x.strandedMinutes, 0), 0);
  assert.equal(nightRows.length, 198);
  assert.equal(nightRows.reduce((a, x) => a + x.strandedMinutes, 0), 789 * 60);
});

test('对账恒等式：任意数据下 差额 = 各班切损之和', () => {
  const start = dayStartMs('2026-11-10', TZ);
  const sessions = [
    { id: 'a', startAt: start + 8 * 3600000, endAt: start + 22 * 3600000 }, // 日班 14h OT360
    { id: 'b', startAt: start + 20 * 3600000, endAt: start + 32 * 3600000 }, // 夜班 20-次日08
    { id: 'c', startAt: start + 21 * 3600000, endAt: start + 31 * 3600000 }, // 21-次日07
  ];
  const occs = sessions.map((s, i) => ({
    id: `o${i}`, startAt: s.startAt, endAt: s.endAt, date: '2026-11-10', crossesMidnight: i > 0,
  }));
  const r = reconcileMonth({ sessions, occurrences: occs, config: { tzMin: TZ } });
  assert.equal(r.balances, true);
  assert.equal(r.delta.minutes, r.strandedCrossMidnightMinutes);
});

// ---- 节假日配置 -------------------------------------------------------------

test('跨节假日边界的夜班按班次起始日算倍数（默认配置）', () => {
  const occ = shiftOccurrence(nightShift, '2026-10-01', { tzMin: TZ }); // 国庆 20:00 -> 10-02 08:00
  const cfg = { holidays: ['2026-10-01'], holidayBasis: 'shift_start' };
  const m = multiplierForOccurrence(occ, cfg);
  assert.equal(m.basisDate, '2026-10-01');
  assert.equal(m.kind, 'statutoryHoliday');
  assert.equal(m.multiplier, 3);
  // 4 小时加班 × 100 元/h × 3 倍 = 1200
  assert.equal(overtimePay(240, 100, m.multiplier), 1200);
});

test('配置切换为按班次结束日时倍数随之改变', () => {
  const occ = shiftOccurrence(nightShift, '2026-10-01', { tzMin: TZ });
  const m = multiplierForOccurrence(occ, { holidays: ['2026-10-01'], holidayBasis: 'shift_end' });
  assert.equal(m.basisDate, '2026-10-02');
  assert.equal(m.kind, 'workday'); // 10-02 不在节假日清单、非周末
  assert.equal(m.multiplier, 1.5);
  assert.equal(overtimePay(240, 100, m.multiplier), 600);
});

test('reconcile 输出节假日加班拆分', () => {
  const occ = shiftOccurrence(nightShift, '2026-10-01', { tzMin: TZ, workerId: 'H1' });
  const records = [
    { workerId: 'H1', at: occ.startAt, type: 'in', sessionId: 'H1-S1' },
    { workerId: 'H1', at: occ.endAt, type: 'out', sessionId: 'H1-S1' },
  ];
  const r = reconcileMonth({
    records,
    occurrences: [occ],
    config: { tzMin: TZ, holidays: ['2026-10-01'], holidayBasis: 'shift_start' },
  });
  assert.equal(r.holiday.totalsMinutes.statutoryHoliday, 240);
  assert.equal(r.holiday.rows[0].multiplier, 3);
});

// ---- 临时调班标记 ------------------------------------------------------------

test('临时调班被单独标出，相关班次归属失效', () => {
  const occ = shiftOccurrence(nightShift, '2026-11-15', { tzMin: TZ, workerId: 'D1' });
  const records = [
    { workerId: 'D1', at: occ.startAt, type: 'in', sessionId: 'D1-S1' },
    { workerId: 'D1', at: occ.endAt, type: 'out', sessionId: 'D1-S1' },
  ];
  const r = reconcileMonth({
    records,
    occurrences: [occ],
    changes: [{ workerId: 'D1', date: '2026-11-15', shiftId: 'night-2008', reason: '临时调接白班' }],
    config: { tzMin: TZ },
  });
  const types = r.flags.map((f) => f.type);
  assert.ok(types.includes('temporary_change'));
  assert.ok(types.includes('drift_invalid'));
  assert.equal(r.flaggedSessionCount, 1);
  // 有效口径剔除被标记班次后为 0
  assert.equal(r.shift.validOvertimeMinutes, 0);
  // 总量仍保留（不静默丢数），但可单独复核
  assert.equal(r.shift.overtimeMinutes, 240);
});

test('缺卡场次进入 missing_punch 标记', () => {
  const occ = shiftOccurrence(nightShift, '2026-11-16', { tzMin: TZ, workerId: 'M1' });
  const records = [{ workerId: 'M1', at: occ.startAt, type: 'in', sessionId: 'M1-S1' }];
  const r = reconcileMonth({ records, occurrences: [occ], config: { tzMin: TZ } });
  assert.ok(r.flags.some((f) => f.type === 'missing_punch'));
});

// ---- 两方案对比 --------------------------------------------------------------

test('两种方案各算准确率与维护成本：自然日 OT 准确率 = 1842/2631', () => {
  const c = buildHeadlineMonth();
  const sessions = groupSessions(c.records);
  const cmp = compareCaliberApproaches({
    sessions,
    occurrences: c.occurrences,
    truth: c.truth,
    config: { tzMin: TZ, standardMinutes: 480 },
    maintenance: { changeCount: 0 },
  });
  assert.equal(cmp.byShift.attributionAccuracy, 1);
  assert.equal(cmp.byShift.overtimeAccuracy, 1);
  assert.ok(Math.abs(cmp.byCalendarDay.overtimeAccuracy - 1842 / 2631) < 1e-6);
  assert.equal(cmp.byCalendarDay.maintenanceMinutes, 0);
  assert.ok(cmp.byShift.maintenanceMinutes > 0);
  // 639 个班次实例 + 7 个班次模板 × 10 分钟 = 709 分钟
  assert.equal(cmp.byShift.maintenanceDrivers.occurrences, 639);
  assert.equal(cmp.byShift.maintenanceDrivers.shiftDefinitions, 7);
  assert.equal(cmp.byShift.maintenanceMinutes, 7 * 10 + 639 * 1);
});

test('服务端按月汇总入口固定班次口径并带交叉核对', () => {
  const c = buildHeadlineMonth();
  const m = monthlySummary({
    records: c.records,
    occurrences: c.occurrences,
    config: { month: HEADLINE.month, tzMin: TZ, standardMinutes: 480 },
  });
  assert.equal(m.endpoint, 'attendance/monthly');
  assert.equal(m.caliber, 'shift-based-v1');
  assert.equal(m.crossCheck.shiftHours, 2631);
  assert.equal(m.crossCheck.calendarHours, 1842);
  assert.equal(m.crossCheck.deltaHours, 789);
  assert.equal(m.crossCheck.balanced, true);
  assert.match(m.serverTime, /^\d{4}-\d{2}-\d{2}T/);
});
