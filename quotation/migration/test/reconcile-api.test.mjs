
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createReconcileApi, compareViewModel } from '../src/reconcile-api.mjs';

const oldDb = {
  Q1: [{ quoteId: 'Q1', net: 10000 }, { quoteId: 'Q1', net: 5000 }],
  Q2: [{ quoteId: 'Q2', net: 7000 }],
};
const newDb = {
  Q1: [{ quoteId: 'Q1', net: 15000 }],
  Q2: [{ quoteId: 'Q2', net: 6998 }], // 差 2 分
};

const loadRows = (_side, quoteId) => {
  const db = _side === 'old' ? oldDb : newDb;
  if (quoteId) return db[quoteId] ?? [];
  return Object.values(db).flat();
};

test('全量核对返回分组差', async () => {
  const api = createReconcileApi({ loadRows });
  const r = await api.check();
  assert.equal(r.ok, false);
  assert.equal(r.quoteCount, 2);
  assert.deepEqual(r.mismatches.map((m) => m.quoteId), ['Q2']);
});

test('单张单子核对只返回该单', async () => {
  const api = createReconcileApi({ loadRows });
  const r = await api.checkQuote('Q1');
  assert.equal(r.quoteId, 'Q1');
  assert.equal(r.mismatches.length, 0);
  const q2 = await api.checkQuote('Q2');
  assert.equal(q2.mismatches[0].diff, -2);
});

test('对比页视图模型带总差和行状态', () => {
  const api = createReconcileApi({ loadRows });
  return api.check().then((report) => {
    const vm = compareViewModel(report);
    assert.equal(vm.totalDiff, -2);
    assert.equal(vm.rows[0].status, 'mismatch');
    assert.equal(vm.rows[0].quoteId, 'Q2');
  });
});

test('容差内的差在视图里标 precision', () => {
  const vm = compareViewModel({
    ok: true, quoteCount: 1, oldTotal: 10000, newTotal: 10001,
    mismatches: [{ quoteId: 'Q9', before: 10000, after: 10001, diff: 1 }],
  });
  assert.equal(vm.rows[0].status, 'precision');
});
