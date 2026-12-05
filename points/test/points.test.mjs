
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { earn, spend, expire, level } from '../src/points.mjs';

test('正常获得', () => {
  assert.equal(earn({ todayEarned: 0 }, 100).got, 100);
});
test('超过日上限被截断', () => {
  const r = earn({ todayEarned: 950 }, 100, { dailyCap: 1000 });
  assert.equal(r.got, 50);
  assert.equal(r.capped, true);
});
test('已达上限不再获得', () => {
  assert.equal(earn({ todayEarned: 1000 }, 100).reason, 'capped');
});
test('按最早过期先扣', () => {
  const r = spend([{ id: 'a', points: 50, expireAt: 200 }, { id: 'b', points: 50, expireAt: 100 }], 30);
  assert.equal(r.used[0].bucket, 'b');
});
test('跨多个桶扣', () => {
  const r = spend([{ id: 'a', points: 10, expireAt: 1 }, { id: 'b', points: 10, expireAt: 2 }], 15);
  assert.equal(r.used.length, 2);
});
test('余额不足拒绝', () => {
  assert.equal(spend([{ id: 'a', points: 5, expireAt: 1 }], 10).reason, 'insufficient');
});
test('非法金额拒绝', () => {
  assert.equal(spend([], 0).reason, 'bad_amount');
});
test('过期清理', () => {
  const r = expire([{ id: 'a', points: 10, expireAt: 50 }], 100);
  assert.equal(r.expired, 10);
});
test('未到期不清理', () => {
  assert.equal(expire([{ id: 'a', points: 10, expireAt: 500 }], 100).expired, 0);
});
test('冻结的不过期', () => {
  assert.equal(expire([{ id: 'a', points: 10, expireAt: 50, frozen: true }], 100).expired, 0);
});
test('按累计获得算等级', () => {
  assert.equal(level(600).level, 2);
});
test('不足一级门槛', () => {
  assert.equal(level(50).level, 0);
});
test('给出距下一级所需', () => {
  assert.equal(level(50).toNext, 50);
});
test('最高级无下一级', () => {
  assert.equal(level(99999).toNext, 0);
});
