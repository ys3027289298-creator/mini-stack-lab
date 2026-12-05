// 题目场景的端到端重放脚本：金额单位、结算取价、重放确定性。
// 运行：node checkout/scripts/cart-flow-replay.mjs
// 不依赖任何外部服务，所有输入显式给出，结果可重复。
import assert from 'node:assert/strict';
import { createCart } from '../../cart/src/cart.mjs';
import { createCatalog, buildCheckout, buildCartView, checkoutFromCart, replayCartCheckout } from '../src/checkout.mjs';
import { replayCartEvents } from '../../sync/src/sync.mjs';

const yuan = (cents) => (cents / 100).toFixed(2);
let failures = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${JSON.stringify(actual)}${ok ? '' : ` (期望 ${JSON.stringify(expected)})`}`);
  if (!ok) failures += 1;
}

console.log('== 1. 39.9 元商品打八折：分上计算 ==');
const PRICE_CENTS = 3990;
const offCorrect = Math.round(PRICE_CENTS * (1 - 0.8)); // 优惠额 = 原价分 × 折扣率，取整
console.log(`原价 ${yuan(PRICE_CENTS)} 元 = ${PRICE_CENTS} 分；优惠额 = ${PRICE_CENTS} × 0.2 = ${offCorrect} 分 = ${yuan(offCorrect)} 元`);
console.log(`应付 = ${PRICE_CENTS - offCorrect} 分 = ${yuan(PRICE_CENTS - offCorrect)} 元（题目：31.92）`);
check('单品优惠分', offCorrect, 798);
check('单品应付分', PRICE_CENTS - offCorrect, 3192);

const buggyOff = Math.round((PRICE_CENTS * 0.2) / 10) * 10; // 旧路径：优惠取到角
console.log(`旧路径在角上中途取整：优惠 ${buggyOff} 分 = ${yuan(buggyOff)} 元，应付 ${yuan(PRICE_CENTS - buggyOff)}（31.90），每件少算 ${PRICE_CENTS - offCorrect - (PRICE_CENTS - buggyOff)} 分`);
check('旧路径优惠分', buggyOff, 800);
check('每件价差(分)', buggyOff - offCorrect, 2);

console.log('\n== 2. 20 件同款累加：正确 vs 角取整 ==');
const COUNT = 20;
const correctTotal = COUNT * (PRICE_CENTS - offCorrect);
const buggyTotal = COUNT * (PRICE_CENTS - buggyOff);
console.log(`正确总额 ${correctTotal} 分 = ${yuan(correctTotal)} 元；旧口径 ${buggyTotal} 分 = ${yuan(buggyTotal)} 元；差 ${correctTotal - buggyTotal} 分 = ${(correctTotal - buggyTotal) / 100} 元`);
check('20 件正确总额分', correctTotal, 63840);
check('20 件价差分', correctTotal - buggyTotal, 40);

console.log('\n== 3. 走结算引擎：购物车快照价 vs 结算当前价 ==');
const lines = [{ sku: 'item-399', qty: 1, priceCents: PRICE_CENTS }];
const unchanged = buildCheckout({ lines, catalog: createCatalog({ 'item-399|': 3990 }), coupons: [{ id: 'c8', type: 'percent', value: 0.8 }] });
const cartView = buildCartView(lines, [{ id: 'c8', type: 'percent', value: 0.8 }]);
console.log(`价未变：购物车口径 ${yuan(cartView.totalCents)} 元，结算口径 ${yuan(unchanged.totalCents)} 元`);
check('价未变两页一致', cartView.totalCents, unchanged.totalCents);

const changed = buildCheckout({ lines, catalog: createCatalog({ 'item-399|': 4290 }), coupons: [{ id: 'c8', type: 'percent', value: 0.8 }] });
console.log(`涨价到 42.9：结算按当前价 ${changed.subtotalCents} 分、优惠 ${changed.couponOffCents} 分、应付 ${yuan(changed.totalCents)} 元；变价提示 ${JSON.stringify(changed.priceChanges)}`);
check('变价后结算总额分', changed.totalCents, 3432);
check('变价提示条数', changed.priceChanges.length, 1);

const viaCart = createCart();
viaCart.add('item-399', 1, { price: 39.9 });
const fromCart = checkoutFromCart(viaCart, { catalog: createCatalog({ 'item-399|': 3990 }), coupons: [{ id: 'c8', type: 'percent', value: 0.8 }] });
check('createCart 打通结算', fromCart.totalCents, 3192);

console.log('\n== 4. 同一组操作重放两次：金额必须相同 ==');
const ops = [
  { op: 'add', sku: 'item-399', qty: 1, priceCents: 3990 },
  { op: 'add', sku: 'item-199', qty: 2, priceCents: 1990 },
  { op: 'add', sku: 'item-399', qty: 1, priceCents: 3990 },
];
const env = { catalog: createCatalog({ 'item-399|': 3990, 'item-199|': 1990 }), coupons: [{ id: 'c8', type: 'percent', value: 0.8 }] };
const r1 = replayCartCheckout(ops, env);
const r2 = replayCartCheckout(ops, env);
console.log(`第一次 totalCents=${r1.totalCents}（${yuan(r1.totalCents)} 元），第二次 totalCents=${r2.totalCents}`);
check('两次重放金额相同', r2.totalCents, r1.totalCents);
check('两次重放完整报价相同', JSON.stringify(r2), JSON.stringify(r1));

const syncEvents = [
  { type: 'add', key: 'x|', sku: 'x', qty: 1, priceCents: 3990, at: 1, node: 'phone' },
  { type: 'remove', key: 'x|', at: 20, node: 'web' },
  { type: 'add', key: 'y|', sku: 'y', qty: 1, priceCents: 1990, at: 12, node: 'phone' },
];
const s1 = replayCartEvents(syncEvents);
const s2 = replayCartEvents(syncEvents);
check('同步事件重放状态相同', JSON.stringify(s2.state), JSON.stringify(s1.state));
check('墓碑删除后有效行', s1.lines.map((l) => l.key).sort(), ['y|']);

console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : `${failures} CHECK(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
