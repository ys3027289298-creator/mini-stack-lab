
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daily, tiered, refund, ceilCents } from '../src/proration.mjs';

test('按天折算', () => {
  assert.equal(daily(30, 0, 30 * 86400000).days, 30);
});
test('折算金额', () => {
  assert.equal(daily(30, 0, 15 * 86400000).amount, 15);
});
test('阶梯单价累加', () => {
  const r = tiered(15, [{ upTo: 10, price: 1 }, { upTo: 20, price: 2 }]);
  assert.equal(r.total, 20);
});
test('未用量剩余', () => {
  assert.equal(tiered(5, [{ upTo: 10, price: 1 }]).left, 0);
});
test('超出最高档', () => {
  assert.ok(tiered(100, [{ upTo: 10, price: 1 }]).left > 0);
});
test('未使用全退', () => {
  assert.equal(refund(100, 0, 30).refund, 100);
});
test('已用一半退一半', () => {
  assert.equal(refund(100, 15, 30).refund, 50);
});
test('全部用完不退', () => {
  assert.equal(refund(100, 30, 30).refund, 0);
});
test('进位到分', () => {
  assert.equal(ceilCents(0.011), 0.02);
});
