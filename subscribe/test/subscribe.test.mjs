
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextPeriod, createSubscription } from '../src/subscribe.mjs';

const DAY = 86400000;
const T0 = Date.UTC(2026, 0, 1);

test('按月推进', () => {
  const r = nextPeriod(T0, 'month');
  assert.equal(new Date(r).getUTCMonth(), 1);
});
test('按年推进', () => {
  const r = nextPeriod(T0, 'year');
  assert.equal(new Date(r).getUTCFullYear(), 2027);
});
test('按周推进', () => {
  assert.equal(nextPeriod(T0, 'week') - T0, 7 * DAY);
});
test('未知周期返回 null', () => {
  assert.equal(nextPeriod(T0, 'decade'), null);
});

test('初始 active', () => {
  assert.equal(createSubscription({ start: T0, cycle: 'month' }).state, 'active');
});
test('续费推进周期', () => {
  const s = createSubscription({ start: T0, cycle: 'month' });
  const before = s.periodEnd;
  s.renew(T0);
  assert.ok(s.periodEnd > before);
});
test('续费失败进宽限', () => {
  const s = createSubscription({ start: T0, cycle: 'month' });
  assert.equal(s.failPayment(T0 + DAY).ok, true);
  assert.equal(s.state, 'grace');
});
test('宽限期内仍可用', () => {
  const s = createSubscription({ start: T0, cycle: 'month' });
  s.failPayment(T0);
  assert.notEqual(s.check(s.periodEnd + DAY), 'expired');
});
test('超过宽限失效', () => {
  const s = createSubscription({ start: T0, cycle: 'month', graceMs: DAY });
  s.failPayment(T0);
  assert.equal(s.check(s.periodEnd + 2 * DAY), 'expired');
});
test('宽限期内续费恢复', () => {
  const s = createSubscription({ start: T0, cycle: 'month' });
  s.failPayment(T0);
  assert.equal(s.renew(T0).ok, true);
  assert.equal(s.state, 'active');
});
test('失效后不能续费', () => {
  const s = createSubscription({ start: T0, cycle: 'month', graceMs: DAY });
  s.failPayment(T0);
  s.check(s.periodEnd + 2 * DAY);
  assert.equal(s.renew(T0).reason, 'not_renewable');
});
test('退款折算比例在 0..1', () => {
  const s = createSubscription({ start: T0, cycle: 'month' });
  const r = s.refund(s.periodEnd - 10 * DAY);
  assert.ok(r.ratio >= 0 && r.ratio <= 1);
});
test('到期后退款比例为 0', () => {
  const s = createSubscription({ start: T0, cycle: 'month' });
  assert.equal(s.refund(s.periodEnd + DAY).ratio, 0);
});
