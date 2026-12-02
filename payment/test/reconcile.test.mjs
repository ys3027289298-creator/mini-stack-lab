
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  configFromCallbackStats,
  nextQueryDelayMs,
  shouldQuery,
  createQueryBudget,
  halfUpDiv,
  canonicalAmount,
  reconcileV2,
} from '../src/reconcile.mjs';

// ── 结论一：状态划分 ──────────────────────────────────────────────
test('窗口内：本地已记账、渠道未确认 → 在途，不报差异', () => {
  const local = [{ id: 'o1', state: 'created', booked: true, confirmed: false, acceptedAt: 0 }];
  const { diffs, pending } = reconcileV2(local, [], { windowMs: 300, asOf: 100 });
  assert.deepEqual(diffs, []);
  assert.equal(pending[0].type, 'in_flight');
});

test('超窗仍未确认 → 升级为 missing_remote', () => {
  const local = [{ id: 'o1', state: 'created', booked: true, confirmed: false, acceptedAt: 0 }];
  const { diffs, pending } = reconcileV2(local, [], { windowMs: 300, asOf: 301 });
  assert.equal(pending.length, 0);
  assert.deepEqual(diffs, [{ id: 'o1', type: 'missing_remote', agedOut: true }]);
});

test('渠道已确认但渠道单缺失 → 直接 missing_remote', () => {
  const local = [{ id: 'o1', state: 'paid', booked: true, confirmed: true, acceptedAt: 0 }];
  const { diffs } = reconcileV2(local, [], { windowMs: 300, asOf: 10 });
  assert.deepEqual(diffs, [{ id: 'o1', type: 'missing_remote' }]);
});

test('退款中（refunding）两边都排除，不算差异', () => {
  const local = [{ id: 'o1', state: 'refunding', amount: 100, acceptedAt: 0 }];
  const remote = [{ id: 'o1', state: 'refunding', amount: 100 }];
  const r = reconcileV2(local, remote, { windowMs: 300, asOf: 10 });
  assert.deepEqual(r.diffs, []);
  assert.equal(r.pending.length, 0);
});

test('渠道侧只有退款中单 → 不报 missing_local', () => {
  const r = reconcileV2([], [{ id: 'o9', state: 'refunding', amount: 100 }], { asOf: 0 });
  assert.deepEqual(r.diffs, []);
});

test('本地侧只有退款中单 → 不报 missing_remote', () => {
  const r = reconcileV2([{ id: 'o9', state: 'refunding', acceptedAt: 0 }], [], { windowMs: 10, asOf: 999 });
  assert.deepEqual(r.diffs, []);
});

test('任一侧处于退款中即整条排除：本地 paid / 渠道 refunding 不误报 missing_remote', () => {
  const r1 = reconcileV2(
    [{ id: 'o1', state: 'paid', amount: 100 }],
    [{ id: 'o1', state: 'refunding', amount: 100 }],
    { asOf: 0 },
  );
  assert.deepEqual(r1.diffs, []);
  const r2 = reconcileV2(
    [{ id: 'o1', state: 'refunding', amount: 100 }],
    [{ id: 'o1', state: 'paid', amount: 100 }],
    { asOf: 0 },
  );
  assert.deepEqual(r2.diffs, []);
});

test('两边都有但状态不一致 → state 差异，且不重复报金额', () => {
  const local = [{ id: 'o1', state: 'paid', amount: 100 }];
  const remote = [{ id: 'o1', state: 'failed', amount: 999 }];
  const r = reconcileV2(local, remote, { asOf: 0 });
  assert.equal(r.diffs.length, 1);
  assert.deepEqual(r.diffs[0], { id: 'o1', type: 'state', local: 'paid', remote: 'failed' });
});

test('渠道有本地无 → missing_local', () => {
  const r = reconcileV2([], [{ id: 'o2', state: 'paid', amount: 10 }], { asOf: 0 });
  assert.deepEqual(r.diffs, [{ id: 'o2', type: 'missing_local' }]);
});

test('±20% 统计/时钟误差带内不误报：0.8×窗口仍在途，越过窗口才报差异', () => {
  const rec = [{ id: 'o1', state: 'created', booked: true, confirmed: false, acceptedAt: 0 }];
  const W = 1000;
  assert.equal(reconcileV2(rec, [], { windowMs: W, asOf: 800 }).diffs.length, 0);
  assert.equal(reconcileV2(rec, [], { windowMs: W, asOf: W }).diffs.length, 0);
  assert.equal(reconcileV2(rec, [], { windowMs: W, asOf: 1250 }).diffs[0].type, 'missing_remote');
});

// ── 结论二：查单触发 ──────────────────────────────────────────────
test('窗口取 P99；无 P99 时取 mean+2σ；查单间隔取平均到达时间', () => {
  assert.deepEqual(
    configFromCallbackStats({ meanMs: 100_000, p99Ms: 300_000 }),
    { windowMs: 300_000, queryBaseMs: 100_000 },
  );
  assert.deepEqual(
    configFromCallbackStats({ meanMs: 100, stddevMs: 50 }),
    { windowMs: 200, queryBaseMs: 100 },
  );
});

test('未确认且已记账、年龄达到平均回调时间 → 触发查单', () => {
  const rec = { booked: true, confirmed: false, queryAttempts: 0, acceptedAt: 0 };
  assert.equal(shouldQuery({ rec, now: 99, queryBaseMs: 100 }), false);
  assert.equal(shouldQuery({ rec, now: 100, queryBaseMs: 100 }), true);
});

test('已确认 / 未记账 / 超最大次数 → 不查', () => {
  assert.equal(shouldQuery({ rec: { booked: true, confirmed: true, acceptedAt: 0 }, now: 999, queryBaseMs: 100 }), false);
  assert.equal(shouldQuery({ rec: { booked: false, confirmed: false, acceptedAt: 0 }, now: 999, queryBaseMs: 100 }), false);
  assert.equal(shouldQuery({
    rec: { booked: true, confirmed: false, queryAttempts: 5, acceptedAt: 0 },
    now: 999, queryBaseMs: 100, maxAttempts: 5,
  }), false);
});

test('退避：第 n 次查询间隔 = base × 2^n，越查越稀防限流', () => {
  assert.equal(nextQueryDelayMs(0, 100), 100);
  assert.equal(nextQueryDelayMs(1, 100), 200);
  assert.equal(nextQueryDelayMs(2, 100), 400);
  const rec = { booked: true, confirmed: false, queryAttempts: 1, acceptedAt: 0 };
  assert.equal(shouldQuery({ rec, now: 199, queryBaseMs: 100 }), false);
  assert.equal(shouldQuery({ rec, now: 200, queryBaseMs: 100 }), true);
});

test('查单配额：令牌桶耗尽则拒绝，按时间补充，同刻重算结果一致', () => {
  const budget = createQueryBudget({ capacity: 2, refillPerMs: 0.01 });
  assert.equal(budget.tryAcquire(0), true);
  assert.equal(budget.tryAcquire(0), true);
  assert.equal(budget.tryAcquire(0), false);
  assert.equal(budget.tryAcquire(0), false); // 同一时刻重复调用，结论不变
  assert.equal(budget.tryAcquire(100), true); // 100ms 补 1 个令牌
});

// ── 结论三：金额口径 ──────────────────────────────────────────────
test('整数分四舍五入，不碰浮点', () => {
  assert.equal(halfUpDiv(570_000, 10_000), 57);
  assert.equal(halfUpDiv(50, 100), 1); // 0.5 进位
  assert.equal(halfUpDiv(49, 100), 0);
});

test('统一口径：先减券再按券后基数算手续费', () => {
  // 100.00 元订单，5.00 元券，费率 0.60%
  // 券后基数 9500 分，手续费 round(9500×60/10000)=57 分，净额 9557
  assert.equal(canonicalAmount({ gross: 10_000, coupon: 500, feeBps: 60 }), 9557);
});

test('券/费顺序差异被统一口径消掉：本地旧口径与渠道口径重算后相等', () => {
  // 旧口径（先费后券）会记成 10000+60-500=9560，比渠道多 3 分（=券额 500×0.60% 的税点）
  const local = [{ id: 'o1', state: 'paid', gross: 10_000, coupon: 500, feeBps: 60, amount: 9560 }];
  const remote = [{ id: 'o1', state: 'paid', gross: 10_000, coupon: 500, feeBps: 60, amount: 9557 }];
  assert.deepEqual(reconcileV2(local, remote, { asOf: 0 }).diffs, []);
});

test('真实金额差异仍能报出（费率不同）', () => {
  const local = [{ id: 'o1', state: 'paid', gross: 10_000, coupon: 500, feeBps: 60 }];
  const remote = [{ id: 'o1', state: 'paid', gross: 10_000, coupon: 500, feeBps: 100 }];
  const r = reconcileV2(local, remote, { asOf: 0 });
  assert.equal(r.diffs[0].type, 'amount');
  assert.equal(r.diffs[0].local, 9557);
  assert.equal(r.diffs[0].remote, 9595);
});

test('兼容裸 amount 旧数据', () => {
  const same = reconcileV2(
    [{ id: 'o1', state: 'paid', amount: 100 }],
    [{ id: 'o1', state: 'paid', amount: 100 }],
    { asOf: 0 },
  );
  assert.deepEqual(same.diffs, []);
  const diff = reconcileV2(
    [{ id: 'o1', state: 'paid', amount: 100 }],
    [{ id: 'o1', state: 'paid', amount: 101 }],
    { asOf: 0 },
  );
  assert.equal(diff.diffs[0].type, 'amount');
});

// ── 确定性：同一份流水重算两次，差异条数与内容完全一致 ─────────────
test('重算一致性：打乱输入顺序、重复执行，结果相同', () => {
  const local = [
    { id: 'b', state: 'paid', gross: 10_000, coupon: 500, feeBps: 60 },
    { id: 'a', state: 'created', booked: true, confirmed: false, acceptedAt: 0 },
    { id: 'c', state: 'refunding', amount: 10 },
    { id: 'd', state: 'paid', amount: 7 },
  ];
  const remote = [
    { id: 'd', state: 'paid', amount: 8 },
    { id: 'c', state: 'refunding', amount: 10 },
    { id: 'b', state: 'paid', gross: 10_000, coupon: 500, feeBps: 60 },
    { id: 'e', state: 'paid', amount: 9 },
  ];
  const opts = { windowMs: 300, asOf: 100 };
  const r1 = reconcileV2(local, remote, opts);
  const r2 = reconcileV2([...local].reverse(), [...remote].reverse(), opts);
  assert.deepEqual(r1, r2);
  assert.deepEqual(r1, reconcileV2(local, remote, opts)); // 同参再跑一次
  assert.deepEqual(r1.diffs.map((d) => d.id), ['d', 'e']); // 输出按 id 稳定排序
  assert.equal(r1.pending[0].id, 'a');
});
