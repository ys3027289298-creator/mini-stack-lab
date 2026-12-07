
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conflictReason, stack } from '../src/voucher.mjs';

test('不同类但同活动编号互斥', () => {
  const a = { id: 1, amount: 10, kind: 'a', campaignId: 'C1' };
  const b = { id: 2, amount: 5, kind: 'b', campaignId: 'C1' };
  assert.equal(conflictReason(a, b), 'same_campaign');
  const r = stack([a, b], { amount: 100 });
  assert.equal(r.used.length, 1);
});

test('叠加合并后只取小一次', () => {
  const r = stack(
    [
      { id: 1, amount: 60, kind: 'a' },
      { id: 2, amount: 60, kind: 'b' },
    ],
    { amount: 90 },
  );
  assert.equal(r.used.length, 2);
  assert.equal(r.face, 120);
  assert.equal(r.discount, 90);
  assert.equal(r.payable, 0);
});

test('同 kind 不同活动仍然互斥', () => {
  const a = { id: 1, amount: 10, kind: 'a', campaignId: 'C1' };
  const b = { id: 2, amount: 10, kind: 'a', campaignId: 'C2' };
  assert.equal(conflictReason(a, b), 'same_kind');
  assert.equal(stack([a, b], { amount: 100 }).used.length, 1);
});
