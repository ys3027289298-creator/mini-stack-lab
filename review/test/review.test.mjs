
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregate, suspicious, positiveRate, distribution } from '../src/review.mjs';

test('空列表平均为零', () => {
  assert.equal(aggregate([]).avg, null);
});
test('简单平均', () => {
  assert.equal(aggregate([{ score: 4 }, { score: 2 }]).avg, 3);
});
test('按来源加权', () => {
  const r = aggregate([{ score: 5, source: 'a' }, { score: 1, source: 'b' }], { weights: { a: 3, b: 1 } });
  assert.equal(r.avg, 4);
});
test('计数', () => {
  assert.equal(aggregate([{ score: 1 }, { score: 1 }]).count, 2);
});
test('短时间连续差评被标记', () => {
  const list = Array.from({ length: 3 }, (_, i) => ({ user: 'u', at: i * 1000, score: 1 }));
  assert.equal(suspicious(list).length, 1);
});
test('正常分散差评不标记', () => {
  const list = Array.from({ length: 3 }, (_, i) => ({ user: 'u', at: i * 120000, score: 1 }));
  assert.equal(suspicious(list).length, 0);
});
test('不同用户不合并', () => {
  const list = [{ user: 'a', at: 0, score: 1 }, { user: 'b', at: 10, score: 1 }, { user: 'c', at: 20, score: 1 }];
  assert.equal(suspicious(list).length, 0);
});
test('好评率排除未评分', () => {
  const r = positiveRate([{ score: 5 }, { score: 0 }]);
  assert.equal(r, 1);
});
test('全未评分返回 null', () => {
  assert.equal(positiveRate([{ score: 0 }]), null);
});
test('好评率计算', () => {
  const r = positiveRate([{ score: 5 }, { score: 1 }]);
  assert.equal(r, 0.5);
});
test('分布计数', () => {
  const d = distribution([{ score: 1 }, { score: 5 }, { score: 5 }]);
  assert.equal(d[0], 1);
  assert.equal(d[4], 2);
});
test('分布总数为评分条数', () => {
  const d = distribution([{ score: 3 }, { score: 4 }]);
  assert.equal(d.reduce((a, b) => a + b, 0), 2);
});
