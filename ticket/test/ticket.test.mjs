
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { priority, elapsed, breach, reassign } from '../src/ticket.mjs';

test('高影响高紧急是 P0', () => {
  assert.equal(priority({ impact: 'high', urgency: 'high' }), 'P0');
});
test('中影响高紧急是 P1', () => {
  assert.equal(priority({ impact: 'medium', urgency: 'high' }), 'P1');
});
test('低影响低紧急是 P3', () => {
  assert.equal(priority({ impact: 'low', urgency: 'low' }), 'P3');
});
test('全天候直接算总时长', () => {
  assert.equal(elapsed(0, 1000, { workHours: [0, 24], workdays: [0, 1, 2, 3, 4, 5, 6] }), 1000);
});
test('暂停时间被扣掉', () => {
  const a = elapsed(0, 100000, { workHours: [0, 24], workdays: [0, 1, 2, 3, 4, 5, 6], pausedMs: 40000 });
  assert.equal(a, 60000);
});
test('非工作时段不计时', () => {
  // 2026-01-04 是周日
  const sun = Date.UTC(2026, 0, 4, 10);
  const a = elapsed(sun, sun + 3600000);
  assert.equal(a, 0);
});
test('未超时', () => {
  assert.equal(breach(500, 1000).breached, false);
});
test('超时', () => {
  assert.equal(breach(1500, 1000).breached, true);
});
test('剩余时间为零', () => {
  assert.equal(breach(1500, 1000).remainingMs, 0);
});
test('转派成功', () => {
  assert.equal(reassign({ assignee: 'a' }, 'b', { assignees: ['b'] }).ok, true);
});
test('不能转给自己', () => {
  assert.equal(reassign({ assignee: 'a' }, 'a', { assignees: ['a'] }).reason, 'same');
});
test('无接手人拒绝', () => {
  assert.equal(reassign({ assignee: 'a' }, '', { assignees: ['b'] }).reason, 'no_target');
});
test('不在可指派列表拒绝', () => {
  assert.equal(reassign({ assignee: 'a' }, 'b', { assignees: ['c'] }).reason, 'not_assignable');
});
