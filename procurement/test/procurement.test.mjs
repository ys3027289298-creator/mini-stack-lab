
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createFlow, createRegistry, idempotencyKey, createPaymentGateway,
  recordDecision, verifyHistory, paymentLayout,
} from '../src/procurement.mjs';

// 申请 -> 部门审批 -> 锁额度（可补偿）-> 付款（不可补偿）
const nodes = () => [
  { id: 'apply' },
  { id: 'dept' },
  { id: 'reserve', sideEffect: 'lock_budget', compensable: true },
  { id: 'pay', sideEffect: 'transfer_out', compensable: false },
];

// ---------- 一、驳回连带回滚 ----------
test('可回退节点数 = 不可补偿副作用之前的节点数', () => {
  const flow = createFlow(nodes());
  assert.equal(flow.safeRollbackCount(), 3); // pay 之前
});
test('驳回回退并补偿已产生的副作用', () => {
  const flow = createFlow(nodes());
  flow.approve('apply'); flow.approve('dept'); flow.approve('reserve');
  assert.equal(flow.current, 3);
  const r = flow.reject('pay', 1); // 驳回到 dept 之后、reserve 之前
  assert.equal(r.ok, true);
  assert.equal(r.current, 1);
  assert.equal(r.compensated, 1);          // 锁额度被补偿
  assert.deepEqual(flow.compensations.map((c) => c.name), ['lock_budget']);
});
test('回退后系统状态等于回退点当时的状态', () => {
  const flow = createFlow(nodes());
  flow.approve('apply'); flow.approve('dept'); flow.approve('reserve');
  assert.equal(flow.reject('pay', 1).stateEqualsSnapshot, true);
  assert.equal(flow.effects.length, 0); // 副作用记录一并摘除，重新推进不会重复补偿
});
test('不可回滚的节点要拦住，不允许退到它之前', () => {
  const flow = createFlow(nodes());
  flow.approve('apply'); flow.approve('dept'); flow.approve('reserve'); flow.approve('pay');
  const r = flow.reject(flow.nodes[flow.current - 1].id, 0);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unrollbackable_effect');
});
test('付款执行后任何回退都被拦，不允许退到它之前', () => {
  const flow = createFlow(nodes());
  flow.approve('apply'); flow.approve('dept'); flow.approve('reserve'); flow.approve('pay');
  assert.equal(flow.canRollback(2), false); // 退到 reserve 要补偿已发生的真实付款，禁止
  assert.equal(flow.canRollback(3), false); // 退到付款节点本身同样要补偿，禁止
});

// ---------- 二、重新提交不双跑 ----------
test('重提复用同一活跃实例，不新建', () => {
  const reg = createRegistry();
  const first = reg.resubmit('PO-1', { amount: 100 });
  const again = reg.resubmit('PO-1', { amount: 100 });
  assert.equal(again.reused, first.instance.id);
  assert.equal(reg.instances.length, 1);
});
test('旧实例不活跃时重提：取消并留痕，不直接删', () => {
  const reg = createRegistry();
  const first = reg.resubmit('PO-2', {});
  first.instance.status = 'done';
  const next = reg.resubmit('PO-2', {});
  assert.notEqual(next.instance.id, first.instance.id);
  assert.equal(first.instance.status, 'cancelled');
  assert.deepEqual(reg.cancellationTrail.map((t) => t.id), [first.instance.id]);
});
test('超时扫描跳过 cancelled，旧实例不会被一并执行', () => {
  const reg = createRegistry();
  const old = reg.resubmit('PO-3', {}).instance;
  old.status = 'done';
  reg.resubmit('PO-3', {}); // 旧的置 cancelled，新的活跃
  const r = reg.sweepDue();
  assert.equal(r.ok, true);
  assert.equal(r.skippedCancelled, 1);
  assert.equal(reg.runCount(old.id), 0);
});
test('同一实例执行超过一次即判为缺陷', () => {
  const reg = createRegistry();
  reg.resubmit('PO-4', {});
  reg.sweepDue();
  const second = reg.sweepDue();
  assert.equal(second.ok, false);
  assert.equal(second.reason, 'double_run');
});

// ---------- 三、付款幂等 ----------
test('幂等键 = 审批单标识 + 步骤标识', () => {
  assert.equal(idempotencyKey('A-9', 'pay'), 'A-9#pay');
});
test('同一键调用两次只付一次，重放返回首次流水号', () => {
  const gw = createPaymentGateway();
  const key = idempotencyKey('A-9', 'pay');
  const first = gw.pay(key, 500);
  const second = gw.pay(key, 500);
  assert.equal(first.replayed, false);
  assert.equal(second.replayed, true);
  assert.equal(second.serial, first.serial);
});
test('不同步骤是不同键，各自付款', () => {
  const gw = createPaymentGateway();
  const a = gw.pay(idempotencyKey('A-9', 'deposit'), 100);
  const b = gw.pay(idempotencyKey('A-9', 'final'), 100);
  assert.notEqual(a.serial, b.serial);
});
test('同一笔付款重放两次给出同样的流水号', () => {
  const gw = createPaymentGateway({ genSerial: (() => { let n = 0; return () => `S${++n}`; })() });
  const key = idempotencyKey('A-10', 'pay');
  const serials = [gw.pay(key, 1).serial, gw.pay(key, 1).serial, gw.pay(key, 1).serial];
  assert.deepEqual([...new Set(serials)].length, 1);
});

// ---------- 四、审批身份快照 ----------
test('历史固化当时身份，审批人离职清空目录后记录仍在', () => {
  const directory = { u1: { empNo: 'E001', name: '张三', title: '经理' } };
  const history = [];
  recordDecision(history, { approvalId: 'A-1', nodeId: 'dept', approverId: 'u1', directory, decision: 'approve' });
  delete directory.u1; // 离职，外键已指向空
  assert.equal(history[0].identity.name, '张三');
  assert.equal(verifyHistory(history).ok, true);
});
test('只存外键拿到空身份，审计判为缺失记录', () => {
  const bad = [{ approvalId: 'A-2', nodeId: 'dept', approverId: 'u9', decision: 'approve', identity: null }];
  const r = verifyHistory(bad);
  assert.equal(r.ok, false);
  assert.deepEqual(r.brokenIds, ['A-2/dept']);
});

// ---------- 取舍与反例 ----------
test('内联付款耦合高、靠补偿回滚；独立付款耦合低、靠幂等重试', () => {
  assert.equal(paymentLayout('inline').coupling, 'high');
  assert.equal(paymentLayout('detached').retry, 'idempotent_retry');
  assert.equal(paymentLayout('detached').rollback, 'free_before_payment');
});
test('反例：只在界面提示驳回过一次，不改变任何系统行为，双付依旧发生', () => {
  const gw = createPaymentGateway();
  const uiBannerShown = true; // 仅提示，无任何拦截
  // 旧系统没有"审批单+步骤"幂等键：新旧两个实例各自发起，键不同，被当成两笔
  const first = gw.pay('req-inst-1#pay', 800);
  const second = gw.pay('req-inst-2#pay', 800);
  assert.equal(uiBannerShown, true);
  assert.equal(second.replayed, false); // 提示挡不住第二次
  assert.notEqual(second.serial, first.serial);
});
