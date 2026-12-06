
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { earn, spend, expire, level, createLedger, totalEarned, balanceOf } from '../src/points.mjs';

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

const DAY = 86400000;

test('账本：获得后余额与累计一致', () => {
  const L = createLedger({ now: () => 0 });
  L.earn(100, { at: 0, expireAt: DAY });
  assert.equal(L.balance.available, 100);
  assert.equal(L.totalEarned, 100);
});

test('账本：每一笔获得有自己的有效期', () => {
  const L = createLedger();
  L.earn(100, { at: 0, expireAt: DAY });
  L.earn(50, { at: 0, expireAt: 3 * DAY });
  assert.deepEqual(L.lots(0).map((l) => l.expireAt), [DAY, 3 * DAY]);
});

test('账本：先到期先出', () => {
  const L = createLedger();
  L.earn(50, { at: 0, expireAt: 3 * DAY });
  L.earn(50, { at: 0, expireAt: DAY });
  const r = L.spend(30, { at: 0 });
  assert.equal(r.entry.allocations[0].lot, L.lots(0)[1].id);
});

test('账本：消费不碰已到期的记录', () => {
  const L = createLedger({ now: () => DAY / 2 });
  L.earn(50, { at: 0, expireAt: DAY });
  L.earn(100, { at: 0, expireAt: 5 * DAY });
  assert.equal(L.balance.available, 150);
  assert.equal(L.spend(100, { at: 2 * DAY }).ok, true);
});

test('账本：过期落一条记录，余额不重复扣', () => {
  const L = createLedger({ now: () => 2 * DAY });
  L.earn(100, { at: 0, expireAt: DAY });
  const r = L.expire(2 * DAY);
  assert.equal(r.expired, 100);
  assert.equal(L.history().filter((e) => e.type === 'expire').length, 1);
  assert.equal(L.balance.available, 0);
  assert.equal(L.balance.expired, 0);
});

test('账本：过期清理幂等', () => {
  const L = createLedger({ now: () => 2 * DAY });
  L.earn(100, { at: 0, expireAt: DAY });
  L.expire(2 * DAY);
  assert.equal(L.expire(2 * DAY).expired, 0);
});

test('账本：过期不掉等级，等级按累计获得', () => {
  const L = createLedger({ now: () => 2 * DAY, thresholds: [0, 100, 500, 2000] });
  L.earn(600, { at: 0, expireAt: DAY });
  L.expire(2 * DAY);
  assert.equal(L.balance.available, 0);
  assert.equal(L.totalEarned, 600);
  assert.equal(L.level.level, 2);
});

test('账本：消费不掉等级', () => {
  const L = createLedger({ now: () => DAY });
  L.earn(600, { at: 0, expireAt: 30 * DAY });
  L.spend(600, { at: DAY });
  assert.equal(L.balance.available, 0);
  assert.equal(L.level.level, 2);
});

test('账本：冲正记新记录，不改原记录', () => {
  const L = createLedger({ now: () => DAY });
  const e = L.earn(100, { at: 0, ref: 'order-1' }).entry;
  const before = L.history().length;
  const r = L.reverse(e.id, { amount: 100, at: DAY, reason: 'order refunded' });
  assert.equal(r.ok, true);
  assert.equal(L.history().length, before + 1);
  assert.equal(L.history()[0].amount, 100);
  assert.equal(L.totalEarned, 0);
});

test('账本：冲正后等级按净累计', () => {
  const L = createLedger({ now: () => DAY, thresholds: [0, 100, 500, 2000] });
  L.earn(600, { at: 0, expireAt: 30 * DAY });
  const lot = L.lots()[0];
  L.reverse(lot.id, { amount: 600, at: DAY });
  assert.equal(L.level.level, 0);
});

test('账本：冲正不能超过未冲正部分', () => {
  const L = createLedger({ now: () => 0 });
  const e = L.earn(100, { at: 0 }).entry;
  L.reverse(e.id, { amount: 60 });
  assert.equal(L.reverse(e.id, { amount: 60 }).reason, 'exceeds');
  assert.equal(L.reverse(e.id, { amount: 40 }).ok, true);
});

test('账本：先消费后冲正变成欠款', () => {
  const L = createLedger({ now: () => 2 * DAY });
  const e = L.earn(100, { at: 0, expireAt: 30 * DAY }).entry;
  L.spend(100, { at: DAY });
  L.reverse(e.id, { at: 2 * DAY });
  assert.equal(L.balance.available, 0);
  assert.equal(L.balance.debt, 100);
});

test('账本：余额不足按可用余额判', () => {
  const L = createLedger({ now: () => 2 * DAY });
  L.earn(100, { at: 0, expireAt: DAY });
  assert.equal(L.spend(100, { at: 2 * DAY }).reason, 'insufficient');
});

test('账本：同一关联号只记一次', () => {
  const L = createLedger({ now: () => 0 });
  L.earn(100, { at: 0, ref: 'x' });
  const again = L.earn(100, { at: 0, ref: 'x' });
  assert.equal(again.replay, true);
  assert.equal(L.history().length, 1);
});

test('账本：累计等于正向减冲正', () => {
  const entries = [
    { id: 'a', type: 'earn', amount: 100 },
    { id: 'b', type: 'earn', amount: 50 },
    { id: 'c', type: 'reverse', amount: 30, lot: 'a' },
    { id: 'd', type: 'spend', amount: 20, allocations: [{ lot: 'b', amount: 20 }] },
  ];
  assert.equal(totalEarned(entries), 120);
  assert.equal(balanceOf(entries, 0).available, 100);
});
