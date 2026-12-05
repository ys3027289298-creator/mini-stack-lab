
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rank, merge, accept, unanswered } from '../src/qa.mjs';

test('采纳的排最前', () => {
  const r = rank([{ id: 1, up: 100 }, { id: 2, accepted: true }]);
  assert.equal(r[0].id, 2);
});
test('按赞减踩排', () => {
  const r = rank([{ id: 1, up: 1, down: 5 }, { id: 2, up: 3 }]);
  assert.equal(r[0].id, 2);
});
test('同分按时间新在前', () => {
  const r = rank([{ id: 1, at: 100 }, { id: 2, at: 200 }]);
  assert.equal(r[0].id, 2);
});
test('相似问题归并', () => {
  const g = merge([{ id: 1, text: '如何重置密码' }, { id: 2, text: '如何重置密码' }]);
  assert.equal(g.length, 1);
});
test('不相似不归并', () => {
  assert.equal(merge([{ id: 1, text: '如何重置密码' }, { id: 2, text: '发票怎么开' }]).length, 2);
});
test('归并保留回答多的为主', () => {
  const g = merge([{ id: 1, text: 'abc', answers: 1 }, { id: 2, text: 'abc', answers: 5 }]);
  assert.equal(g[0].main, 2);
});
test('采纳成功记录前一个', () => {
  const r = accept({ answers: ['a', 'b'], acceptedId: 'a' }, 'b');
  assert.equal(r.previous, 'a');
});
test('重复采纳被拒', () => {
  assert.equal(accept({ answers: ['a'], acceptedId: 'a' }, 'a').reason, 'already');
});
test('采纳不存在的答案被拒', () => {
  assert.equal(accept({ answers: ['a'] }, 'z').reason, 'not_found');
});
test('超时未答要提醒', () => {
  const r = unanswered([{ id: 1, answers: 0, at: 0 }], 2 * 86400000);
  assert.deepEqual(r, [1]);
});
test('已提醒过不再提醒', () => {
  assert.equal(unanswered([{ id: 1, answers: 0, at: 0, remindedAt: 1 }], 2 * 86400000).length, 0);
});
test('有回答的不提醒', () => {
  assert.equal(unanswered([{ id: 1, answers: 2, at: 0 }], 2 * 86400000).length, 0);
});
