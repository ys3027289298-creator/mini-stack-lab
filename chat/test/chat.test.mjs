
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRoom } from '../src/chat.mjs';

test('发送消息', () => {
  const r = createRoom();
  assert.equal(r.send({ from: 'a', text: 'hi', at: 1 }).id, 1);
});
test('按时间排序', () => {
  const r = createRoom();
  r.send({ from: 'a', text: '2', at: 20 });
  r.send({ from: 'b', text: '1', at: 10 });
  assert.equal(r.sorted()[0].text, '1');
});
test('同时间按序号稳定', () => {
  const r = createRoom();
  r.send({ from: 'a', text: 'x', at: 10 });
  r.send({ from: 'b', text: 'y', at: 10 });
  assert.deepEqual(r.sorted().map((m) => m.text), ['x', 'y']);
});
test('同人连发合并', () => {
  const r = createRoom();
  r.send({ from: 'a', text: '1', at: 0 });
  r.send({ from: 'a', text: '2', at: 1000 });
  const m = r.merge();
  assert.equal(m.length, 1);
  assert.equal(m[0].count, 2);
});
test('间隔太远不合并', () => {
  const r = createRoom();
  r.send({ from: 'a', text: '1', at: 0 });
  r.send({ from: 'a', text: '2', at: 120000 });
  assert.equal(r.merge().length, 2);
});
test('不同人不合并', () => {
  const r = createRoom();
  r.send({ from: 'a', text: '1', at: 0 });
  r.send({ from: 'b', text: '2', at: 10 });
  assert.equal(r.merge().length, 2);
});
test('撤回清空内容', () => {
  const r = createRoom();
  const m = r.send({ from: 'a', text: 'x', at: 0 });
  r.revoke(m.id);
  assert.equal(r.sorted()[0].text, '');
});
test('撤回不存在的消息', () => {
  assert.equal(createRoom().revoke(99).reason, 'not_found');
});
test('未读计数', () => {
  const r = createRoom();
  r.send({ from: 'a', text: '1', at: 0 });
  r.send({ from: 'a', text: '2', at: 1 });
  assert.equal(r.unread('b'), 2);
});
test('已读之后未读归零', () => {
  const r = createRoom();
  const m = r.send({ from: 'a', text: '1', at: 0 });
  r.markRead('b', m.id);
  assert.equal(r.unread('b'), 0);
});
test('自己发的不算未读', () => {
  const r = createRoom();
  r.send({ from: 'a', text: '1', at: 0 });
  assert.equal(r.unread('a'), 0);
});
test('撤回的不算未读', () => {
  const r = createRoom();
  const m = r.send({ from: 'a', text: '1', at: 0 });
  r.revoke(m.id);
  assert.equal(r.unread('b'), 0);
});
