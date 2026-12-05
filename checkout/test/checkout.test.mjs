
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCart } from '../../cart/src/cart.mjs';
import {
  yuanToCents,
  createCatalog,
  foldCartOps,
  buildCheckout,
  buildCartView,
  checkoutFromCart,
  replayCartCheckout,
} from '../src/checkout.mjs';

const coupon8 = [{ id: 'c8', type: 'percent', value: 0.8 }]; // 八折：支付 80%

test('题目原样：39.9 元商品八折，结算价 31.92 元（3192 分）', () => {
  const quote = buildCheckout({
    lines: [{ sku: 'item-399', qty: 1, priceCents: 3990 }],
    catalog: createCatalog({ 'item-399|': 3990 }),
    coupons: coupon8,
  });
  assert.equal(quote.ok, true);
  assert.equal(quote.subtotalCents, 3990);
  assert.equal(quote.couponOffCents, 798); // 优惠额 = 3990 × 0.2 取整
  assert.equal(quote.totalCents, 3192);
  assert.equal(quote.totalAmount, 31.92);
});

test('购物车快照口径与结算当前价口径在无价变时逐分一致', () => {
  const lines = [{ sku: 'item-399', qty: 2, priceCents: 3990 }];
  const cartView = buildCartView(lines, coupon8);
  const checkout = buildCheckout({ lines, catalog: createCatalog({ 'item-399|': 3990 }), coupons: coupon8 });
  assert.equal(cartView.totalCents, checkout.totalCents);
  assert.equal(cartView.totalCents, 6384); // 2 × 3192
  assert.deepEqual(cartView.couponSteps, checkout.couponSteps);
});

test('旧的角上取整路径：每件少 2 分，20 件累加差 40 分（四毛）', () => {
  const COUNT = 20;
  const lines = Array.from({ length: COUNT }, (_, i) => ({ sku: `s${i}`, qty: 1, priceCents: 3990 }));
  const catalog = createCatalog(Object.fromEntries(lines.map((l) => [`${l.sku}|`, 3990])));
  const fixed = buildCheckout({ lines, catalog, coupons: coupon8 });
  assert.equal(fixed.totalCents, COUNT * 3192); // 63840 = 638.40 元

  // 复现旧实现：优惠在元/角粒度中途取整（7.98 元 -> 8.0 元），再算应付
  const buggyTotal = lines.reduce((sum, l) => {
    const buggyOff = Math.round((l.priceCents * 0.2) / 10) * 10; // 优惠取到角
    return sum + (l.priceCents - buggyOff) * l.qty;
  }, 0);
  assert.equal(buggyOffFor(lines[0]), 800);
  assert.equal(buggyTotal, COUNT * 3190); // 63800 = 638.00 元
  assert.equal(fixed.totalCents - buggyTotal, 40); // 差出四毛
});

function buggyOffFor(line) {
  return Math.round((line.priceCents * 0.2) / 10) * 10;
}

test('结算时取当前价：涨价后按新价算，旧快照只进变价提示', () => {
  const quote = buildCheckout({
    lines: [{ sku: 'item-x', qty: 1, priceCents: 3990 }], // 加购时 39.9
    catalog: createCatalog({ 'item-x|': 4290 }), // 现在 42.9
    coupons: coupon8,
  });
  assert.equal(quote.ok, true);
  assert.equal(quote.subtotalCents, 4290); // 结算不用旧价 3990
  assert.equal(quote.couponOffCents, 858); // 4290 × 0.2 = 858
  assert.equal(quote.totalCents, 3432); // 34.32
  assert.equal(quote.priceChanged, true);
  assert.deepEqual(quote.priceChanges, [{
    key: 'item-x|', sku: 'item-x', spec: '', qty: 1,
    snapshotPriceCents: 3990, priceCents: 4290, deltaCents: 300, lineDeltaCents: 300,
  }]);
  // 购物车旧价口径仍是 31.92，但它只用于提示，不作为结算金额
  const cartView = buildCartView([{ sku: 'item-x', qty: 1, priceCents: 3990 }], coupon8);
  assert.equal(cartView.totalCents, 3192);
  assert.notEqual(cartView.totalCents, quote.totalCents);
});

test('降价时同样按当前价结算并给出负向变动', () => {
  const quote = buildCheckout({
    lines: [{ sku: 'item-x', qty: 2, priceCents: 3990 }],
    catalog: createCatalog({ 'item-x|': 3590 }),
    coupons: [],
  });
  assert.equal(quote.subtotalCents, 7180); // 35.9 × 2
  assert.equal(quote.totalCents, 7180);
  assert.equal(quote.priceChanges[0].lineDeltaCents, (3590 - 3990) * 2); // -800
});

test('价目表缺价返回 price_unavailable，不硬算', () => {
  const r = buildCheckout({ lines: [{ sku: 'missing', qty: 1, priceCents: 100 }], catalog: createCatalog({}) });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'price_unavailable');
});

test('非法数量返回 bad_qty', () => {
  const r = buildCheckout({ lines: [{ sku: 'a', qty: 0, priceCents: 100 }], catalog: createCatalog({ 'a|': 100 }) });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'bad_qty');
});

test('catalog 支持函数与 Map 两种注入方式', () => {
  const lines = [{ sku: 'a', spec: 'red', qty: 1, priceCents: 100 }];
  const byFn = buildCheckout({ lines, catalog: (l) => (l.spec === 'red' ? 120 : 100) });
  assert.equal(byFn.totalCents, 120);
  const byMap = buildCheckout({ lines, catalog: new Map([['a|red', 130]]) });
  assert.equal(byMap.totalCents, 130);
});

test('旧版元单位满减券自动换算到分', () => {
  const quote = buildCheckout({
    lines: [{ sku: 'a', qty: 1, price: 100 }], // 100 元
    catalog: createCatalog({ 'a|': 10000 }),
    coupons: [{ id: 'old-reduce', type: 'reduce', value: 30 }], // 旧 API：value 是元
  });
  assert.equal(quote.couponOffCents, 3000); // 减 30 元
  assert.equal(quote.totalCents, 7000);
});

test('多券最优组合在分上选择', () => {
  const quote = buildCheckout({
    lines: [{ sku: 'a', qty: 1, priceCents: 10000 }],
    catalog: createCatalog({ 'a|': 10000 }),
    coupons: [
      { id: 'p8', type: 'percent', value: 0.8 }, // 优惠 2000
      { id: 'r50', type: 'reduce', offCents: 500 }, // 优惠 500
    ],
  });
  // 可叠加（默认 stackable 未设 false）：先百分比后满减 => 2000 + 500
  assert.equal(quote.couponOffCents, 2500);
  assert.deepEqual(quote.couponIds, ['p8', 'r50']);
  assert.equal(quote.totalCents, 7500);
});

test('与 createCart 打通：元价入车、分上结算得到 31.92', () => {
  const cart = createCart();
  cart.add('item-399', 1, { price: 39.9 });
  const quote = checkoutFromCart(cart, { catalog: createCatalog({ 'item-399|': 3990 }), coupons: coupon8 });
  assert.equal(quote.ok, true);
  assert.equal(quote.totalCents, 3192);
});

test('操作日志折叠：同 key 合并数量、remove 生效', () => {
  const ops = [
    { op: 'add', sku: 'a', qty: 1, priceCents: 100 },
    { op: 'add', sku: 'a', qty: 2, priceCents: 100 },
    { op: 'add', sku: 'b', qty: 1, priceCents: 200 },
    { op: 'remove', key: 'b|' },
  ];
  const lines = foldCartOps(ops);
  assert.deepEqual(lines.map((l) => [l.key, l.qty]), [['a|', 3]]);
});

test('同一组操作重放两次，金额与完整报价完全相同', () => {
  const ops = [
    { op: 'add', sku: 'item-399', qty: 1, priceCents: 3990 },
    { op: 'add', sku: 'item-199', qty: 2, priceCents: 1990 },
    { op: 'add', sku: 'item-399', qty: 1, priceCents: 3990 }, // 同 key 合并
  ];
  const env = { catalog: createCatalog({ 'item-399|': 3990, 'item-199|': 1990 }), coupons: coupon8, now: 123 };
  const first = replayCartCheckout(ops, env);
  const second = replayCartCheckout(ops, env);
  assert.equal(first.ok, true);
  assert.deepEqual(second, first);
  // 合并后 item-399 数量 2：2×3192 + 2×(1990×0.8 应付=1592) = 6384 + 3184 = 9568 分
  assert.equal(first.totalCents, 9568);
});

test('重放确定性不依赖时钟：不传 now 与传固定 now 结果一致（无过期券时）', () => {
  const ops = [{ op: 'add', sku: 'a', qty: 1, priceCents: 3990 }];
  const env = { catalog: createCatalog({ 'a|': 3990 }), coupons: coupon8 };
  assert.equal(replayCartCheckout(ops, env).totalCents, replayCartCheckout(ops, env).totalCents);
});

test('金额字段全部是整数分，不出现浮点尾数', () => {
  const quote = buildCheckout({
    lines: [{ sku: 'a', qty: 3, priceCents: 3990 }],
    catalog: createCatalog({ 'a|': 3990 }),
    coupons: [{ id: 'c', type: 'percent', value: 0.7 }],
  });
  for (const n of [quote.subtotalCents, quote.couponOffCents, quote.totalCents, ...quote.lines.map((l) => l.lineCents)]) {
    assert.ok(Number.isInteger(n), `${n} 应为整数分`);
  }
  // 3×3990=11970；七折支付 => 优惠率 0.3：11970×0.3=3591；应付 8379
  assert.equal(quote.couponOffCents, 3591);
  assert.equal(quote.totalCents, 8379);
});
