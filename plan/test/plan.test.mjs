
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prorate, effectiveAt, trialCharge, conflict } from '../src/plan.mjs';

const cycle = { start: 0, end: 100, now: 50 };
test('按剩余比例折算', () => {
  assert.equal(prorate(100, 200, cycle).ratio, 0.5);
});
test('退旧计划按比例', () => {
  assert.equal(prorate(100, 200, cycle).credit, 50);
});
test('收新计划按比例', () => {
  assert.equal(prorate(100, 200, cycle).charge, 100);
});
test('周期结束时比例为零', () => {
  assert.equal(prorate(100, 200, { start: 0, end: 100, now: 100 }).ratio, 0);
});
test('升级立即生效', () => {
  assert.equal(effectiveAt('upgrade', cycle).immediate, true);
});
test('降级下期生效', () => {
  assert.equal(effectiveAt('downgrade', cycle).immediate, false);
});
test('降级时点等于周期结束', () => {
  assert.equal(effectiveAt('downgrade', cycle).at, 100);
});
test('试用期内不收费', () => {
  assert.equal(trialCharge(cycle, { trialEndsAt: 80 }).amount, 0);
});
test('试用结束按整期收', () => {
  assert.equal(trialCharge(cycle, { trialEndsAt: 10 }).amount, 1);
});
test('单个付费计划无冲突', () => {
  assert.equal(conflict([{ status: 'active', price: 10 }]).ok, true);
});
test('两个付费计划冲突', () => {
  assert.equal(conflict([{ status: 'active', price: 10 }, { status: 'active', price: 20 }]).reason, 'multiple_active');
});
