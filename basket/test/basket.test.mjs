
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { add, invalid, total } from '../src/basket.mjs';

test('新品加入', () => {
  assert.equal(add([], { sku: 'a', price: 1 }).items.length, 1);
});
test('同款合并数量', () => {
  assert.equal(add([{ sku: 'a', qty: 1 }], { sku: 'a' }).items[0].qty, 2);
});
test('合并到上限', () => {
  assert.equal(add([{ sku: 'a', qty: 9 }], { sku: 'a' }, 9).capped, true);
});
test('下架标记失效', () => {
  assert.equal(invalid([{ offShelf: true }])[0].invalid, true);
});
test('零库存失效', () => {
  assert.equal(invalid([{ stock: 0 }])[0].invalid, true);
});
test('正常不算失效', () => {
  assert.equal(invalid([{ stock: 3 }])[0].invalid, false);
});
test('合计跳过失效项', () => {
  const items = invalid([{ sku: 'a', price: 10, qty: 2, stock: 1 }, { sku: 'b', price: 5, qty: 1, stock: 0 }]);
  assert.equal(total(items).cents, 2000);
});
test('空车合计为零', () => {
  assert.equal(total([]).cents, 0);
});
