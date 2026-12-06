
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createThumbCache, thumbKey, DEFAULT_THUMB_TTL_MS } from '../src/thumbcache.mjs';

const HOUR = 3600_000;

test('默认 TTL 是 24 小时', () => {
  assert.equal(DEFAULT_THUMB_TTL_MS, 24 * HOUR);
});

test('写入后命中，带回源图哈希与命中次数', () => {
  let t = 0;
  const cache = createThumbCache({ now: () => t });
  cache.put('p1:thumb', { hash: 'h-a', at: 0 });
  const got = cache.get('p1:thumb');
  assert.equal(got.hash, 'h-a');
  assert.equal(got.hits, 1);
  assert.equal(cache.get('p1:thumb').hits, 2);
});

test('未写入的键返回 null', () => {
  const cache = createThumbCache();
  assert.equal(cache.get('nope'), null);
  assert.equal(cache.inspect('nope').state, 'missing');
});

test('24 小时内的缓存仍然新鲜', () => {
  let t = 0;
  const cache = createThumbCache({ now: () => t });
  cache.put('p1', { hash: 'h', at: 0 });
  t = 23 * HOUR + 59 * 60_000;
  assert.equal(cache.get('p1')?.hash, 'h');
  assert.equal(cache.isFresh('p1', t), true);
});

test('恰好 24 小时按未过期处理（边界含等号）', () => {
  const cache = createThumbCache();
  cache.put('p1', { hash: 'h', at: 1000 });
  assert.equal(cache.inspect('p1', 1000 + DEFAULT_THUMB_TTL_MS).state, 'fresh');
});

test('超过 24 小时返回 null 并删除旧条目', () => {
  let t = 0;
  const cache = createThumbCache({ now: () => t });
  cache.put('p1', { hash: 'old-compliant', at: 0 });
  t = DEFAULT_THUMB_TTL_MS + 1;
  assert.equal(cache.get('p1'), null);
  assert.equal(cache.size(), 0);
  assert.equal(cache.inspect('p1').state, 'missing');
});

test('过期探查给出 expired 且保留条目供排查', () => {
  const cache = createThumbCache({ ttlMs: 100 });
  cache.put('p1', { hash: 'h', at: 0 });
  const r = cache.inspect('p1', 101);
  assert.equal(r.state, 'expired');
  assert.equal(r.entry.hash, 'h');
});

test('自定义 TTL 生效', () => {
  const cache = createThumbCache({ ttlMs: 5000 });
  cache.put('p1', { hash: 'h', at: 0 });
  assert.equal(cache.isFresh('p1', 4999), true);
  assert.equal(cache.isFresh('p1', 5001), false);
});

test('purgeExpired 只清过期条目并返回数量', () => {
  let t = 1500;
  const cache = createThumbCache({ ttlMs: 1000, now: () => t });
  cache.put('fresh', { hash: 'f', at: 1400 }); // 年龄 100，未过期
  cache.put('stale', { hash: 's', at: 0 }); // 年龄 1500，已过期
  const removed = cache.purgeExpired();
  assert.equal(removed, 1);
  assert.equal(cache.size(), 1);
  assert.equal(cache.get('fresh')?.hash, 'f');
});

test('ageMs 给出条目年龄', () => {
  const cache = createThumbCache();
  cache.put('p1', { hash: 'h', at: 100 });
  assert.equal(cache.ageMs('p1', 600), 500);
  assert.equal(cache.ageMs('x', 600), null);
});

test('thumbKey 统一商品与尺寸的缓存键', () => {
  assert.equal(thumbKey('p1'), 'p1:thumb');
  assert.equal(thumbKey('p1', 'large'), 'p1:large');
});

test('事故场景：TTL 内商家换图后缓存仍返回旧图哈希——这正是必须再做哈希比对的原因', () => {
  let t = 0;
  const cache = createThumbCache({ now: () => t });
  const oldHash = 'sha-of-compliant-image-A';
  cache.put(thumbKey('p1'), { hash: oldHash, at: 0 });
  t += 3 * HOUR; // 提交后 3 小时，缓存远未过期
  // 实时上架图已被换成违规图 B，但审核台缓存里还是 A
  const cached = cache.get(thumbKey('p1'));
  assert.equal(cached.hash, oldHash);
  assert.notEqual(cached.hash, 'sha-of-violating-image-B');
});
