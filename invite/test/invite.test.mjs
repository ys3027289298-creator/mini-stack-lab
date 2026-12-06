
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bind, chain, wouldCycle, reward, once, qualifyingOrders, fingerprint, deviceRewarded, issue } from '../src/invite.mjs';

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

const DAY = 86400000;
const T = 30 * DAY;
const orders = [
  { id: 1, completed: true, refunded: false, completedAt: T - 10 * DAY }, // 完成且过售后窗口
  { id: 2, completed: true, refunded: true, completedAt: T - 10 * DAY },  // 已退款
  { id: 3, completed: true, refunded: false, completedAt: T - 2 * DAY },  // 还在售后窗口内
  { id: 4, completed: false, refunded: false, completedAt: null },        // 未完成
];
test('只计入已完成且未退款且过售后窗口的订单', () => {
  const q = qualifyingOrders(orders, { now: () => T, afterSalesDays: 7 });
  assert.deepEqual(q.map((o) => o.id), [1]);
});
test('秒退款的刷单不计入', () => {
  const fake = [{ id: 9, completed: true, refunded: true, completedAt: T - 30 * DAY }];
  assert.equal(qualifyingOrders(fake, { now: () => T }).length, 0);
});
test('设备指纹由机型系统屏幕三项合成', () => {
  assert.equal(fingerprint({ model: 'M1', os: 'A14', screen: '1080x2400' }), 'M1|A14|1080x2400');
});
test('同设备多账号合并计数', () => {
  const ledger = [
    { deviceId: 'd1', amount: 10 },
    { deviceId: 'd1', amount: 10 },
    { deviceId: 'd2', amount: 10 },
  ];
  assert.equal(deviceRewarded(ledger, 'd1'), 2);
});
test('发放成功写一条流水', () => {
  const ledger = [];
  const r = issue(ledger, { deviceId: 'd1', amount: 50 }, { budgetCap: 100 });
  assert.equal(r.ok, true);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].amount, 50);
});
test('到预算硬顶停发', () => {
  const ledger = [{ deviceId: 'd1', amount: 80 }];
  const r = issue(ledger, { deviceId: 'd2', amount: 30 }, { budgetCap: 100 });
  assert.equal(r.reason, 'budget_exhausted');
  assert.equal(ledger.length, 1);
});
test('同设备超上限停发', () => {
  const ledger = [
    { deviceId: 'd1', amount: 10 },
    { deviceId: 'd1', amount: 10 },
    { deviceId: 'd1', amount: 10 },
  ];
  const r = issue(ledger, { deviceId: 'd1', amount: 10 }, { budgetCap: 1000, perDeviceCap: 3 });
  assert.equal(r.reason, 'device_cap');
});
