
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bucket, assign, compare, minSamples } from '../src/canary.mjs';

test('分桶稳定', () => {
  assert.equal(bucket('u1'), bucket('u1'));
});
test('分桶在范围内', () => {
  const b = bucket('u1');
  assert.ok(b >= 0 && b < 10000);
});
test('0 比例全走稳定', () => {
  assert.equal(assign('u1', 0), 'stable');
});
test('100 比例全走灰度', () => {
  assert.equal(assign('u1', 100), 'canary');
});
test('同一用户多次分配一致', () => {
  const a = assign('u42', 30);
  for (let i = 0; i < 20; i++) assert.equal(assign('u42', 30), a);
});
test('指标无差异不回滚', () => {
  const r = compare({ err: 0.01 }, { err: 0.01 });
  assert.equal(r.rollback, false);
});
test('指标超标回滚', () => {
  const r = compare({ err: 0.05 }, { err: 0.01 });
  assert.equal(r.rollback, true);
  assert.deepEqual(r.bad, ['err']);
});
test('非数值字段被跳过', () => {
  const r = compare({ name: 'x' }, { name: 'y' });
  assert.equal(r.rollback, false);
});
test('效应越小样本越多', () => {
  assert.ok(minSamples(0.01) > minSamples(0.1));
});
test('零效应返回 -1', () => {
  assert.equal(minSamples(0), -1);
});
