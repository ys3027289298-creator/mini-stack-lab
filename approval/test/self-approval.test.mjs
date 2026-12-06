
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  advance,
  checkSelfApproval,
  checkChainSelfApproval,
  ensureSuperiorApprover,
} from '../src/approval.mjs';

test('提交人与审批人相同 → 自批被禁止', () => {
  const r = checkSelfApproval({ submitterId: 'u1', approverId: 'u1' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'self_approval');
});

test('标识相同但类型不同（数字/字符串）仍判自批', () => {
  assert.equal(checkSelfApproval({ submitterId: 1001, approverId: '1001' }).reason, 'self_approval');
});

test('提交人与审批人不同 → 放行', () => {
  assert.equal(checkSelfApproval({ submitterId: 'u1', approverId: 'boss1' }).ok, true);
});

test('缺少行为标识 → 报错而不是默认放行', () => {
  assert.equal(checkSelfApproval({ submitterId: 'u1' }).reason, 'missing_actor');
  assert.equal(checkSelfApproval({}).reason, 'missing_actor');
});

test('审批链只有提交人一人时，拉直属上级进来', () => {
  const flow = { nodes: [{ id: 'only', approvers: ['u1'] }] };
  const r = ensureSuperiorApprover(flow, { submitterId: 'u1', managers: { u1: 'boss1' } });
  assert.equal(r.ok, true);
  assert.equal(r.addedSuperior, true);
  assert.equal(r.superiorId, 'boss1');
  // 补位后的链里不再有提交人，且存在上级审批节点
  assert.equal(checkChainSelfApproval(r.flow, 'u1').ok, true);
  const approvers = r.chain.flatMap((n) => n.approvers);
  assert.ok(!approvers.includes('u1'));
  assert.ok(approvers.includes('boss1'));
  assert.equal(r.chain.length, 2);
});

test('原链含提交人且还有其他人：剔除提交人并保证上级在链', () => {
  const flow = { nodes: [{ id: 'a', approvers: ['u1', 'u2'] }] };
  const r = ensureSuperiorApprover(flow, { submitterId: 'u1', managerId: 'boss1' });
  assert.equal(r.ok, true);
  const firstNode = r.chain[0];
  assert.deepEqual(firstNode.approvers, ['u2']);
  assert.ok(r.chain.some((n) => n.approvers.includes('boss1')));
});

test('上级本来就在审批链上时不重复加节点', () => {
  const flow = { nodes: [{ id: 'a', approvers: ['u1', 'boss1'] }] };
  const r = ensureSuperiorApprover(flow, { submitterId: 'u1', managerId: 'boss1' });
  assert.equal(r.ok, true);
  assert.equal(r.addedSuperior, false);
  assert.equal(r.chain.length, 1);
  assert.deepEqual(r.chain[0].approvers, ['boss1']);
});

test('组织架构里找不到上级 → 严格拒绝，不放行自批', () => {
  const flow = { nodes: [{ id: 'only', approvers: ['u1'] }] };
  const r = ensureSuperiorApprover(flow, { submitterId: 'u1', managers: {} });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no_superior_available');
});

test('上级就是提交人自己 → 拒绝', () => {
  const r = ensureSuperiorApprover({ nodes: [{ id: 'a', approvers: ['u1'] }] }, {
    submitterId: 'u1',
    managerId: 'u1',
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'invalid_superior');
});

test('advance 决策人等于提交人时拦截自批', () => {
  const flow = { nodes: [{ id: 'a', approvers: ['u1'] }, { id: 'b', approvers: ['boss1'] }] };
  const r = advance(flow, 'a', 'u1', { submitterId: 'u1' });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'self_approval');
});

test('advance 不带 submitterId 时保持原行为（向后兼容）', () => {
  const flow = { nodes: [{ id: 'a', approvers: ['u1'] }, { id: 'b', approvers: ['u2'] }] };
  assert.equal(advance(flow, 'a', 'u1').current, 'b');
});

test('自批拦截不影响驳回路径', () => {
  const flow = { nodes: [{ id: 'a', approvers: ['u1'] }] };
  const r = advance(flow, 'a', 'reject', { submitterId: 'u1' });
  assert.equal(r.state, 'terminated');
});
