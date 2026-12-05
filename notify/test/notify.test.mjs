
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCenter } from '../src/notify.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('推送一条', () => {
  const c = createCenter();
  assert.equal(c.push({ key: 'a', title: 'x' }).merged, false);
});
test('同 key 窗口内合并', () => {
  const cl = clock();
  const c = createCenter({ now: cl.now, mergeMs: 100 });
  c.push({ key: 'a', title: 'x' });
  cl.tick(50);
  assert.equal(c.push({ key: 'a', title: 'y' }).merged, true);
  assert.equal(c.all()[0].count, 2);
});
test('窗口外同 key 被拒', () => {
  const cl = clock();
  const c = createCenter({ now: cl.now, mergeMs: 100 });
  c.push({ key: 'a' });
  cl.tick(200);
  assert.equal(c.push({ key: 'a' }).reason, 'duplicate');
});
test('不同 key 独立', () => {
  const c = createCenter();
  c.push({ key: 'a' }); c.push({ key: 'b' });
  assert.equal(c.all().length, 2);
});
test('按通道过滤', () => {
  const c = createCenter();
  c.push({ channel: 'chat' }); c.push({ channel: 'system' });
  assert.equal(c.forChannel('chat').length, 1);
});
test('通道配额截断', () => {
  const c = createCenter();
  for (let i = 0; i < 5; i++) c.push({ channel: 'chat' });
  assert.equal(c.forChannel('chat', 2).length, 2);
});
test('未读数', () => {
  const c = createCenter();
  c.push({ channel: 'chat' }); c.push({ channel: 'chat' });
  assert.equal(c.unread('chat'), 2);
});
test('标记已读后未读减少', () => {
  const c = createCenter();
  const r = c.push({ channel: 'chat' });
  c.markRead(r.id);
  assert.equal(c.unread('chat'), 0);
});
test('清空通道', () => {
  const c = createCenter();
  c.push({ channel: 'chat' }); c.push({ channel: 'sys' });
  c.clear('chat');
  assert.equal(c.all().length, 1);
});
