// 大促并发下单：先原子占住库存再创建订单；超时释放时长与支付超时同源；
// 退款是否回库只看订单是否已发货。
//
// 这个模块是一套可执行的设计规格：仓库里没有数据库，ConditionalStockTable 用同步
// compare-and-set 模拟数据库单行条件 UPDATE 的原子效果，并把对应的 SQL 原样记录在
// audit 里。生产环境里正确性由那条条件更新本身（行锁 + 条件判定在同一条语句内完成）
// 保证，应用代码不做“先查再写”。

export const MINUTE_MS = 60 * 1000;

// 支付渠道从发起支付到结果到账（支付回调 / 对账确认）的时间窗口。
// 大促期间渠道拥塞，按渠道约定的最长确认时间取 30 分钟；
// 与 order/src/order.mjs 中 createOrder 的 timeoutMs 默认值 1800000 一致。
export const PAY_CHANNEL_ARRIVAL_MS = 30 * MINUTE_MS;

// 支付超时与库存释放共用的唯一时长。改这一个值，两个时长一起变。
export const PAY_TIMEOUT_MS = PAY_CHANNEL_ARRIVAL_MS;

// 同一个配置里定两个时长：订单支付超时 payTimeoutMs、库存预占释放 stockHoldTtlMs。
export const FLASHSALE_CONFIG = Object.freeze({
  sku: 'FLASH-1',
  initialStock: 100,
  payTimeoutMs: PAY_TIMEOUT_MS, // 支付超时：到点订单关闭
  stockHoldTtlMs: PAY_TIMEOUT_MS, // 库存占用释放时长：必须与支付超时同值
  createOrderMs: 300, // 创建订单的耗时，对应题目所说的“几百毫秒”
  conditionalUpdateMs: 2, // 一条条件更新在行锁内的执行耗时，等待模型用
  workerConcurrency: 10, // 同步下单入口的并行度（数据库连接 / 工作线程）
});

// 两个时长对不齐会重新制造超卖：订单还开着，库存已经放出去了。
// 系统构造时先校验，配置错了直接失败，不允许带着错位运行。
export function assertAligned(config = FLASHSALE_CONFIG) {
  if (!Number.isFinite(config.payTimeoutMs) || config.payTimeoutMs <= 0) {
    throw new Error('payTimeoutMs 必须是正数');
  }
  if (config.stockHoldTtlMs !== config.payTimeoutMs) {
    throw new Error(
      `时长未对齐：payTimeoutMs=${config.payTimeoutMs} 与 stockHoldTtlMs=${config.stockHoldTtlMs} 必须同源同值`,
    );
  }
  return true;
}

function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

// 库存表的可执行模型。stock 是当前可售库存；所有扣减都走条件更新。
export class ConditionalStockTable {
  constructor(initial = {}) {
    this.stock = new Map(Object.entries(initial).map(([sku, n]) => [sku, n]));
    this.audit = [];
    this._seq = 0;
  }

  getStock(sku) {
    return this.stock.get(sku) ?? 0;
  }

  // 下单扣减对应的数据库语句：判断 stock >= qty 与扣减在同一条 UPDATE 里，
  // 数据库对该行加锁并原子完成，并发请求不会读到同一个可扣余额。
  deductSql(sku, qty) {
    return `UPDATE sku_stock SET stock = stock - ${qty} WHERE sku = ${sqlLiteral(sku)} AND stock >= ${qty};`;
  }

  addSql(sku, qty, cause) {
    return `UPDATE sku_stock SET stock = stock + ${qty} WHERE sku = ${sqlLiteral(sku)}; -- ${cause ?? 'restock'}`;
  }

  // 原子条件扣减。返回 affectedRows 的等价物：1 成功，0 库存不足。
  // 这是下单流程的第一步，在任何建单动作之前调用。
  conditionalDeduct(sku, qty, meta = {}) {
    const seq = ++this._seq;
    const base = { seq, at: meta.at ?? null, orderId: meta.orderId ?? null, cause: meta.cause ?? null };
    if (!Number.isInteger(qty) || qty <= 0) {
      this.audit.push({ ...base, op: 'deduct', sql: null, affectedRows: 0, result: 'bad_qty' });
      return { ok: false, affectedRows: 0, reason: 'bad_qty' };
    }
    if (!this.stock.has(sku)) {
      this.audit.push({ ...base, op: 'deduct', sql: null, affectedRows: 0, result: 'unknown_sku' });
      return { ok: false, affectedRows: 0, reason: 'unknown_sku' };
    }
    const sql = this.deductSql(sku, qty);
    const before = this.stock.get(sku);
    if (before < qty) {
      this.audit.push({
        ...base, op: 'deduct', sql, affectedRows: 0, result: 'short',
        stockBefore: before, stockAfter: before,
      });
      return { ok: false, affectedRows: 0, reason: 'short', available: before };
    }
    const after = before - qty;
    this.stock.set(sku, after);
    this.audit.push({
      ...base, op: 'deduct', sql, affectedRows: 1, result: 'ok',
      stockBefore: before, stockAfter: after,
    });
    return { ok: true, affectedRows: 1, stock: after };
  }

  // 回补库存：超时释放、未发货退款、退货签收。调用方通过 hold/order 状态保证幂等。
  addStock(sku, qty, meta = {}) {
    const seq = ++this._seq;
    if (!Number.isInteger(qty) || qty <= 0) {
      return { ok: false, reason: 'bad_qty' };
    }
    const before = this.getStock(sku);
    const after = before + qty;
    this.stock.set(sku, after);
    this.audit.push({
      seq, at: meta.at ?? null, orderId: meta.orderId ?? null, cause: meta.cause ?? null,
      op: 'add', sql: this.addSql(sku, qty, meta.cause), affectedRows: 1,
      stockBefore: before, stockAfter: after,
    });
    return { ok: true, stock: after };
  }
}

// 订单状态边，与 order/src/order.mjs 的状态机口径一致并补上发货环节。
const ORDER_TRANSITIONS = {
  created: ['paid', 'closed'],
  paid: ['shipped', 'refunded'],
  shipped: ['refunded'],
  refunded: [],
  closed: [],
};

export function canTransition(from, to) {
  return (ORDER_TRANSITIONS[from] ?? []).includes(to);
}

// 组装下单系统。config 决定两个时长；table 可注入（测试用），默认按 config 建库存表。
export function createFlashSaleSystem(config = FLASHSALE_CONFIG, options = {}) {
  assertAligned(config);
  const sku = config.sku;
  const stock = options.table ?? new ConditionalStockTable({ [sku]: config.initialStock });
  const orders = new Map(); // orderId -> order
  const holds = new Map(); // orderId -> 占用记录
  const log = []; // 按发生顺序记录关键步骤，用来核对“先扣后建”
  let logSeq = 0;

  function record(step, detail) {
    log.push({ seq: ++logSeq, step, ...detail });
  }

  // 下单：先原子扣减，扣减失败就不创建订单。
  function placeOrder(req) {
    const id = req.id;
    const reqSku = req.sku ?? sku;
    const qty = req.qty ?? 1;
    const at = req.at ?? 0;

    // 第一步（也是唯一的库存判定点）：数据库条件更新的可执行模型。
    const deduction = stock.conditionalDeduct(reqSku, qty, { at, orderId: id, cause: 'place_order' });
    record('conditional_deduct', {
      id, sku: reqSku, qty, at, ok: deduction.ok, affectedRows: deduction.affectedRows,
    });
    if (!deduction.ok) {
      // 扣减失败：没有订单记录，没有占用记录。
      return { accepted: false, id, reason: deduction.reason, at };
    }

    // 扣减已经落定，此时才创建订单。建单耗时再长，库存也已经被这一笔占住。
    const order = {
      id,
      sku: reqSku,
      qty,
      state: 'created',
      shipped: false,
      returnReceived: false,
      restocked: null, // 退款时是否回库的判定结果
      createdAt: at,
      paidAt: null,
      shippedAt: null,
      refundedAt: null,
      closedAt: null,
      returnReceivedAt: null,
    };
    orders.set(id, order);
    holds.set(id, {
      id, sku: reqSku, qty,
      status: 'active', // active -> released（超时或未发货退款）
      createdAt: at,
      expiresAt: at + config.stockHoldTtlMs,
      releasedAt: null,
    });
    record('order_created', { id, at, expiresAt: at + config.stockHoldTtlMs });
    return { accepted: true, id, order, remaining: deduction.stock, at };
  }

  function payOrder(id, at) {
    const order = orders.get(id);
    if (!order) return { ok: false, reason: 'no_order' };
    if (order.state === 'paid' || order.state === 'shipped') {
      return { ok: true, idempotent: true, state: order.state };
    }
    if (!canTransition(order.state, 'paid')) {
      return { ok: false, reason: 'illegal', from: order.state, to: 'paid' };
    }
    order.state = 'paid';
    order.paidAt = at;
    record('order_paid', { id, at });
    return { ok: true, order };
  }

  function shipOrder(id, at) {
    const order = orders.get(id);
    if (!order) return { ok: false, reason: 'no_order' };
    if (order.shipped) return { ok: true, idempotent: true, state: order.state };
    if (order.state !== 'paid') {
      return { ok: false, reason: 'not_paid', state: order.state };
    }
    order.state = 'shipped';
    order.shipped = true;
    order.shippedAt = at;
    record('order_shipped', { id, at });
    return { ok: true, order };
  }

  // 退款库存策略：判断依据是订单是否已发货。
  // 未发货：货还在仓库，把预扣的库存加回去。
  // 已发货：货已经离开仓库，退款本身不回库；退货商品经签收流程单独入库。
  function refundOrder(id, at) {
    const order = orders.get(id);
    if (!order) return { ok: false, reason: 'no_order' };
    if (order.state === 'refunded') {
      return { ok: true, idempotent: true, restocked: order.restocked };
    }
    if (order.state !== 'paid' && order.state !== 'shipped') {
      return { ok: false, reason: 'not_refundable', state: order.state };
    }
    const restock = order.shipped !== true;
    let stockAfter = stock.getStock(order.sku);
    if (restock) {
      const result = stock.addStock(order.sku, order.qty, {
        at, orderId: id, cause: 'refund_before_ship',
      });
      stockAfter = result.stock;
      const hold = holds.get(id);
      if (hold && hold.status === 'active') {
        hold.status = 'released';
        hold.releasedAt = at;
      }
    }
    order.state = 'refunded';
    order.refundedAt = at;
    order.restocked = restock;
    record('order_refunded', { id, at, shipped: order.shipped, restock });
    return { ok: true, order, restocked: restock, stockAfter };
  }

  // 已发货退款后的退货签收：商品回到仓库时才加库存，这是独立于退款判定的第二步。
  function receiveReturn(id, at) {
    const order = orders.get(id);
    if (!order) return { ok: false, reason: 'no_order' };
    if (!order.shipped) return { ok: false, reason: 'not_shipped' };
    if (order.returnReceived) return { ok: true, idempotent: true };
    order.returnReceived = true;
    order.returnReceivedAt = at;
    const result = stock.addStock(order.sku, order.qty, {
      at, orderId: id, cause: 'return_received',
    });
    record('return_received', { id, at, qty: order.qty, stockAfter: result.stock });
    return { ok: true, stockAfter: result.stock };
  }

  // 超时处理：支付超时（config.payTimeoutMs）后关闭未支付订单，
  // 同时释放该单占用的库存（TTL 用同一个 config 里的 stockHoldTtlMs，二者同值）。
  // 重复调用幂等：订单关闭后不再进入分支，占用只释放一次。
  function reapTimeouts(now) {
    const closed = [];
    for (const order of orders.values()) {
      if (order.state !== 'created') continue;
      if (now - order.createdAt < config.payTimeoutMs) continue; // 边界：恰好等于 T 时关闭
      order.state = 'closed';
      order.closedAt = now;
      const hold = holds.get(order.id);
      let released = false;
      if (hold && hold.status === 'active') {
        hold.status = 'released';
        hold.releasedAt = now;
        released = true;
        stock.addStock(order.sku, order.qty, {
          at: now, orderId: order.id, cause: 'pay_timeout_release',
        });
      }
      record('order_closed_timeout', { id: order.id, at: now, qty: order.qty, released });
      closed.push({ id: order.id, qty: order.qty, released });
    }
    return {
      closed,
      closedCount: closed.length,
      releasedQty: closed.filter((c) => c.released).reduce((sum, c) => sum + c.qty, 0),
    };
  }

  function serializeOrder(order) {
    return { ...order };
  }

  return {
    config,
    sku,
    stock,
    orders,
    holds,
    log,
    placeOrder,
    payOrder,
    shipOrder,
    refundOrder,
    receiveReturn,
    reapTimeouts,
    orderList: () => [...orders.values()].map(serializeOrder),
  };
}

// ---------- 固定并发串与全生命周期轨迹（确定性输入，不含随机数与时钟） ----------

export function buildCanonicalBurst(config = FLASHSALE_CONFIG) {
  return Object.freeze({
    name: 'canonical-concurrent-burst',
    sku: config.sku,
    initialStock: config.initialStock,
    requests: Array.from({ length: 200 }, (_, i) => ({
      id: `R${String(i + 1).padStart(3, '0')}`,
      seq: i,
      at: 0,
      sku: config.sku,
      qty: 1,
    })),
  });
}

function idRange(prefix, from, to) {
  return Array.from({ length: to - from + 1 }, (_, k) =>
    `${prefix}${String(from + k).padStart(3, '0')}`);
}

export function buildFullTrace(config = FLASHSALE_CONFIG) {
  const burst = buildCanonicalBurst(config);
  return Object.freeze({
    name: 'full-lifecycle-trace',
    burst,
    events: [
      { t: 2 * MINUTE_MS, type: 'pay', ids: idRange('R', 1, 60) },
      { t: 10 * MINUTE_MS, type: 'refund', ids: idRange('R', 1, 8) }, // 已付款未发货退款
      { t: 15 * MINUTE_MS, type: 'ship', ids: idRange('R', 9, 58) }, // 发货 50 笔
      { t: 25 * MINUTE_MS, type: 'refund', ids: idRange('R', 9, 14) }, // 已发货退款 6 笔
      { t: 30 * MINUTE_MS, type: 'reap' }, // 支付超时：R061..R100 关单并释放
      { t: 31 * MINUTE_MS, type: 'burst', count: 50, prefix: 'W2' }, // 释放后的第二波
      { t: 40 * MINUTE_MS, type: 'returnReceived', ids: idRange('R', 9, 14) }, // 退货签收
      { t: 41 * MINUTE_MS, type: 'burst', count: 6, prefix: 'W3' }, // 退回的 6 件被第三波买走
    ],
  });
}

// 旧流程的确定性模型：检查阶段所有请求读到同一个初始库存（期间没有任何写入），
// 随后各自创建订单且创建时不校验，建单完成后才无条件扣减。
// 固定成“全部检查 -> 全部建单 -> 全部扣减”三个阶段，复现题目里几百毫秒窗口的超卖。
export function runLegacyBurst(burst) {
  const demandQty = burst.requests.reduce((sum, r) => sum + r.qty, 0);
  const finalStock = burst.initialStock - demandQty;
  return {
    engine: 'legacy-check-then-create',
    requestCount: burst.requests.length,
    checkValues: burst.requests.map(() => burst.initialStock),
    createdOrders: burst.requests.length,
    acceptedQty: demandQty,
    finalStock,
    oversoldBy: Math.max(0, demandQty - burst.initialStock),
    oversold: demandQty > burst.initialStock,
  };
}

// 新流程跑一遍固定并发串。
export function runAtomicBurst(burst, config = FLASHSALE_CONFIG) {
  const system = createFlashSaleSystem(config, {
    table: new ConditionalStockTable({ [burst.sku]: burst.initialStock }),
  });
  const outcomes = burst.requests.map((req) => system.placeOrder(req));
  const accepted = outcomes.filter((o) => o.accepted);
  const rejected = outcomes.filter((o) => !o.accepted);
  return {
    engine: 'atomic-conditional-deduct-first',
    requestCount: burst.requests.length,
    acceptedOrders: accepted.length,
    rejectedOrders: rejected.length,
    filledQty: accepted.reduce((sum, o) => sum + o.order.qty, 0),
    rejectedReasons: rejected.map((o) => o.reason),
    finalStock: system.stock.getStock(burst.sku),
    oversold: system.stock.getStock(burst.sku) < 0,
    system,
  };
}

// 跑完整生命周期轨迹，返回可 JSON 序列化的结算结果（两次运行可直接深比较）。
export function runFullTrace(trace = buildFullTrace(), config = FLASHSALE_CONFIG) {
  const system = createFlashSaleSystem(config, {
    table: new ConditionalStockTable({ [trace.burst.sku]: trace.burst.initialStock }),
  });

  const burstOutcomes = trace.burst.requests.map((req) => system.placeOrder(req));
  const burstAccepted = burstOutcomes.filter((o) => o.accepted);
  const burstRejected = burstOutcomes.filter((o) => !o.accepted);

  const eventSettlement = [];
  const spawnWave = (event) => {
    const requests = Array.from({ length: event.count }, (_, k) => ({
      id: `${event.prefix}-${String(k + 1).padStart(3, '0')}`,
      seq: 1000 + k,
      at: event.t,
      sku: trace.burst.sku,
      qty: 1,
    }));
    return requests.map((req) => system.placeOrder(req));
  };

  for (const event of trace.events) {
    switch (event.type) {
      case 'pay':
        for (const id of event.ids) system.payOrder(id, event.t);
        break;
      case 'refund':
        for (const id of event.ids) system.refundOrder(id, event.t);
        break;
      case 'ship':
        for (const id of event.ids) system.shipOrder(id, event.t);
        break;
      case 'returnReceived':
        for (const id of event.ids) system.receiveReturn(id, event.t);
        break;
      case 'reap':
        eventSettlement.push({ type: 'reap', ...system.reapTimeouts(event.t) });
        break;
      case 'burst': {
        const outcomes = spawnWave(event);
        eventSettlement.push({
          type: 'burst', at: event.t, prefix: event.prefix, count: event.count,
          accepted: outcomes.filter((o) => o.accepted).length,
          rejected: outcomes.filter((o) => !o.accepted).length,
        });
        break;
      }
      default:
        throw new Error(`未知事件类型：${event.type}`);
    }
  }

  const orders = system.orderList();
  const qtyOf = (list) => list.reduce((sum, o) => sum + o.qty, 0);
  const byState = {};
  for (const order of orders) byState[order.state] = (byState[order.state] ?? 0) + 1;

  const refundedBeforeShip = orders.filter((o) => o.state === 'refunded' && o.restocked === true);
  const refundedAfterShip = orders.filter((o) => o.state === 'refunded' && o.restocked === false);
  const timeoutClosed = orders.filter((o) => o.state === 'closed');
  const shippedOrders = orders.filter((o) => o.shipped);
  const returnReceivedOrders = orders.filter((o) => o.returnReceived);
  const waveSettlements = eventSettlement.filter((e) => e.type === 'burst');
  const totalRejected = burstRejected.length + waveSettlements.reduce((s, e) => s + e.rejected, 0);

  return {
    traceName: trace.name,
    config: {
      channelArrivalMs: PAY_CHANNEL_ARRIVAL_MS,
      payTimeoutMs: config.payTimeoutMs,
      stockHoldTtlMs: config.stockHoldTtlMs,
    },
    burst: {
      requestCount: trace.burst.requests.length,
      accepted: burstAccepted.length,
      rejected: burstRejected.length,
      filledQty: qtyOf(burstAccepted.map((o) => o.order)),
    },
    waves: waveSettlements,
    totals: {
      orderCount: orders.length,
      acceptedQty: qtyOf(orders),
      rejectedRequests: totalRejected,
      finalStock: system.stock.getStock(trace.burst.sku),
      oversold: system.stock.getStock(trace.burst.sku) < 0,
      stateCounts: byState,
      shippedQty: qtyOf(shippedOrders),
      timeoutClosedCount: timeoutClosed.length,
      timeoutReleasedQty: qtyOf(timeoutClosed),
      refundedBeforeShipCount: refundedBeforeShip.length,
      refundedBeforeShipRestockQty: qtyOf(refundedBeforeShip),
      refundedAfterShipCount: refundedAfterShip.length,
      refundedAfterShipRestockQty: 0,
      returnReceivedCount: returnReceivedOrders.length,
      returnReceivedQty: qtyOf(returnReceivedOrders),
    },
    auditCount: system.stock.audit.length,
    log: system.log,
  };
}

// 同一串轨迹重放两次，比较完整结算结果。
export function replayTwice(trace = buildFullTrace(), config = FLASHSALE_CONFIG) {
  const first = runFullTrace(trace, config);
  const second = runFullTrace(trace, config);
  return {
    identical: JSON.stringify(first) === JSON.stringify(second),
    first,
    second,
  };
}

// ---------- 两种做法的对照：实现复杂度 + 用户等待，各算一次再排序 ----------

function summarizeWait(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const n = sorted.length;
  const avgMs = Math.round(samplesMs.reduce((sum, x) => sum + x, 0) / n);
  const rank = (p) => sorted[Math.min(n - 1, Math.ceil(p * n) - 1)];
  return {
    count: n,
    avgMs,
    p50Ms: rank(0.5),
    p95Ms: rank(0.95),
    maxMs: sorted[n - 1],
  };
}

// 确定性等待模型（虚拟毫秒，不真实睡眠）：
// pre-deduct-ttl：条件更新在库存行锁上按固定顺序串行（每次 conditionalUpdateMs），
//   建单阶段在 workerConcurrency 个工作者上并行（每单 createOrderMs）。
// queue-serial：每个 SKU 一个消费者，扣减与建单严格串行，请求按顺序排队。
export function computeWaitProfile(burst, config = FLASHSALE_CONFIG, mode = 'pre-deduct-ttl') {
  const system = createFlashSaleSystem(config, {
    table: new ConditionalStockTable({ [burst.sku]: burst.initialStock }),
  });
  const outcomes = burst.requests.map((req) => system.placeOrder(req));
  const accepted = outcomes.map((o) => o.accepted);
  const doneMs = new Array(burst.requests.length);
  const deductMs = config.conditionalUpdateMs;
  const createMs = config.createOrderMs;

  if (mode === 'pre-deduct-ttl') {
    // 行锁上的条件更新按 seq 依次执行。
    const deductEnd = new Array(burst.requests.length);
    let lockFreeAt = 0;
    for (let i = 0; i < burst.requests.length; i += 1) {
      deductEnd[i] = lockFreeAt + deductMs;
      lockFreeAt = deductEnd[i];
    }
    // 建单工作者池：每个成功单在扣减完成后进入，派给最早空闲的工作者（并列取序号小）。
    const workerFreeAt = new Array(config.workerConcurrency).fill(0);
    for (let i = 0; i < burst.requests.length; i += 1) {
      if (!accepted[i]) {
        doneMs[i] = deductEnd[i]; // 扣减失败，很快收到拒绝
        continue;
      }
      let worker = 0;
      for (let w = 1; w < workerFreeAt.length; w += 1) {
        if (workerFreeAt[w] < workerFreeAt[worker]) worker = w;
      }
      const start = Math.max(deductEnd[i], workerFreeAt[worker]);
      const end = start + createMs;
      workerFreeAt[worker] = end;
      doneMs[i] = end;
    }
  } else if (mode === 'queue-serial') {
    let cursor = 0;
    for (let i = 0; i < burst.requests.length; i += 1) {
      cursor += deductMs + (accepted[i] ? createMs : 0);
      doneMs[i] = cursor;
    }
  } else {
    throw new Error(`未知等待模型：${mode}`);
  }

  return { mode, ...summarizeWait(doneMs), samplesMs: doneMs };
}

// 复杂度按需要新增/维护的部件清点，评分 1（最简单）到 5（最复杂）。
export const COMPLEXITY_INVENTORY = Object.freeze({
  'pre-deduct-ttl': {
    score: 2,
    parts: [
      '数据库单行条件更新，复用现有关系型数据库，不新增中间件',
      '占用记录与过期时间（hold 表 / 订单字段）',
      '一个与支付超时同源的 TTL 配置',
      '超时关单与释放（定时扫描或惰性过期，需幂等）',
      '退款按发货状态分流的库存策略',
    ],
    infrastructure: '现有数据库 + 订单服务 + 一个定时任务',
  },
  'queue-serial': {
    score: 4,
    parts: [
      '消息队列或流处理设施（Redis Stream / Kafka / RocketMQ）',
      '生产端与请求幂等键',
      '每个 SKU 一个串行扣减消费者',
      '消费幂等与重复消息去重',
      '失败重试与死信队列',
      '积压监控与消费者扩容',
      '排队状态与结果异步通知（用户先看到“排队中”）',
    ],
    infrastructure: '新增队列基础设施及其运维、监控',
  },
});

// 按“实现复杂度评分升序、平均用户等待升序”两项排序，选出本场景的方案。
export function compareStrategies(burst = buildCanonicalBurst(), config = FLASHSALE_CONFIG) {
  const rows = [
    {
      id: 'pre-deduct-ttl',
      label: '预扣加超时释放',
      complexity: COMPLEXITY_INVENTORY['pre-deduct-ttl'],
      wait: computeWaitProfile(burst, config, 'pre-deduct-ttl'),
    },
    {
      id: 'queue-serial',
      label: '队列排队扣减',
      complexity: COMPLEXITY_INVENTORY['queue-serial'],
      wait: computeWaitProfile(burst, config, 'queue-serial'),
    },
  ];
  const ranking = [...rows].sort(
    (a, b) => a.complexity.score - b.complexity.score || a.wait.avgMs - b.wait.avgMs,
  );
  return {
    rule: '排序键：实现复杂度评分（低者优先）-> 平均结果等待毫秒（短者优先）',
    rows,
    ranking,
    chosen: ranking[0].id,
  };
}
