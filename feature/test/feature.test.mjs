
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSnapshot, resolveLocal, evaluate } from '../src/feature.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('初始快照', () => {
  const s = createSnapshot({ flags: { a: true }, version: 3 });
  assert.equal(s.get().flags.a, true);
  assert.equal(s.version, 3);
});
test('高版本可覆盖', () => {
  const s = createSnapshot({ version: 1 });
  assert.equal(s.apply({ flags: {}, version: 2 }).ok, true);
});
test('低版本被拒', () => {
  const s = createSnapshot({ version: 5 });
  assert.equal(s.apply({ flags: {}, version: 3 }).reason, 'stale');
});
test('同版本可覆盖', () => {
  const s = createSnapshot({ version: 2 });
  assert.equal(s.apply({ flags: {}, version: 2 }).ok, true);
});
test('过期判定', () => {
  const c = clock();
  const s = createSnapshot({ now: c.now });
  c.tick(100000);
  assert.equal(s.isExpired({ maxAgeMs: 60000 }), true);
});
test('未过期', () => {
  assert.equal(createSnapshot().isExpired({ maxAgeMs: 60000 }), false);
});

test('本地新鲜直接用', () => {
  const r = resolveLocal({ local: { a: 1 }, remote: null, isExpired: false });
  assert.equal(r.refresh, false);
});
test('本地过期用远端', () => {
  const r = resolveLocal({ local: { a: 1 }, remote: { a: 2 }, isExpired: true });
  assert.equal(r.use.a, 2);
});
test('本地过期且无远端先兜底再刷新', () => {
  const r = resolveLocal({ local: { a: 1 }, remote: null, isExpired: true });
  assert.equal(r.refresh, true);
});
test('都没有要刷新', () => {
  assert.equal(resolveLocal({ local: null, remote: null, isExpired: true }).use, null);
});

test('布尔开关', () => {
  assert.equal(evaluate(true), true);
});
test('缺定义默认关', () => {
  assert.equal(evaluate(undefined), false);
});
test('百分比命中', () => {
  assert.equal(evaluate({ percent: 50 }, 'u', () => 20), true);
});
test('百分比未命中', () => {
  assert.equal(evaluate({ percent: 50 }, 'u', () => 80), false);
});
test('百分比但无用户默认关', () => {
  assert.equal(evaluate({ percent: 100 }, null), false);
});
