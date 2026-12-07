
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { conflictReason, stack } from '../src/promo.mjs';

test('不同 kind 同活动编号互斥', () => {
  const a = { id: 1, kind: 'a', campaignId: 'C1' };
  const b = { id: 2, kind: 'b', campaignId: 'C1' };
  assert.equal(conflictReason(a, b), 'same_campaign');
  assert.equal(stack([a, b]).length, 1);
});

test('同 kind 不同活动仍互斥', () => {
  const a = { id: 1, kind: 'a', campaignId: 'C1' };
  const b = { id: 2, kind: 'a', campaignId: 'C2' };
  assert.equal(conflictReason(a, b), 'same_kind');
  assert.equal(stack([a, b]).length, 1);
});

test('不同 kind 不同活动可叠加', () => {
  const a = { id: 1, kind: 'a', campaignId: 'C1' };
  const b = { id: 2, kind: 'b', campaignId: 'C2' };
  assert.equal(conflictReason(a, b), null);
  assert.equal(stack([a, b]).length, 2);
});
