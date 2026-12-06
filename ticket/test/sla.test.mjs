
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  remainingMs, deadlineAtCreation, closeManually, slaState,
  compareStrategies, chooseStrategy, assertAllDayCalendar,
} from '../src/sla.mjs';
import { autoCloseAt } from '../src/activity.mjs';
import { HOUR_MS } from '../src/calendar.mjs';

const H = HOUR_MS;
const cal5x8 = {
  id: 'cn-5x8', version: 1, timeZone: 'UTC',
  workdays: [1, 2, 3, 4, 5], workHours: [9, 18],
  holidays: [], extraWorkdays: [],
};
const cal24x7 = {
  id: 'global-24x7', version: 1, timeZone: 'UTC',
  workdays: [0, 1, 2, 3, 4, 5, 6], workHours: [0, 24],
  holidays: [], extraWorkdays: [],
};

test('全天候客户：剩余时间按墙钟扣减，不被 5x8 日历凭空延长', () => {
  const t = { createdAt: Date.UTC(2026, 0, 5, 10) }; // 周一
  const now = t.createdAt + H;
  assert.equal(remainingMs(t, now, cal24x7, { targetMs: 4 * H }), 3 * H);
  assert.equal(assertAllDayCalendar(cal24x7).ok, true);
});

test('5x8 客户：非工作时段不消耗 SLA 预算', () => {
  const t = { createdAt: Date.UTC(2026, 0, 5, 17) }; // 周一 17:00
  const at18 = t.createdAt + H; // 18:00，工作窗结束，只烧掉 1h
  assert.equal(remainingMs(t, at18, cal5x8, { targetMs: 4 * H }), 3 * H);
  const at20 = t.createdAt + 3 * H; // 20:00，窗外两小时不计时
  assert.equal(remainingMs(t, at20, cal5x8, { targetMs: 4 * H }), 3 * H);
});

test('手动关闭同时终止计时，之后查询剩余时间冻结', () => {
  const t = { createdAt: Date.UTC(2026, 0, 5, 17) };
  const closing = closeManually(t, t.createdAt + H);
  assert.equal(closing.ok, true);
  assert.equal(closing.timerStopped, true);
  t.closedAt = closing.closedAt;
  const nextDay = t.createdAt + 15 * H;
  const state = slaState(t, nextDay, cal5x8, { targetMs: 4 * H });
  assert.equal(state.timerStopped, true);
  assert.equal(state.remainingMs, 3 * H);
  assert.equal(state.breached, false);
  assert.equal(state.frozenAt, t.closedAt);
});

test('重复手动关闭幂等，不覆盖首次关闭时刻', () => {
  const t = { createdAt: 0, closedAt: 5000 };
  const r = closeManually(t, 9000);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'already_closed');
  assert.equal(r.closedAt, 5000);
});

test('未手动关闭的工单超时会被如实标记', () => {
  const t = { createdAt: Date.UTC(2026, 0, 5, 10) };
  const now = t.createdAt + 5 * H; // 工作窗内烧掉 5h，目标 4h
  const state = slaState(t, now, cal5x8, { targetMs: 4 * H });
  assert.equal(state.breached, true);
  assert.equal(state.remainingMs, 0);
});

test('日历在线更新后，在途工单按新日历算剩余时间', () => {
  const t = { createdAt: Date.UTC(2026, 0, 1, 10) }; // 周四 10:00
  const fri = Date.UTC(2026, 0, 2, 12); // 周五 12:00
  const oldCal = cal5x8; // 周五是工作日
  const newCal = { ...cal5x8, version: 2, holidays: ['2026-01-02'] }; // 周五改节假日
  const before = remainingMs(t, fri, oldCal, { targetMs: 24 * H });
  const after = remainingMs(t, fri, newCal, { targetMs: 24 * H });
  assert.ok(after > before); // 节假日不再烧预算，剩余时间变多
});

test('创建时算到期时刻：工作预算跨天顺延到下一个工作窗', () => {
  const t = { createdAt: Date.UTC(2026, 0, 5, 9) }; // 周一 09:00
  const d = deadlineAtCreation(t, cal5x8, { targetMs: 24 * H });
  // 周一窗 9h + 周二窗 9h + 周三窗 6h -> 周三 15:00
  assert.equal(d, Date.UTC(2026, 0, 7, 15));
});

test('两条算路按查询开销与日历适应性对照，默认选实时算路', () => {
  const rows = compareStrategies();
  assert.equal(rows.length, 2);
  assert.equal(rows.find((r) => r.strategy === 'realtime').adaptsToCalendarChange, true);
  assert.equal(rows.find((r) => r.strategy === 'deadline_at_creation').adaptsToCalendarChange, false);
  assert.equal(chooseStrategy().strategy, 'realtime');
});

test('综合重放：年框工单的关闭时刻与 SLA 结果两次重放一致', () => {
  const H24 = 24 * H;
  const ticket = {
    createdAt: Date.UTC(2026, 2, 2, 10),
    events: [
      { type: 'reply', at: Date.UTC(2026, 2, 3, 12) },
      { type: 'attachment', at: Date.UTC(2026, 2, 4, 9) },
    ],
  };
  const idleMs = 72 * H;
  const c1 = autoCloseAt(ticket, { idleMs });
  const c2 = autoCloseAt({ ...ticket, events: [...ticket.events].reverse() }, { idleMs });
  assert.equal(c1, c2);

  const check = Date.UTC(2026, 2, 3, 14);
  const run = () => {
    const left = remainingMs(ticket, check, cal24x7, { targetMs: 4 * H });
    const closeAt = autoCloseAt(ticket, { idleMs });
    return { left, closeAt };
  };
  assert.deepEqual(run(), run());
  // 全天候 4h 承诺：周四 10:00 到周五 14:00 已耗 28h，必超时
  assert.equal(run().left, 0);
  // 关闭时刻 = 最后活动（3/4 09:00）+ 72h
  assert.equal(c1, Date.UTC(2026, 2, 4, 9) + 3 * H24);
});

test('三项关键计算的偏差都在两成以内', () => {
  const t = { createdAt: Date.UTC(2026, 0, 5, 9) };
  const target = 9 * H;
  const tolerance = 0.2;
  // 1) 最后活动驱动的静默时长
  const idle = 72 * H;
  const withReply = { ...t, events: [{ type: 'reply', at: t.createdAt + H }] };
  const closeAt = autoCloseAt(withReply, { idleMs: idle });
  assert.ok(Math.abs((closeAt - (t.createdAt + H)) - idle) / idle <= tolerance);
  // 2) 日历工作时长：整工作窗 9h 名义值
  const left = remainingMs(t, t.createdAt + 9 * H, cal5x8, { targetMs: target });
  assert.ok(Math.abs(left - 0) / target <= tolerance);
  // 3) 手动关闭后冻结值不漂移
  const closed = { ...t, closedAt: t.createdAt + H };
  const frozen = slaState(closed, t.createdAt + 48 * H, cal5x8, { targetMs: target }).remainingMs;
  assert.ok(Math.abs(frozen - 8 * H) / target <= tolerance);
});
