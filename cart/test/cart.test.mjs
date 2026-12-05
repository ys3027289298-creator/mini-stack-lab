
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCart } from '../src/cart.mjs';

test('加入商品', () => {
  const c = createCart();
  assert.equal(c.add('a', 2).qty, 2);
});
test('同规格合并', () => {
  const c = createCart();
  c.add('a', 1, { spec: 'red' });
  assert.equal(c.add('a', 2, { spec: 'red' }).qty, 3);
});
test('不同规格分开', () => {
  const c = createCart();
  c.add('a', 1, { spec: 'red' });
  c.add('a', 1, { spec: 'blue' });
  assert.equal(c.size, 2);
});
test('超库存拒绝', () => {
  const c = createCart();
  assert.equal(c.add('a', 5, { stock: 3 }).reason, 'no_stock');
});
test('非法数量拒绝', () => {
  assert.equal(createCart().add('a', 0).reason, 'bad_qty');
});
test('金额按分算', () => {
  const c = createCart();
  c.add('a', 3, { price: 0.1 });
  assert.equal(c.total().cents, 30);
});
test('移除商品', () => {
  const c = createCart();
  c.add('a', 1);
  const k = c.list()[0].key;
  assert.equal(c.remove(k), true);
  assert.equal(c.size, 0);
});
test('清理下架商品', () => {
  const c = createCart();
  c.add('a', 1);
  const removed = c.sweep(() => ({ ok: false, reason: 'offline' }));
  assert.equal(removed[0].reason, 'offline');
});
test('库存不足时降数量', () => {
  const c = createCart();
  c.add('a', 5);
  c.sweep(() => ({ ok: true, stock: 2 }));
  assert.equal(c.list()[0].qty, 2);
});
test('支持整数分快照价', () => {
  const c = createCart();
  c.add('a', 1, { priceCents: 3990 });
  assert.equal(c.total().cents, 3990);
  assert.equal(c.total().amount, 39.9);
});
test('合并数量时保留首次加入的快照价', () => {
  const c = createCart();
  c.add('a', 1, { price: 39.9 });
  c.add('a', 2); // 本次不带价格，不应把快照价冲成 0
  const line = c.list()[0];
  assert.equal(line.qty, 3);
  assert.equal(line.priceCents, 3990);
  assert.equal(c.total().cents, 3990 * 3);
});
test('再次加购显式带新价时以新价为快照', () => {
  const c = createCart();
  c.add('a', 1, { priceCents: 3990 });
  c.add('a', 1, { priceCents: 4290 });
  assert.equal(c.list()[0].priceCents, 4290);
  assert.equal(c.total().cents, 4290 * 2);
});
test('多件 39.9 累加在分上不丢精度', () => {
  const c = createCart();
  for (let i = 0; i < 20; i++) c.add(`s${i}`, 1, { priceCents: 3990 });
  assert.equal(c.total().cents, 3990 * 20);
});
