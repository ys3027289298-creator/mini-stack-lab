
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { day, makeup, isNightShift, summary } from '../src/attendance.mjs';

const shift = { start: 540, end: 1080 };
const at = (h, m = 0) => (h * 60 + m) * 60000;
test('正常打卡', () => {
  const r = day([{ at: at(9), type: 'in' }, { at: at(18), type: 'out' }], shift);
  assert.equal(r.checkIn, 540);
});
test('迟到分钟数', () => {
  const r = day([{ at: at(9, 10), type: 'in' }, { at: at(18), type: 'out' }], shift);
  assert.equal(r.lateMinutes, 10);
});
test('早退分钟数', () => {
  const r = day([{ at: at(9), type: 'in' }, { at: at(17, 30), type: 'out' }], shift);
  assert.equal(r.earlyMinutes, 30);
});
test('多次打卡取最早和最晚', () => {
  const r = day([{ at: at(9), type: 'in' }, { at: at(9, 5), type: 'in' },
    { at: at(18), type: 'out' }, { at: at(17), type: 'out' }], shift);
  assert.equal(r.checkIn, 540);
  assert.equal(r.checkOut, 1080);
});
test('没有打卡记录返回 null', () => {
  assert.equal(day([], shift).checkIn, null);
});
test('补卡在额度内', () => {
  assert.equal(makeup(1).allowed, true);
});
test('补卡超额度被拒', () => {
  assert.equal(makeup(3).reason, 'over_limit');
});
test('补卡剩余次数', () => {
  assert.equal(makeup(1, { max: 3 }).left, 2);
});
test('夜班判定', () => {
  assert.equal(isNightShift({ start: 1320, end: 360 }), true);
});
test('白班不算夜班', () => {
  assert.equal(isNightShift({ start: 540, end: 1080 }), false);
});
test('汇总缺卡', () => {
  assert.equal(summary([{ checkIn: null, checkOut: null }]).missing, 1);
});
test('汇总正常', () => {
  assert.equal(summary([{ checkIn: 540, checkOut: 1080, lateMinutes: 0, earlyMinutes: 0 }]).normal, 1);
});
