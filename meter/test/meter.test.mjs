
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregate, dedupe, late, snapshot } from '../src/meter.mjs';

test('按键聚合', () => {
  assert.equal(aggregate([{ key: 'a' }, { key: 'a' }])[0].qty, 2);
});
test('数量字段累加', () => {
  assert.equal(aggregate([{ key: 'a', qty: 5 }])[0].qty, 5);
});
test('不同键分开', () => {
  assert.equal(aggregate([{ key: 'a' }, { key: 'b' }]).length, 2);
});
test('重复事件被去掉', () => {
  assert.equal(dedupe([{ id: 1 }, { id: 1 }]).length, 1);
});
test('不同事件保留', () => {
  assert.equal(dedupe([{ id: 1 }, { id: 2 }]).length, 2);
});
test('超过窗口算迟到', () => {
  assert.equal(late({ at: 0 }, 99999999).late, true);
});
test('窗口内不算迟到', () => {
  assert.equal(late({ at: 0 }, 1000).late, false);
});
test('快照总额', () => {
  assert.equal(snapshot([{ qty: 1 }, { qty: 2 }]).total, 3);
});
test('快照标记冻结', () => {
  assert.equal(snapshot([]).frozen, true);
});
