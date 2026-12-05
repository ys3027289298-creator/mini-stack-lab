
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { push, advance, duration, stale } from '../src/logistics.mjs';

test('新增轨迹', () => {
  assert.equal(push([], { at: 1, desc: 'a' }).ok, true);
});
test('重复轨迹被拒', () => {
  assert.equal(push([{ at: 1, desc: 'a' }], { at: 1, desc: 'a' }).reason, 'duplicate');
});
test('轨迹按时间排序', () => {
  const r = push([{ at: 5, desc: 'b' }], { at: 1, desc: 'a' });
  assert.equal(r.track[0].at, 1);
});
test('状态前进', () => {
  assert.equal(advance('picked', 'in_transit').ok, true);
});
test('状态回退被拒', () => {
  assert.equal(advance('in_transit', 'picked').reason, 'regress');
});
test('未知状态被拒', () => {
  assert.equal(advance('created', 'lost').reason, 'unknown_state');
});
test('时效计算', () => {
  const r = duration([{ at: 0, type: 'pick' }, { at: 1000, type: 'sign' }]);
  assert.equal(r.ms, 1000);
});
test('轨迹不足返回 null', () => {
  assert.equal(duration([{ at: 0 }]).ms, null);
});
test('排除异常停留', () => {
  const r = duration([{ at: 0, type: 'pick' }, { at: 5000, type: 'exception' }, { at: 1000, type: 'sign' }]);
  assert.equal(r.ms, 1000);
});
const H = 3600000;
test('长期无更新判异常', () => {
  assert.equal(stale([{ at: 0 }], 100 * H).stale, true);
});
test('近期有更新不判异常', () => {
  assert.equal(stale([{ at: 100 * H }], 101 * H).stale, false);
});
test('无轨迹不算异常', () => {
  assert.equal(stale([], 100 * H).reason, 'no_track');
});
