
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createOrder,
  createIdempotencyStore,
  idempotencyKey,
  reconcileRenewalPeriods,
} from '../src/payment.mjs';

test('幂等键由订单号加周期序号组成', () => {
  assert.equal(idempotencyKey({ orderId: 'O1', periodSeq: 2 }), 'O1#2');
  assert.notEqual(
    idempotencyKey({ orderId: 'O1', periodSeq: 2 }),
    idempotencyKey({ orderId: 'O1', periodSeq: 3 }),
  );
});

test('幂等存储：同键第二次 reserve 命中重复且不增加记录', () => {
  const store = createIdempotencyStore();
  const key = idempotencyKey({ orderId: 'O1', periodSeq: 2 });
  assert.deepEqual(store.reserve(key, { at: 1 }).dup, false);
  const second = store.reserve(key, { at: 2 });
  assert.equal(second.dup, true);
  assert.equal(store.size(), 1);
  assert.equal(store.get(key).at, 1); // 首次记录不被覆盖
  assert.equal(store.has(key), true);
});

test('幂等存储快照与恢复', () => {
  const store = createIdempotencyStore();
  store.reserve('k1');
  const snap = store.snapshot();
  store.reserve('k2');
  assert.equal(store.size(), 2);
  store.restore(snap);
  assert.equal(store.size(), 1);
  assert.equal(store.has('k1'), true);
  assert.equal(store.has('k2'), false);
});

test('订单聚合支持快照回滚状态转移', () => {
  const o = createOrder({ id: 1, amount: 100 });
  const snap = o.snapshot();
  o.transition('paid', 'cb');
  assert.equal(o.state, 'paid');
  o.restore(snap);
  assert.equal(o.state, 'created');
  assert.equal(o.history().length, 0);
  assert.equal(o.transition('paid').ok, true);
});

test('周期对账：扣款 3 个周期、延期 2 个，报一条 missing_grant', () => {
  const r = reconcileRenewalPeriods({
    charges: [
      { subscriptionId: 'U1', orderId: 'O1', periodSeq: 1 },
      { subscriptionId: 'U1', orderId: 'O2', periodSeq: 2 },
      { subscriptionId: 'U1', orderId: 'O3', periodSeq: 3 },
    ],
    grants: [
      { subscriptionId: 'U1', orderId: 'O1', periodSeq: 1 },
      { subscriptionId: 'U1', orderId: 'O2', periodSeq: 2 },
    ],
  });
  assert.equal(r.counts.chargedPeriods, 3);
  assert.equal(r.counts.grantedPeriods, 2);
  assert.equal(r.counts.mismatched, 1);
  assert.deepEqual(r.diffs.find((d) => d.type === 'missing_grant'), {
    type: 'missing_grant', subscriptionId: 'U1', periodSeq: 3, orderIds: ['O3'],
  });
});

test('周期对账：同周期两个订单扣款报 duplicate_period_charge', () => {
  const r = reconcileRenewalPeriods({
    charges: [
      { subscriptionId: 'U1', orderId: 'O_AUTO', periodSeq: 2 },
      { subscriptionId: 'U1', orderId: 'O_MANUAL', periodSeq: 2 },
    ],
    grants: [
      { subscriptionId: 'U1', orderId: 'O_AUTO', periodSeq: 2 },
    ],
  });
  assert.ok(r.diffs.some((d) => d.type === 'duplicate_period_charge' && d.periodSeq === 2));
  // 周期已延期，不应再报 missing_grant
  assert.equal(r.diffs.some((d) => d.type === 'missing_grant'), false);
});

test('周期对账：延期了没有扣款的周期报 extra_grant', () => {
  const r = reconcileRenewalPeriods({
    charges: [{ subscriptionId: 'U1', orderId: 'O1', periodSeq: 1 }],
    grants: [
      { subscriptionId: 'U1', orderId: 'O1', periodSeq: 1 },
      { subscriptionId: 'U1', orderId: 'X', periodSeq: 9 },
    ],
  });
  assert.ok(r.diffs.some((d) => d.type === 'extra_grant' && d.periodSeq === 9));
});

test('周期对账：完全一致时无差异', () => {
  const rows = [
    { subscriptionId: 'U1', orderId: 'O1', periodSeq: 1 },
    { subscriptionId: 'U2', orderId: 'O2', periodSeq: 5 },
  ];
  assert.deepEqual(reconcileRenewalPeriods({ charges: rows, grants: rows }).diffs, []);
});
