
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  nextPeriod,
  periodEndForSeq,
  createSubscription,
  DAY_MS,
  CHANNEL_REDEBIT_WINDOW_MS,
  GRACE_PERIOD_MS,
} from '../src/subscribe.mjs';

const T0 = Date.UTC(2026, 0, 1); // 2026-01-01

test('策略常数：宽限期等于渠道补扣窗口 3 天', () => {
  assert.equal(DAY_MS, 86400000);
  assert.equal(CHANNEL_REDEBIT_WINDOW_MS, 3 * DAY_MS);
  assert.equal(GRACE_PERIOD_MS, 259200000);
  const s = createSubscription({ start: T0, cycle: 'month' });
  s.failPayment(T0);
  assert.equal(s.grants().length, 0);
});

test('periodEndForSeq 按周期序号确定性推进', () => {
  assert.equal(periodEndForSeq(T0, 'month', 1), nextPeriod(T0, 'month'));
  assert.equal(new Date(periodEndForSeq(T0, 'month', 2)).getUTCMonth(), 2); // 2026-03-01
  assert.equal(periodEndForSeq(T0, 'month', 4), Date.UTC(2026, 4, 1));      // 2026-05-01
  assert.equal(periodEndForSeq(T0, 'year', 2), Date.UTC(2028, 0, 1));
  assert.equal(periodEndForSeq(T0, 'week', 3) - T0, 21 * DAY_MS);
});

test('periodEndForSeq 拒绝非法序号与未知周期', () => {
  assert.equal(periodEndForSeq(T0, 'month', 0), null);
  assert.equal(periodEndForSeq(T0, 'month', 1.5), null);
  assert.equal(periodEndForSeq(T0, 'decade', 1), null);
});

test('修复事故：续费回调按周期序号把到期时间往后推', () => {
  const s = createSubscription({ start: T0, cycle: 'month' });
  assert.equal(s.periodEnd, Date.UTC(2026, 1, 1)); // 首期到期 2026-02-01
  const r = s.grant({ orderId: 'O1', periodSeq: 2 });
  assert.equal(r.ok, true);
  assert.equal(r.duplicated, false);
  assert.equal(s.periodEnd, Date.UTC(2026, 2, 1)); // 推到 2026-03-01
  assert.equal(s.state, 'active');
});

test('同一订单号+周期序号重复授予只生效一次，到期时间不变', () => {
  const s = createSubscription({ start: T0, cycle: 'month' });
  s.grant({ orderId: 'O1', periodSeq: 2 });
  const end = s.periodEnd;
  const again = s.grant({ orderId: 'O1', periodSeq: 2 });
  assert.equal(again.duplicated, true);
  assert.equal(s.periodEnd, end);
  assert.equal(s.grants().length, 1);
  // 第三次重放仍然同样的到期时间
  assert.equal(s.grant({ orderId: 'O1', periodSeq: 2 }).periodEnd, end);
});

test('整批序号乱序授予结果与顺序无关', () => {
  const ordered = createSubscription({ start: T0, cycle: 'month' });
  for (const seq of [2, 3, 4]) ordered.grant({ orderId: `O${seq}`, periodSeq: seq });

  const shuffled = createSubscription({ start: T0, cycle: 'month' });
  for (const seq of [4, 2, 3]) shuffled.grant({ orderId: `O${seq}`, periodSeq: seq });

  assert.equal(shuffled.periodEnd, ordered.periodEnd);
  assert.equal(shuffled.periodEnd, Date.UTC(2026, 4, 1));
});

test('重复整批重放两份全新订阅得到相同到期时间', () => {
  const batch = [
    { orderId: 'A', periodSeq: 2 },
    { orderId: 'B', periodSeq: 3 },
    { orderId: 'A', periodSeq: 2 }, // 批内重试
  ];
  const run = () => {
    const s = createSubscription({ start: T0, cycle: 'month' });
    for (const cb of batch) s.grant(cb);
    return s.periodEnd;
  };
  assert.equal(run(), run());
  assert.equal(run(), Date.UTC(2026, 3, 1)); // seq3 -> 2026-04-01
});

test('宽限期内收到成功续费恢复 active 并延期', () => {
  const s = createSubscription({ start: T0, cycle: 'month' });
  s.failPayment(T0 + DAY_MS);
  assert.equal(s.state, 'grace');
  const r = s.grant({ orderId: 'O9', periodSeq: 2 });
  assert.equal(r.ok, true);
  assert.equal(s.state, 'active');
  assert.equal(s.periodEnd, Date.UTC(2026, 2, 1));
});

test('已失效订阅拒绝授予（交给赢回流程，不假装延期）', () => {
  const s = createSubscription({ start: T0, cycle: 'month', graceMs: DAY_MS });
  s.failPayment(T0);
  s.check(s.periodEnd + 2 * DAY_MS);
  assert.equal(s.state, 'expired');
  const r = s.grant({ orderId: 'O1', periodSeq: 2 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'expired_not_renewable');
});

test('快照恢复可回滚授予', () => {
  const s = createSubscription({ start: T0, cycle: 'month' });
  const snap = s.snapshot();
  s.grant({ orderId: 'O1', periodSeq: 2 });
  assert.notEqual(s.periodEnd, snap.periodEnd);
  s.restore(snap);
  assert.equal(s.periodEnd, Date.UTC(2026, 1, 1));
  assert.equal(s.grants().length, 0);
  // 回滚后同一键可以重新授予
  assert.equal(s.grant({ orderId: 'O1', periodSeq: 2 }).ok, true);
});
