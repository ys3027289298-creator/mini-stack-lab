
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCart, MAX_QTY } from '../src/cart.mjs';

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

// 一、数量截断
test('超上限截断并告知上限值和被截数量', () => {
  const c = createCart();
  c.add('a', 60);
  const r = c.add('a', 50);
  assert.equal(r.qty, MAX_QTY);
  assert.equal(r.truncated, true);
  assert.equal(r.cap, 99);
  assert.equal(r.dropped, 11);
});
test('单次加购超上限同样截断', () => {
  const r = createCart().add('a', 150);
  assert.equal(r.qty, 99);
  assert.equal(r.dropped, 51);
});
test('未截断时不带提示', () => {
  const r = createCart().add('a', 10);
  assert.equal(r.truncated, undefined);
});

// 二、价格快照
test('结算以快照价为准，调价后给一次提示', () => {
  const c = createCart();
  c.add('a', 2, { price: 10 });
  const r = c.checkout({ prices: { a: 12 } });
  assert.equal(r.amount, 20);
  assert.equal(r.notices.length, 1);
  assert.equal(r.notices[0].type, 'price_changed');
  assert.deepEqual(r.notices[0].items[0], { key: 'a|', snapshot: 10, current: 12 });
});
test('价格一致时无提示', () => {
  const c = createCart();
  c.add('a', 2, { price: 10 });
  const r = c.checkout({ prices: { a: 10 } });
  assert.equal(r.notices.length, 0);
});

// 三、失效商品
test('失效商品保留在列表但结算前剔除', () => {
  const c = createCart();
  c.add('a', 1, { price: 10 });
  c.add('b', 1, { price: 20 });
  c.sweep((it) => (it.sku === 'a' ? { ok: false, reason: 'offline' } : { ok: true }));
  assert.equal(c.size, 2);
  const r = c.checkout();
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].sku, 'b');
  assert.equal(r.amount, 20);
  assert.deepEqual(r.excluded, ['a|']);
});
test('失效商品不计入合计', () => {
  const c = createCart();
  c.add('a', 1, { price: 10 });
  c.add('b', 1, { price: 20 });
  c.sweep((it) => (it.sku === 'a' ? { ok: false, reason: 'offline' } : { ok: true }));
  assert.equal(c.total().amount, 20);
});

// 四、优惠顺序：先折扣、后满减（用户实付最少）
test('满减和折扣同时存在时先算折扣', () => {
  const c = createCart();
  c.add('a', 1, { price: 200 });
  const r = c.checkout({
    promos: [
      { type: 'full_reduction', threshold: 100, off: 50 },
      { type: 'discount', rate: 0.9 },
    ],
  });
  // 先折扣后满减：200×0.9−50=130；反过来是 (200−50)×0.9=135
  assert.equal(r.amount, 130);
});
test('两种顺序的差额等于满减金额乘(1−折扣率)', () => {
  // 按分算，避免浮点误差
  const cents = 20000, offCents = 5000, rate = 0.9;
  const discountFirst = Math.round(cents * rate) - offCents;
  const reductionFirst = Math.round((cents - offCents) * rate);
  assert.equal(reductionFirst - discountFirst, Math.round(offCents * (1 - rate)));
});
test('折后未满门槛则满减不生效', () => {
  const c = createCart();
  c.add('a', 1, { price: 100 });
  const r = c.checkout({
    promos: [{ type: 'discount', rate: 0.5 }, { type: 'full_reduction', threshold: 80, off: 10 }],
  });
  assert.equal(r.amount, 50);
});
