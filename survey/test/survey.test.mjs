
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { next, validate, progress, dedupe } from '../src/survey.mjs';

const QS = [
  { id: 'q1', jump: { yes: 2 } },
  { id: 'q2' },
  { id: 'q3' },
];
test('顺序往下', () => {
  assert.equal(next(QS, { q1: 'no' }, 0).index, 1);
});
test('按规则跳转', () => {
  assert.equal(next(QS, { q1: 'yes' }, 0).index, 2);
});
test('最后一题结束', () => {
  assert.deepEqual(next(QS, {}, 2), { end: true });
});
test('越界返回结束', () => {
  assert.deepEqual(next(QS, {}, 99), { end: true });
});
test('必答未填被发现', () => {
  const r = validate([{ id: 'a', required: true }], {}, new Set(['a']));
  assert.deepEqual(r.missing, ['a']);
});
test('未访问的题不算未答', () => {
  const r = validate([{ id: 'a', required: true }], {}, new Set());
  assert.equal(r.ok, true);
});
test('空数组算未填', () => {
  const r = validate([{ id: 'a', required: true }], { a: [] }, new Set(['a']));
  assert.equal(r.ok, false);
});
test('填了就算通过', () => {
  const r = validate([{ id: 'a', required: true }], { a: 'x' }, new Set(['a']));
  assert.equal(r.ok, true);
});
test('非必答不校验', () => {
  const r = validate([{ id: 'a' }], {}, new Set(['a']));
  assert.equal(r.ok, true);
});
test('进度按已访问算', () => {
  const p = progress(QS, new Set(['q1']));
  assert.equal(p.done, 1);
});
test('进度比例', () => {
  const p = progress(QS, new Set(['q1', 'q2']));
  assert.equal(p.ratio, 1);
});
test('重复提交保留最后', () => {
  const r = dedupe([{ user: 'u', at: 100, v: 1 }, { user: 'u', at: 200, v: 2 }]);
  assert.equal(r[0].v, 2);
});
test('更新被标记', () => {
  const r = dedupe([{ user: 'u', at: 100 }, { user: 'u', at: 200 }]);
  assert.equal(r[0].updated, true);
});
