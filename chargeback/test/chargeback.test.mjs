
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deadline, requiredEvidence, complete, expected } from '../src/chargeback.mjs';

test('时限按天算', () => {
  assert.equal(deadline(0).due, 7 * 86400000);
});
test('可配置天数', () => {
  assert.equal(deadline(0, { days: 3 }).due, 3 * 86400000);
});
test('欺诈类证据', () => {
  assert.ok(requiredEvidence('fraud').includes('授权记录'));
});
test('未知原因给兜底证据', () => {
  assert.deepEqual(requiredEvidence('x'), ['交易凭证']);
});
test('证据齐全', () => {
  assert.equal(complete('fraud', requiredEvidence('fraud')).ok, true);
});
test('缺证据被列出', () => {
  assert.ok(complete('fraud', []).missing.length > 0);
});
test('缺一项也算不齐', () => {
  const need = requiredEvidence('duplicate');
  assert.equal(complete('duplicate', need.slice(1)).ok, false);
});
test('高胜率应争取', () => {
  assert.equal(expected('fraud', { fraud: { win: 8, total: 10 } }).fight, true);
});
test('低胜率考虑认赔', () => {
  assert.equal(expected('fraud', { fraud: { win: 1, total: 10 } }).fight, false);
});
test('无历史时倾向争取', () => {
  assert.equal(expected('fraud', {}).fight, true);
});
