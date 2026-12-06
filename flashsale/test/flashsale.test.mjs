import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  FLASHSALE_CONFIG,
  PAY_TIMEOUT_MS,
  PAY_CHANNEL_ARRIVAL_MS,
  MINUTE_MS,
  assertAligned,
  ConditionalStockTable,
  createFlashSaleSystem,
  buildCanonicalBurst,
  buildFullTrace,
  runLegacyBurst,
  runAtomicBurst,
  runFullTrace,
  replayTwice,
  computeWaitProfile,
  compareStrategies,
} from '../src/flashsale.mjs';

const replayCli = fileURLToPath(new URL('../replay.mjs', import.meta.url));

test('三个时长常量：渠道到账窗口、支付超时、释放 TTL 同为 30 分钟', () => {
  assert.equal(PAY_CHANNEL_ARRIVAL_MS, 30 * MINUTE_MS);
  assert.equal(PAY_TIMEOUT_MS, 1800000);
  assert.equal(FLASHSALE_CONFIG.payTimeoutMs, 1800000);
  assert.equal(FLASHSALE_CONFIG.stockHoldTtlMs, 1800000);
  assert.equal(FLASHSALE_CONFIG.payTimeoutMs, FLASHSALE_CONFIG.stockHoldTtlMs);
  assert.doesNotThrow(() => assertAligned());
});

test('两个时长不对齐时系统拒绝构造', () => {
  assert.throws(
    () => createFlashSaleSystem({ ...FLASHSALE_CONFIG, stockHoldTtlMs: 60000 }),
    /时长未对齐/,
  );
  assert.throws(() => assertAligned({ payTimeoutMs: 0, stockHoldTtlMs: 0 }), /正数/);
});

test('条件更新 SQL 把库存判断和扣减放在同一条语句里', () => {
  const table = new ConditionalStockTable({ FLASH: 10 });
  const sql = table.deductSql('FLASH', 2);
  assert.match(sql, /^UPDATE sku_stock SET stock = stock - 2 WHERE sku = 'FLASH' AND stock >= 2;$/);
});

test('条件扣减成功返回 affectedRows=1 并减少库存', () => {
  const table = new ConditionalStockTable({ A: 5 });
  const r = table.conditionalDeduct('A', 3, { orderId: 'o1' });
  assert.equal(r.ok, true);
  assert.equal(r.affectedRows, 1);
  assert.equal(table.getStock('A'), 2);
  assert.equal(table.audit.at(-1).affectedRows, 1);
  assert.match(table.audit.at(-1).sql, /AND stock >= 3/);
});

test('库存不足返回 affectedRows=0 且库存不变', () => {
  const table = new ConditionalStockTable({ A: 2 });
  const r = table.conditionalDeduct('A', 5, { orderId: 'o2' });
  assert.equal(r.ok, false);
  assert.equal(r.affectedRows, 0);
  assert.equal(r.reason, 'short');
  assert.equal(table.getStock('A'), 2);
  assert.equal(table.audit.at(-1).affectedRows, 0);
});

test('非法数量和未知商品被拒绝', () => {
  const table = new ConditionalStockTable({ A: 2 });
  assert.equal(table.conditionalDeduct('A', 0).reason, 'bad_qty');
  assert.equal(table.conditionalDeduct('A', -1).reason, 'bad_qty');
  assert.equal(table.conditionalDeduct('B', 1).reason, 'unknown_sku');
  assert.equal(table.getStock('A'), 2);
});

test('下单先原子扣减、后创建订单，扣减失败不产生订单', () => {
  const sys = createFlashSaleSystem(FLASHSALE_CONFIG, {
    table: new ConditionalStockTable({ [FLASHSALE_CONFIG.sku]: 1 }),
  });
  const ok = sys.placeOrder({ id: 'good', at: 0, qty: 1 });
  assert.equal(ok.accepted, true);
  assert.equal(sys.orders.has('good'), true);
  assert.equal(sys.holds.get('good').expiresAt, PAY_TIMEOUT_MS);

  const fail = sys.placeOrder({ id: 'bad', at: 1, qty: 1 });
  assert.equal(fail.accepted, false);
  assert.equal(fail.reason, 'short');
  assert.equal(sys.orders.has('bad'), false);
  assert.equal(sys.holds.has('bad'), false);

  const steps = sys.log.map((e) => e.step);
  assert.deepEqual(steps, ['conditional_deduct', 'order_created', 'conditional_deduct']);
  // 成功那笔的扣减记录必须排在建单记录之前。
  const deductIdx = sys.log.findIndex((e) => e.step === 'conditional_deduct' && e.id === 'good');
  const createdIdx = sys.log.findIndex((e) => e.step === 'order_created' && e.id === 'good');
  assert.ok(deductIdx < createdIdx);
});

test('并发调用同一串下单：原子扣减后恰好成交库存数，无超卖', async () => {
  const burst = buildCanonicalBurst();
  const sys = createFlashSaleSystem(FLASHSALE_CONFIG, {
    table: new ConditionalStockTable({ [burst.sku]: burst.initialStock }),
  });
  // 模拟多个请求同时进入：microtask 队列里依次执行，每个 placeOrder 的原子段同步完成。
  const results = await Promise.all(
    burst.requests.map((req) => Promise.resolve().then(() => sys.placeOrder(req))),
  );
  const accepted = results.filter((r) => r.accepted);
  assert.equal(accepted.length, 100);
  assert.equal(results.filter((r) => !r.accepted).length, 100);
  assert.equal(sys.stock.getStock(burst.sku), 0);
  assert.ok(sys.stock.getStock(burst.sku) >= 0);
  // 审计里没有任何一条扣减记录的 affectedRows 与库存状态矛盾。
  const deducts = sys.stock.audit.filter((a) => a.op === 'deduct');
  assert.equal(deducts.filter((a) => a.affectedRows === 1).length, 100);
  assert.equal(deducts.filter((a) => a.affectedRows === 0).length, 100);
});

test('旧流程模型复现几百毫秒窗口的超卖，新流程消除超卖', () => {
  const burst = buildCanonicalBurst();
  const legacy = runLegacyBurst(burst);
  assert.equal(legacy.createdOrders, 200);
  assert.equal(legacy.checkValues[0], 100); // 检查阶段所有请求读到同一个值
  assert.equal(legacy.finalStock, -100);
  assert.equal(legacy.oversoldBy, 100);
  assert.equal(legacy.oversold, true);

  const atomic = runAtomicBurst(burst);
  assert.equal(atomic.acceptedOrders, 100);
  assert.equal(atomic.rejectedOrders, 100);
  assert.equal(atomic.filledQty, 100);
  assert.equal(atomic.finalStock, 0);
  assert.equal(atomic.oversold, false);
});

test('支付超时前不释放，恰好到 T 才关单并释放，且重复扫描幂等', () => {
  const sys = createFlashSaleSystem(FLASHSALE_CONFIG, {
    table: new ConditionalStockTable({ [FLASHSALE_CONFIG.sku]: 1 }),
  });
  sys.placeOrder({ id: 'o1', at: 0, qty: 1 });
  assert.equal(sys.stock.getStock(FLASHSALE_CONFIG.sku), 0);

  const before = sys.reapTimeouts(PAY_TIMEOUT_MS - 1);
  assert.equal(before.closedCount, 0);
  assert.equal(sys.orders.get('o1').state, 'created');
  assert.equal(sys.stock.getStock(FLASHSALE_CONFIG.sku), 0);

  const atT = sys.reapTimeouts(PAY_TIMEOUT_MS);
  assert.equal(atT.closedCount, 1);
  assert.equal(atT.releasedQty, 1);
  assert.equal(sys.orders.get('o1').state, 'closed');
  assert.equal(sys.holds.get('o1').status, 'released');
  assert.equal(sys.stock.getStock(FLASHSALE_CONFIG.sku), 1);

  const again = sys.reapTimeouts(PAY_TIMEOUT_MS + 1000);
  assert.equal(again.closedCount, 0);
  assert.equal(again.releasedQty, 0);
  assert.equal(sys.stock.getStock(FLASHSALE_CONFIG.sku), 1); // 没有重复释放
});

test('已支付订单不会被超时任务关闭', () => {
  const sys = createFlashSaleSystem(FLASHSALE_CONFIG, {
    table: new ConditionalStockTable({ [FLASHSALE_CONFIG.sku]: 1 }),
  });
  sys.placeOrder({ id: 'o2', at: 0 });
  sys.payOrder('o2', 1000);
  const r = sys.reapTimeouts(PAY_TIMEOUT_MS + 1);
  assert.equal(r.closedCount, 0);
  assert.equal(sys.orders.get('o2').state, 'paid');
  assert.equal(sys.stock.getStock(FLASHSALE_CONFIG.sku), 0);
});

test('未发货退款加回库存，已发货退款不加回', () => {
  // 未发货
  const a = createFlashSaleSystem(FLASHSALE_CONFIG, {
    table: new ConditionalStockTable({ [FLASHSALE_CONFIG.sku]: 10 }),
  });
  a.placeOrder({ id: 'u1', at: 0, qty: 3 });
  a.payOrder('u1', 100);
  assert.equal(a.stock.getStock(FLASHSALE_CONFIG.sku), 7);
  const rf1 = a.refundOrder('u1', 200);
  assert.equal(rf1.ok, true);
  assert.equal(rf1.restocked, true);
  assert.equal(a.stock.getStock(FLASHSALE_CONFIG.sku), 10);
  assert.equal(a.orders.get('u1').state, 'refunded');

  // 已发货
  const b = createFlashSaleSystem(FLASHSALE_CONFIG, {
    table: new ConditionalStockTable({ [FLASHSALE_CONFIG.sku]: 10 }),
  });
  b.placeOrder({ id: 's1', at: 0, qty: 3 });
  b.payOrder('s1', 100);
  b.shipOrder('s1', 200);
  const rf2 = b.refundOrder('s1', 300);
  assert.equal(rf2.restocked, false);
  assert.equal(b.stock.getStock(FLASHSALE_CONFIG.sku), 7); // 不回库
  assert.equal(b.orders.get('s1').restocked, false);

  // 退货签收后才入库
  const ret = b.receiveReturn('s1', 400);
  assert.equal(ret.ok, true);
  assert.equal(b.stock.getStock(FLASHSALE_CONFIG.sku), 10);
  assert.equal(b.receiveReturn('s1', 500).idempotent, true);
  assert.equal(b.stock.getStock(FLASHSALE_CONFIG.sku), 10);
});

test('未支付订单不能直接退款，重复退款幂等', () => {
  const sys = createFlashSaleSystem(FLASHSALE_CONFIG, {
    table: new ConditionalStockTable({ [FLASHSALE_CONFIG.sku]: 5 }),
  });
  sys.placeOrder({ id: 'x1', at: 0, qty: 1 });
  assert.equal(sys.refundOrder('x1', 1).reason, 'not_refundable');
  sys.payOrder('x1', 10);
  const first = sys.refundOrder('x1', 20);
  assert.equal(first.restocked, true);
  const second = sys.refundOrder('x1', 30);
  assert.equal(second.idempotent, true);
  assert.equal(sys.stock.getStock(FLASHSALE_CONFIG.sku), 5); // 只回库一次
});

test('完整生命周期轨迹的结算数字与台账守恒', () => {
  const result = runFullTrace(buildFullTrace());
  assert.equal(result.burst.requestCount, 200);
  assert.equal(result.burst.accepted, 100);
  assert.equal(result.burst.rejected, 100);
  assert.equal(result.burst.filledQty, 100);

  const t = result.totals;
  assert.equal(t.orderCount, 154);
  assert.equal(t.acceptedQty, 154);
  assert.equal(t.rejectedRequests, 102);
  assert.equal(t.finalStock, 0);
  assert.equal(t.oversold, false);
  assert.deepEqual(t.stateCounts, { created: 54, paid: 2, shipped: 44, refunded: 14, closed: 40 });
  assert.equal(t.shippedQty, 50);
  assert.equal(t.timeoutClosedCount, 40);
  assert.equal(t.timeoutReleasedQty, 40);
  assert.equal(t.refundedBeforeShipCount, 8);
  assert.equal(t.refundedBeforeShipRestockQty, 8);
  assert.equal(t.refundedAfterShipCount, 6);
  assert.equal(t.refundedAfterShipRestockQty, 0);
  assert.equal(t.returnReceivedCount, 6);
  assert.equal(t.returnReceivedQty, 6);
  // 守恒：期初 100 - 累计扣减 154 + 三类回补 8+40+6 = 0
  assert.equal(100 - t.acceptedQty + t.refundedBeforeShipRestockQty + t.timeoutReleasedQty + t.returnReceivedQty, t.finalStock);
});

test('同一串轨迹进程内重放两次，完整结算逐字段一致且成交量相同', () => {
  const replay = replayTwice(buildFullTrace());
  assert.equal(replay.identical, true);
  assert.equal(replay.first.burst.filledQty, replay.second.burst.filledQty);
  assert.equal(replay.first.totals.acceptedQty, replay.second.totals.acceptedQty);
  assert.equal(JSON.stringify(replay.first), JSON.stringify(replay.second));

  const a = runAtomicBurst(buildCanonicalBurst());
  const b = runAtomicBurst(buildCanonicalBurst());
  assert.equal(a.filledQty, b.filledQty);
  assert.equal(a.filledQty, 100);
});

test('等待模型：队列串行的平均与 p95 等待远高于预扣并行', () => {
  const burst = buildCanonicalBurst();
  const pre = computeWaitProfile(burst, FLASHSALE_CONFIG, 'pre-deduct-ttl');
  const queue = computeWaitProfile(burst, FLASHSALE_CONFIG, 'queue-serial');
  assert.ok(pre.avgMs > 0 && pre.p95Ms >= pre.avgMs);
  assert.ok(queue.avgMs > pre.avgMs * 10);
  assert.ok(queue.p95Ms > pre.p95Ms * 10);
  assert.equal(queue.maxMs, 200 * FLASHSALE_CONFIG.conditionalUpdateMs + 100 * FLASHSALE_CONFIG.createOrderMs);
  // 模型本身确定性：再算一次结果相同。
  assert.deepEqual(
    computeWaitProfile(burst, FLASHSALE_CONFIG, 'pre-deduct-ttl').samplesMs,
    pre.samplesMs,
  );
});

test('两种做法按复杂度与等待排序，选中预扣加超时释放', () => {
  const comparison = compareStrategies();
  assert.equal(comparison.chosen, 'pre-deduct-ttl');
  assert.equal(comparison.ranking[0].id, 'pre-deduct-ttl');
  assert.equal(comparison.ranking[1].id, 'queue-serial');
  const preRow = comparison.rows.find((r) => r.id === 'pre-deduct-ttl');
  const queueRow = comparison.rows.find((r) => r.id === 'queue-serial');
  assert.ok(preRow.complexity.score < queueRow.complexity.score);
  assert.ok(preRow.wait.avgMs < queueRow.wait.avgMs);
  assert.ok(preRow.complexity.parts.length < queueRow.complexity.parts.length);
});

test('重放 CLI 两次独立进程输出逐字节一致且自检全部通过', () => {
  const runCli = () => spawnSync(process.execPath, [replayCli], { encoding: 'utf8' });
  const first = runCli();
  const second = runCli();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(first.stdout, second.stdout);
  assert.match(first.stdout, /REPLAY DETERMINISTIC: yes/);
  assert.match(first.stdout, /SELF-CHECK: PASS/);
  assert.match(first.stdout, /自检 10\/10 通过/);
  assert.match(first.stdout, /成交 100 笔/);
  assert.match(first.stdout, /1800000 ms（30 分钟）/);
});
