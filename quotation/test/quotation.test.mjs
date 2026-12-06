
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lineTotal, subtotal, discount, withTax, valid } from '../src/quotation.mjs';

test('行项按分算', () => {
  assert.equal(lineTotal({ qty: 3, price: 10.5 }), 3150);
});
test('小计累加', () => {
  assert.equal(subtotal([{ qty: 2, price: 5 }, { qty: 1, price: 10 }]), 2000);
});
test('折扣按百分比', () => {
  assert.equal(discount(10000, 10).off, 1000);
});
test('折扣后净值', () => {
  assert.equal(discount(10000, 10).net, 9000);
});
test('折扣超上限被拒', () => {
  assert.equal(discount(10000, 50, { maxPercent: 30 }).reason, 'over_limit');
});
test('负折扣归零', () => {
  assert.equal(discount(10000, -5).off, 0);
});
test('价外加税', () => {
  assert.equal(withTax(10000, 0.13).total, 11300);
});
test('税额单独给出', () => {
  assert.equal(withTax(10000, 0.13).tax, 1300);
});
test('有效期内可用', () => {
  assert.equal(valid({ issuedAt: 0, validDays: 30 }, 86400000).ok, true);
});
test('超有效期不可用', () => {
  assert.equal(valid({ issuedAt: 0, validDays: 1 }, 86400000 * 5).ok, false);
});
test('未配有效期用默认', () => {
  assert.equal(valid({ issuedAt: 0 }, 86400000).ok, true);
});
