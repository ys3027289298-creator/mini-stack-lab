
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProgress, createNotifier } from '../src/progress.mjs';

test('初始 pending', () => {
  assert.equal(createProgress(10).snapshot().state, 'pending');
});
test('推进后 running', () => {
  const p = createProgress(10);
  p.advance(2);
  assert.equal(p.snapshot().state, 'running');
  assert.equal(p.snapshot().percent, 20);
});
test('到达总量变 done', () => {
  const p = createProgress(10);
  p.advance(10);
  assert.equal(p.snapshot().state, 'done');
  assert.equal(p.snapshot().percent, 100);
});
test('超额推进不越界', () => {
  const p = createProgress(10);
  p.advance(99);
  assert.equal(p.snapshot().done, 10);
});
test('失败状态', () => {
  const p = createProgress(10);
  p.advance(1); p.fail('db');
  assert.equal(p.snapshot().state, 'failed');
  assert.equal(p.snapshot().reason, 'db');
});
test('完成后不再推进', () => {
  const p = createProgress(5);
  p.advance(5); p.advance(1);
  assert.equal(p.snapshot().done, 5);
});
test('续传保留进度', () => {
  const p = createProgress(10);
  p.resumeFrom({ done: 4 });
  assert.equal(p.snapshot().done, 4);
  assert.equal(p.snapshot().state, 'running');
});
test('续传非法值被忽略', () => {
  const p = createProgress(10);
  p.resumeFrom({ done: 99 });
  assert.equal(p.snapshot().done, 0);
});
test('完成通知只触发一次', () => {
  const n = createNotifier();
  let c = 0;
  assert.equal(n.once('k', () => c++), true);
  assert.equal(n.once('k', () => c++), false);
  assert.equal(c, 1);
});
