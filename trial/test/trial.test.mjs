
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { endsAt, convert, extend, cancel } from '../src/trial.mjs';

test('十四天试用', () => {
  assert.equal(endsAt(0), 14 * 86400000);
});
test('可配置天数', () => {
  assert.equal(endsAt(0, { days: 7 }), 7 * 86400000);
});
test('试用期内转正', () => {
  assert.equal(convert({ startedAt: 0, endsAt: 100 }, 50, {}).chargeNow, true);
});
test('剩余比例', () => {
  assert.equal(convert({ startedAt: 0, endsAt: 100 }, 50, {}).ratio, 0.5);
});
test('首次可延长', () => {
  assert.equal(extend({ endsAt: 0 }, 7).ok, true);
});
test('超过次数不能延长', () => {
  assert.equal(extend({ endsAt: 0, extensions: 1 }, 7).reason, 'over_limit');
});
test('延长后到期时间推后', () => {
  assert.equal(extend({ endsAt: 0 }, 7).endsAt, 7 * 86400000);
});
test('取消不产生欠费', () => {
  assert.equal(cancel({}).billed, 0);
});
test('取消后标记已用掉', () => {
  assert.equal(cancel({}).consumed, true);
});
