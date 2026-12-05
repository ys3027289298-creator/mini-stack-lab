
// 结算（结账页）编排：
// 1. 金额全程用最小货币单位（分，整数），比例优惠在分上算完再四舍五入；
// 2. 购物车行里的 priceCents 是加购时的快照价，结算一律向价目表取当前价重算，
//    旧价只用来产出 priceChanges 变价提示；
// 3. 纯函数：价目表、券、时间都由调用方注入，同一组操作重放任意次金额相同。
// 多端购物车存储与合并在 sync/src/sync.mjs 的 createServerCart。
import { bestCents } from '../../coupon/src/coupon.mjs';

export function yuanToCents(yuan) {
  return Math.round(Number(yuan ?? 0) * 100);
}

export function centsToYuan(cents) {
  return Math.trunc(cents) / 100;
}

export function cartLineKey(sku, spec = '') {
  return `${sku}|${spec}`;
}

// 券对象归一化到分单位：
// 新写法用 offCents（分）与 percent 的 value/payRate（支付比例）；
// 旧写法 { type:'reduce', value: 30 } 的 value 按元解释，转成 offCents。
export function normalizeCoupon(c) {
  if (!c || typeof c !== 'object') return c;
  if (c.type === 'reduce') {
    if (c.offCents !== undefined || c.valueCents !== undefined) return { ...c };
    return { ...c, offCents: yuanToCents(c.value ?? 0) };
  }
  if (c.type === 'percent') {
    const out = { ...c, payRate: c.payRate ?? c.value ?? 1 };
    if (out.maxOffCents === undefined && c.maxOff !== undefined) out.maxOffCents = yuanToCents(c.maxOff);
    return out;
  }
  return { ...c };
}

// 价目表：key 为「sku|spec」，值为当前价（分）。
// 支持普通对象、Map，或直接传 (line) => priceCents 的函数。
export function createCatalog(prices = {}) {
  const map = prices instanceof Map ? new Map(prices) : new Map(Object.entries(prices));
  return {
    priceFor(key, sku, spec = '') {
      if (map.has(key)) return map.get(key);
      const specKey = cartLineKey(sku, spec);
      if (specKey !== key && map.has(specKey)) return map.get(specKey);
      if (map.has(sku)) return map.get(sku); // 允许只按 sku 定价
      return undefined;
    },
    get size() { return map.size; },
  };
}

function resolvePrice(catalog, line) {
  if (typeof catalog === 'function') return catalog(line);
  if (catalog && typeof catalog.priceFor === 'function') {
    return catalog.priceFor(line.key, line.sku, line.spec ?? '');
  }
  if (catalog instanceof Map) return catalog.get(line.key) ?? catalog.get(line.sku);
  if (catalog && typeof catalog === 'object') return catalog[line.key] ?? catalog[line.sku];
  return undefined;
}

// 把操作日志折叠成购物车行：同 key 合并数量，快照价取第一次加入时的价格。
export function foldCartOps(ops = []) {
  const lines = new Map();
  for (const op of ops) {
    if (!op || typeof op !== 'object') continue;
    if (op.op === 'remove') {
      lines.delete(op.key ?? cartLineKey(op.sku, op.spec ?? ''));
      continue;
    }
    if (op.op !== 'add') continue;
    const key = op.key ?? cartLineKey(op.sku, op.spec ?? '');
    if (!(Number.isInteger(op.qty) && op.qty > 0)) continue;
    const snapshotCents = Number.isInteger(op.priceCents) ? op.priceCents : yuanToCents(op.price);
    const cur = lines.get(key);
    if (cur) cur.qty += op.qty;
    else lines.set(key, { key, sku: op.sku, spec: op.spec ?? '', qty: op.qty, priceCents: snapshotCents });
  }
  return [...lines.values()];
}

// 结算报价。lines 中每行带加购快照 priceCents；应付金额全部按 catalog 当前价计算。
export function buildCheckout(input = {}) {
  const { lines = [], catalog, coupons = [], now = 0, scope } = input;
  const normalizedCoupons = (coupons ?? []).map(normalizeCoupon);
  const priced = [];
  let snapshotSubtotalCents = 0;
  let subtotalCents = 0;

  for (const raw of lines) {
    const key = raw.key ?? cartLineKey(raw.sku, raw.spec ?? '');
    if (!(Number.isInteger(raw.qty) && raw.qty > 0)) {
      return { ok: false, reason: 'bad_qty', key };
    }
    const snapshotCents = Number.isInteger(raw.priceCents) ? raw.priceCents : yuanToCents(raw.price);
    const currentCents = resolvePrice(catalog, { ...raw, key });
    if (!Number.isInteger(currentCents) || currentCents < 0) {
      return { ok: false, reason: 'price_unavailable', key, sku: raw.sku };
    }
    const lineCents = currentCents * raw.qty;
    const snapshotLineCents = snapshotCents * raw.qty;
    subtotalCents += lineCents;
    snapshotSubtotalCents += snapshotLineCents;
    priced.push({
      key,
      sku: raw.sku,
      spec: raw.spec ?? '',
      qty: raw.qty,
      snapshotPriceCents: snapshotCents,
      priceCents: currentCents,
      lineCents,
      snapshotLineCents,
      priceChanged: currentCents !== snapshotCents,
      deltaCents: currentCents - snapshotCents,
    });
  }

  // 券在当前价小计（分）上选择与计算，和购物车页共用同一个分单位引擎
  let couponOffCents = 0;
  let couponIds = [];
  let couponSteps = [];
  if (normalizedCoupons.length) {
    const sel = bestCents(normalizedCoupons, { amountCents: subtotalCents, now, scope, applied: [] });
    couponOffCents = sel.offCents;
    couponIds = sel.ids;
    couponSteps = sel.steps;
  }

  const totalCents = Math.max(0, subtotalCents - couponOffCents);
  const priceChanges = priced
    .filter((l) => l.priceChanged)
    .map((l) => ({
      key: l.key,
      sku: l.sku,
      spec: l.spec,
      qty: l.qty,
      snapshotPriceCents: l.snapshotPriceCents,
      priceCents: l.priceCents,
      deltaCents: l.deltaCents,
      lineDeltaCents: l.lineCents - l.snapshotLineCents,
    }));

  return {
    ok: true,
    currency: 'CNY',
    lines: priced,
    // 按加购快照价算的小计：购物车页面展示口径
    snapshotSubtotalCents,
    // 按结算当前价算的小计：结算页口径
    subtotalCents,
    couponOffCents,
    couponIds,
    couponSteps,
    totalCents,
    totalAmount: centsToYuan(totalCents),
    priceChanges,
    priceChanged: priceChanges.length > 0,
  };
}

// 购物车页报价：价目表就用各行的加购快照价，其余与结算完全同引擎。
// 价目未变时，它和 buildCheckout 的 totalCents 逐分相等；变价时差异可由 priceChanges 解释。
export function buildCartView(lines, coupons = [], opts = {}) {
  const snapshotPrices = Object.fromEntries(
    lines.map((l) => [
      l.key ?? cartLineKey(l.sku, l.spec ?? ''),
      Number.isInteger(l.priceCents) ? l.priceCents : yuanToCents(l.price),
    ]),
  );
  return buildCheckout({
    lines,
    catalog: createCatalog(snapshotPrices),
    coupons,
    now: opts.now ?? 0,
    scope: opts.scope,
  });
}

// 直接接 cart/src/cart.mjs 的 createCart() 产物
export function checkoutFromCart(cart, { catalog, coupons = [], now = 0, scope } = {}) {
  const lines = cart.list().map((it) => ({
    key: it.key,
    sku: it.sku,
    spec: it.spec,
    qty: it.qty,
    priceCents: it.priceCents,
    price: it.price,
  }));
  return buildCheckout({ lines, catalog, coupons, now, scope });
}

// 操作日志重放：同一组操作与同一份价目/券，重放两次必须得到同样的金额。
export function replayCartCheckout(ops, env = {}) {
  return buildCheckout({
    lines: foldCartOps(ops),
    catalog: env.catalog,
    coupons: env.coupons ?? [],
    now: env.now ?? 0,
    scope: env.scope,
  });
}
