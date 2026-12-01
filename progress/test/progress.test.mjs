
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createProgress, createNotifier, createMonotonicProgress, rawPercent, MAX_JUMP, TIME_CAP } from '../src/progress.mjs';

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

// ---- 单调进度条 ----

test('预估总量变大时显示不倒退', () => {
  const p = createMonotonicProgress();
  p.update({ stage: 'parse', done: 5, estimatedTotal: 10 }); // 阶段内 50% → 10
  const before = p.snapshot().percent;
  assert.equal(before, 10);
  // 发现文件要拆片段，总数从 10 涨到 40，分子不变，原始比值降到 2.5%
  p.update({ stage: 'parse', done: 5, estimatedTotal: 40 });
  assert.equal(p.snapshot().percent, before);
});

test('分子分母同时涨时取历史最大值', () => {
  const p = createMonotonicProgress();
  p.update({ stage: 'parse', done: 8, estimatedTotal: 10 }); // 16%
  const high = p.snapshot().percent;
  p.update({ stage: 'parse', done: 9, estimatedTotal: 40 }); // 原始 4.5% < 16%
  assert.equal(p.snapshot().percent, high);
});

test('预估总量只增不减', () => {
  const p = createMonotonicProgress();
  p.update({ stage: 'parse', done: 1, estimatedTotal: 10 });
  p.update({ stage: 'parse', done: 1, estimatedTotal: 5 });
  assert.equal(p.snapshot().estimatedTotal, 10);
});

test('阶段间单次跳变不超过上限', () => {
  const p = createMonotonicProgress();
  p.update({ stage: 'parse', done: 10, estimatedTotal: 10 }); // 走满解析 → 20
  assert.equal(p.snapshot().percent, 20);
  // 直接跳到生成阶段 90%，原始值 95，但单次最多涨 MAX_JUMP
  p.update({ stage: 'generate', done: 9, estimatedTotal: 10 });
  assert.equal(p.snapshot().percent, 20 + MAX_JUMP);
});

test('连续推进时每一步都不倒退且跳变受限', () => {
  const p = createMonotonicProgress();
  let prev = 0;
  for (const u of [
    { stage: 'parse', done: 2, estimatedTotal: 10 },
    { stage: 'parse', done: 2, estimatedTotal: 50 },  // 总量暴涨
    { stage: 'parse', done: 30, estimatedTotal: 50 },
    { stage: 'index', done: 5, estimatedTotal: 10 },
    { stage: 'generate', done: 8, estimatedTotal: 10 },
  ]) {
    const { percent } = p.update(u);
    assert.ok(percent >= prev, `${percent} >= ${prev}`);
    assert.ok(percent <= prev + MAX_JUMP, `${percent} <= ${prev + MAX_JUMP}`);
    prev = percent;
  }
});

test('时间估算兜底：工作量失真时按已用时间走', () => {
  // 首阶段占九成时间，工作量几乎没动，但时间已过一半
  const pct = rawPercent({ stage: 'parse', done: 1, estimatedTotal: 100, elapsedMs: 5000, estimatedTotalMs: 10000 });
  assert.equal(Math.floor(pct), 50);
});

test('时间估算在完成前夹到九成', () => {
  const pct = rawPercent({ stage: 'parse', done: 1, estimatedTotal: 100, elapsedMs: 9900, estimatedTotalMs: 10000 });
  assert.equal(pct, TIME_CAP);
});

test('完成后显示 100', () => {
  const p = createMonotonicProgress();
  p.update({ stage: 'parse', done: 1, estimatedTotal: 10 });
  const s = p.finish();
  assert.equal(s.percent, 100);
  assert.equal(s.state, 'done');
  assert.equal(p.update({ stage: 'generate', done: 1, estimatedTotal: 1 }).percent, 100);
});

test('同一份任务状态重算两次结果相同', () => {
  const state = { stage: 'index', done: 7, estimatedTotal: 13, elapsedMs: 1234, estimatedTotalMs: 5000 };
  assert.equal(rawPercent(state), rawPercent(state));
  const seq = [
    { stage: 'parse', done: 3, estimatedTotal: 10 },
    { stage: 'parse', done: 3, estimatedTotal: 30 },
    { stage: 'index', done: 1, estimatedTotal: 5, elapsedMs: 800, estimatedTotalMs: 4000 },
  ];
  const run = () => {
    const p = createMonotonicProgress();
    return seq.map(u => p.update(u).percent);
  };
  assert.deepEqual(run(), run());
});

test('续传恢复高水位，重连后不倒退', () => {
  const p = createMonotonicProgress();
  p.update({ stage: 'parse', done: 10, estimatedTotal: 10 }); // 20
  const saved = p.snapshot();
  const q = createMonotonicProgress();
  q.resumeFrom(saved);
  assert.equal(q.snapshot().percent, saved.percent);
  // 重连后第一条上报的原始值低于高水位，显示仍不倒退
  q.update({ stage: 'parse', done: 1, estimatedTotal: 10 });
  assert.equal(q.snapshot().percent, saved.percent);
});
