
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bind, chain, wouldCycle, reward, once } from '../src/invite.mjs';

const rel = [
  { inviter: 'A', invitee: 'B' },
  { inviter: 'B', invitee: 'C' },
  { inviter: 'C', invitee: 'D' },
];
test('自邀被拒', () => {
  assert.equal(bind('A', 'A').reason, 'self_invite');
});
test('缺一方被拒', () => {
  assert.equal(bind(null, 'B').reason, 'missing');
});
test('正常绑定', () => {
  assert.equal(bind('A', 'B').ok, true);
});
test('上级链', () => {
  assert.deepEqual(chain(rel, 'D'), ['C', 'B', 'A']);
});
test('超过层级截断', () => {
  assert.equal(chain(rel, 'D', { maxDepth: 2 }).length, 2);
});
test('没有上级返回空', () => {
  assert.deepEqual(chain(rel, 'A'), []);
});
test('成环被识别', () => {
  assert.equal(wouldCycle(rel, 'A', 'D').cycle, true);
});
test('不成环', () => {
  assert.equal(wouldCycle(rel, 'D', 'E').cycle, false);
});
test('一级奖励', () => {
  assert.equal(reward(100, 0).amount, 10);
});
test('二级奖励递减', () => {
  assert.ok(reward(100, 1).amount < reward(100, 0).amount);
});
test('超出层级无奖励', () => {
  assert.equal(reward(100, 9).skipped, true);
});
test('重复绑定被拒', () => {
  assert.equal(once(rel, 'B').reason, 'already_bound');
});
test('首次绑定通过', () => {
  assert.equal(once(rel, 'Z').ok, true);
});
