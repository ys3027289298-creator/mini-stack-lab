
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stage, nextNotice, suspend, writeOff } from '../src/dunning.mjs';

test('未逾期为正常', () => {
  assert.equal(stage(0).stage, 'current');
});
test('一周内提醒', () => {
  assert.equal(stage(3).stage, 'reminder');
});
test('一月内警告', () => {
  assert.equal(stage(20).stage, 'warning');
});
test('三月内挂起', () => {
  assert.equal(stage(60).stage, 'suspend');
});
test('超三月核销', () => {
  assert.equal(stage(120).stage, 'write_off');
});
test('通知间隔随等级递增', () => {
  assert.ok(nextNotice('suspend', 0).due > nextNotice('reminder', 0).due);
});
test('挂起保留数据', () => {
  assert.equal(suspend({}).dataKept, true);
});
test('挂起改状态', () => {
  assert.equal(suspend({}).status, 'suspended');
});
test('核销仍可追讨', () => {
  assert.equal(writeOff(100).recovered, false);
});
