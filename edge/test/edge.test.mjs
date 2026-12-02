
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickRegion, budget, coldStartRate, cacheKey } from '../src/edge.mjs';

const regions = [
  { name: 'us', latency: { cn: 200, us: 5 } },
  { name: 'hk', latency: { cn: 20, us: 180 } },
];
test('精确匹配地域', () => {
  assert.equal(pickRegion('us', regions).name, 'us');
});
test('就近选延迟最低', () => {
  assert.equal(pickRegion('cn', regions).name, 'hk');
});
test('无地域列表返回 null', () => {
  assert.equal(pickRegion('us', []), null);
});
test('预算未超', () => {
  const r = budget({ execMs: 10, originMs: 20 }, { totalMs: 100 });
  assert.equal(r.exceeded, false);
  assert.equal(r.left, 70);
});
test('预算超限', () => {
  assert.equal(budget({ coldMs: 100, execMs: 10, originMs: 20 }, { totalMs: 50 }).exceeded, true);
});
test('冷启动：间隔超保活', () => {
  assert.equal(coldStartRate(10000, 5000), 1);
});
test('冷启动：间隔内保活', () => {
  assert.equal(coldStartRate(1000, 5000), 0);
});
test('冷启动非法参数', () => {
  assert.equal(coldStartRate(0, 5000), -1);
});
test('不按地域分键', () => {
  assert.equal(cacheKey('/a'), '/a');
});
test('按地域分键', () => {
  assert.equal(cacheKey('/a', { varyRegion: true, region: 'cn' }), 'cn|/a');
});
test('按地域分键但缺地域返回 null', () => {
  assert.equal(cacheKey('/a', { varyRegion: true }), null);
});
