
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HOUR_MS, DAY_MS, zonedParts, calendarForLevel, isWorkday,
  workingElapsed, createCalendarStore,
} from '../src/calendar.mjs';

const UTC = 'UTC';
const cal5x8 = {
  id: 'cn-5x8', version: 1, timeZone: UTC,
  workdays: [1, 2, 3, 4, 5], workHours: [9, 18],
  holidays: ['2026-01-01'], extraWorkdays: ['2026-01-04'],
};
const cal24x7 = {
  id: 'global-24x7', version: 1, timeZone: UTC,
  workdays: [0, 1, 2, 3, 4, 5, 6], workHours: [0, 24],
  holidays: [], extraWorkdays: [],
};

test('7x24 日历工作时长等于墙钟时长', () => {
  assert.equal(workingElapsed(0, 10 * HOUR_MS, cal24x7), 10 * HOUR_MS);
});

test('5x8 只累计工作时段内的部分', () => {
  // 2026-01-05 周一 08:00 -> 12:00 UTC，工作窗 09:00-18:00，计 3 小时
  const start = Date.UTC(2026, 0, 5, 8);
  assert.equal(workingElapsed(start, start + 4 * HOUR_MS, cal5x8), 3 * HOUR_MS);
});

test('非工作日整天不计时', () => {
  // 2026-01-10 是周六
  const sat = Date.UTC(2026, 0, 10, 10);
  assert.equal(workingElapsed(sat, sat + 3 * HOUR_MS, cal5x8), 0);
});

test('法定节假日不计时，调休补班要计时', () => {
  const holiday = Date.UTC(2026, 0, 1, 10); // 元旦，周四
  assert.equal(isWorkday(zonedParts(holiday, UTC), cal5x8), false);
  assert.equal(workingElapsed(holiday, holiday + HOUR_MS, cal5x8), 0);
  const makeup = Date.UTC(2026, 0, 4, 10); // 周日但列为补班
  assert.equal(isWorkday(zonedParts(makeup, UTC), cal5x8), true);
  assert.equal(workingElapsed(makeup, makeup + HOUR_MS, cal5x8), HOUR_MS);
});

test('日历按服务等级绑定，未绑定拒绝', () => {
  const calendars = { 'cn-5x8': cal5x8, 'global-24x7': cal24x7 };
  const ok = calendarForLevel('P0', { calendars, levelCalendar: { P0: 'global-24x7', P2: 'cn-5x8' } });
  assert.equal(ok.ok, true);
  assert.equal(ok.calendar.id, 'global-24x7');
  assert.equal(calendarForLevel('P9', { calendars, levelCalendar: {} }).reason, 'calendar_not_bound');
});

test('时区跟客户走：洛杉矶当地工作窗按当地时间切片', () => {
  const la = {
    id: 'us-5x8', version: 1, timeZone: 'America/Los_Angeles',
    workdays: [1, 2, 3, 4, 5], workHours: [9, 18], holidays: [], extraWorkdays: [],
  };
  // 2026-07-01 18:00Z = 洛杉矶 11:00（GMT-7），到 20:00Z 当地 13:00，窗内 2 小时
  const start = Date.UTC(2026, 6, 1, 18);
  assert.equal(workingElapsed(start, start + 2 * HOUR_MS, la), 2 * HOUR_MS);
  // 当地 07:00-08:00 在工作窗之前，不计时
  const early = Date.UTC(2026, 6, 1, 14); // 14Z = 07:00 PDT
  assert.equal(workingElapsed(early, early + HOUR_MS, la), 0);
  const parts = zonedParts(start, 'America/Los_Angeles');
  assert.equal(parts.hour, 11);
  assert.equal(parts.weekday, 3);
});

test('夏令时切换日误差不超过两成', () => {
  const la = {
    id: 'us-5x8', version: 1, timeZone: 'America/Los_Angeles',
    workdays: [0, 1, 2, 3, 4, 5, 6], workHours: [0, 24], holidays: [], extraWorkdays: [],
  };
  // 2026-11-01 夏令时结束，当地一天实际 25 小时；名义 24h 与实测 25h 差 4%，在两成内
  const start = Date.UTC(2026, 10, 1, 7); // 洛杉矶 11/1 00:00 PDT
  const got = workingElapsed(start, start + DAY_MS, la);
  assert.ok(Math.abs(got - DAY_MS) / DAY_MS <= 0.2);
});

test('在线发布新版本，未到期工单读到新日历', async () => {
  let loadCount = 0;
  const store = createCalendarStore(async (id, version) => {
    loadCount += 1;
    return { ...cal5x8, id, version, holidays: version === 'latest' ? ['2026-02-16'] : [] };
  });
  const v1 = await store.get('cn-5x8', 1);
  assert.deepEqual(v1.holidays, []);
  store.publish('cn-5x8', { ...cal5x8, version: 2, holidays: ['2026-02-17'] });
  const latest = await store.get('cn-5x8', 'latest');
  assert.equal(latest.version, 2);
  assert.deepEqual(latest.holidays, ['2026-02-17']);
  // 旧版本仍可取，保证按版本回放
  assert.equal((await store.get('cn-5x8', 1)).version, 1);
  assert.equal(loadCount, 1); // 其余全走缓存
  assert.ok(store.stats.hits >= 2 && store.stats.misses === 1);
});
