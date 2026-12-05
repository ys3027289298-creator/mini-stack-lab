
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { level, adjust, benefit, expired } from '../src/member.mjs';

test('零成长值是最低等级', () => {
  assert.equal(level(0).level, 0);
});
test('达到门槛升级', () => {
  assert.equal(level(500).level, 1);
});
test('给出距下一级的差', () => {
  assert.equal(level(100).gap, 400);
});
test('最高级无下一级', () => {
  assert.equal(level(99999).next, null);
});
test('消费增加成长值', () => {
  assert.equal(adjust(100, 50).exp, 150);
});
test('退款扣减但不掉级', () => {
  const r = adjust(600, -500);
  assert.equal(r.exp, 500);
});
test('扣减被夹住时标记', () => {
  assert.equal(adjust(600, -500).clamped, true);
});
test('增加不夹', () => {
  assert.equal(adjust(100, 1).clamped, false);
});
test('权益按等级取', () => {
  const t = { 0: { a: 1 }, 1: { a: 2 } };
  assert.equal(benefit(t, 1, 'a').value, 2);
});
test('等级没有该权益时向下找', () => {
  const t = { 0: { a: 1 }, 1: {} };
  assert.equal(benefit(t, 1, 'a').value, 1);
});
test('都没有返回 null', () => {
  assert.equal(benefit({ 0: {} }, 0, 'x').value, null);
});
test('未到期', () => {
  assert.equal(expired(0, 1000).expired, false);
});
test('到期', () => {
  assert.equal(expired(0, 400 * 86400000).expired, true);
});
