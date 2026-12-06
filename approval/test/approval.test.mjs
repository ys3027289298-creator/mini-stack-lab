
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advance, skipRest, timeout } from '../src/approval.mjs';

const flow = { nodes: [{ id: 'a', approvers: ['u1'] }, { id: 'b', approvers: ['u2', 'u3'] }] };
test('单人节点通过后推进', () => {
  assert.equal(advance(flow, 'a', 'u1').current, 'b');
});
test('末节点通过则整体通过', () => {
  assert.equal(advance(flow, 'b', 'u2').state, 'approved');
});
test('首节点驳回则终止', () => {
  assert.equal(advance(flow, 'a', 'reject').state, 'terminated');
});
test('中间节点驳回回上一节点', () => {
  assert.equal(advance(flow, 'b', 'reject').current, 'a');
});
test('不存在的节点报错', () => {
  assert.equal(advance(flow, 'z', 'u1').reason, 'no_node');
});
test('会签需全部通过', () => {
  const r = advance(flow, 'b', 'u2', { mode: 'all' });
  assert.equal(r.state, 'running');
});
test('会签剩一人时给出待签数', () => {
  assert.equal(advance(flow, 'b', 'u2', { mode: 'all' }).pending, 1);
});
test('或签其他人作废', () => {
  assert.deepEqual(skipRest({ approvers: ['u2', 'u3'], decidedBy: 'u2' }).skipped, ['u3']);
});
test('超时判定', () => {
  assert.equal(timeout({ enteredAt: 0, slaHours: 1 }, 7200000).overdue, true);
});
test('未超时', () => {
  assert.equal(timeout({ enteredAt: 0, slaHours: 1 }, 1800000).overdue, false);
});
test('未配时限用默认', () => {
  assert.equal(timeout({ enteredAt: 0 }, 0).hours, 24);
});
