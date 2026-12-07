
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { available, display, freeze, release, settle, consistent } from '../src/balance.mjs';

test('可用等于总额减冻结', () => {
  assert.equal(available({ total: 100, frozen: 30 }).value, 70);
});
test('冻结不为负', () => {
  assert.equal(available({ total: 10, frozen: 99 }).value, 0);
});
test('可冻结', () => {
  assert.equal(freeze({ total: 100 }, 30).ok, true);
});
test('冻结后可用减少', () => {
  assert.equal(available(freeze({ total: 100 }, 30).account).value, 70);
});
test('超过可用拒绝', () => {
  assert.equal(freeze({ total: 10 }, 30).reason, 'not_enough');
});
test('非正数拒绝', () => {
  assert.equal(freeze({ total: 100 }, 0).reason, 'bad_amount');
});
test('支付成功扣总额', () => {
  assert.equal(settle({ total: 100, frozen: 30 }, 30, true).account.total, 70);
});
test('支付失败只解冻', () => {
  assert.equal(settle({ total: 100, frozen: 30 }, 30, false).account.total, 100);
});
test('流水一致', () => {
  assert.equal(consistent({ total: 100 }, 100).ok, true);
});
test('流水不一致给差额', () => {
  assert.equal(consistent({ total: 100 }, 90).diff, 10);
});

// —— 统一释放：入参只有订单号和成败 ——

const frozenOrder = () => freeze({ total: 100 }, 30, 'o1').account;

test('支付成功由 release 扣总额', () => {
  const r = release(frozenOrder(), 'o1', true);
  assert.equal(r.account.total, 70);
  assert.equal(r.account.frozen, 0);
});
test('支付失败由 release 解冻', () => {
  const r = release(frozenOrder(), 'o1', false);
  assert.equal(r.account.total, 100);
  assert.equal(r.account.frozen, 0);
});
test('退款也走 release，不另写解冻', () => {
  const r = release(frozenOrder(), 'o1', false);
  assert.equal(available(r.account).value, 100);
  assert.equal(r.account.frozen, 0);
});
test('同一种处理重放两次可用相同', () => {
  const acc = frozenOrder();
  const a = release(acc, 'o1', false);
  const b = release(a.account, 'o1', false);
  assert.equal(b.replay, true);
  assert.equal(available(b.account).value, available(a.account).value);
});
test('结算重放两次总额只扣一次', () => {
  const a = release(frozenOrder(), 'o1', true);
  const b = release(a.account, 'o1', true);
  assert.equal(b.account.total, 70);
});
test('成败相反视为冲突，账户不动', () => {
  const a = release(frozenOrder(), 'o1', false);
  const b = release(a.account, 'o1', true);
  assert.equal(b.reason, 'conflict');
  assert.deepEqual(available(a.account).value, 100);
});
test('未知订单拒绝', () => {
  assert.equal(release({ total: 100, frozen: 0 }, 'nope', false).reason, 'unknown_order');
});
test('同号不同额冲突', () => {
  const a = freeze({ total: 100 }, 10, 'o1').account;
  assert.equal(freeze(a, 20, 'o1').reason, 'order_conflict');
});
test('释放不会把冻结减成负数', () => {
  const a = freeze({ total: 100 }, 30, 'o1').account;
  assert.equal(release(a, 'o1', false).account.frozen, 0);
  assert.equal(available(release(a, 'o1', false).account).value >= 0, true);
});
test('冻结与释放后恒等式成立', () => {
  const a = release(frozenOrder(), 'o1', true).account;
  assert.equal(a.total - a.frozen, available(a).value);
});

// —— 带符号流水对账 ——

test('流水代数和等于总额', () => {
  // 入账 +100，结算 -30：总额 100 + (-30) = 70
  const flows = [{ bucket: 'total', amount: 100 }, { bucket: 'total', amount: -30 }, { bucket: 'frozen', amount: 30 }, { bucket: 'frozen', amount: -30 }];
  assert.equal(consistent({ total: 70, frozen: 0 }, flows).ok, true);
});
test('把负向当正向加会查出差额', () => {
  const flows = [{ bucket: 'total', amount: 100 }, { bucket: 'total', amount: 30 }]; // 错误的绝对值求和
  const r = consistent({ total: 70, frozen: 0 }, flows);
  assert.equal(r.ok, false);
  assert.equal(r.diff, -60);
});
test('冻结桶也参与对账', () => {
  const flows = [{ bucket: 'total', amount: 100 }, { bucket: 'frozen', amount: 30 }];
  assert.equal(consistent({ total: 100, frozen: 30 }, flows).ok, true);
});
test('冻结桶不对平被查出', () => {
  const flows = [{ bucket: 'total', amount: 100 }, { bucket: 'frozen', amount: 30 }];
  const r = consistent({ total: 100, frozen: 40 }, flows);
  assert.equal(r.ok, false);
  assert.equal(r.frozen.diff, 10);
});

// —— 展示 ——

test('三个数同时展示', () => {
  const d = display({ total: 100, frozen: 30 });
  assert.equal(d.length, 3);
  assert.deepEqual(d.map((x) => x.key), ['available', 'frozen', 'total']);
});
test('可用排在最前', () => {
  assert.equal(display({ total: 100, frozen: 30 })[0].value, 70);
});
test('展示不依赖是否可提现的事实', () => {
  const d = display({ total: 100, frozen: 100 });
  assert.equal(d[0].value, 0);
  assert.equal(d[1].value, 100);
  assert.equal(d[2].value, 100);
});
