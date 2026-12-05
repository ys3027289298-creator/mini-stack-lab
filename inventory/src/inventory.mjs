
// 库存：预留、扣减、超卖防护、回滚
export function createStore() {
  const stock = new Map();
  const reserved = new Map();
  return {
    set(sku, n) { stock.set(sku, n); if (!reserved.has(sku)) reserved.set(sku, 0); },
    get(sku) { return stock.get(sku) ?? 0; },
    available(sku) { return (stock.get(sku) ?? 0) - (reserved.get(sku) ?? 0); },
    // 预留：先占住，不立刻扣，避免下单过程中被别人买走
    reserve(sku, n) {
      if (!(n > 0)) return { ok: false, reason: 'bad_qty' };
      if (this.available(sku) < n) return { ok: false, reason: 'short', available: this.available(sku) };
      reserved.set(sku, (reserved.get(sku) ?? 0) + n);
      return { ok: true, left: this.available(sku) };
    },
    // 确认：把预留变成真实扣减
    commit(sku, n) {
      const r = reserved.get(sku) ?? 0;
      if (r < n) return { ok: false, reason: 'not_reserved' };
      reserved.set(sku, r - n);
      stock.set(sku, (stock.get(sku) ?? 0) - n);
      return { ok: true, left: this.get(sku) };
    },
    // 释放：取消订单时把预留还回去，不能把库存加回去（本来就没扣）
    release(sku, n) {
      const r = reserved.get(sku) ?? 0;
      if (r < n) return { ok: false, reason: 'not_reserved' };
      reserved.set(sku, r - n);
      return { ok: true, available: this.available(sku) };
    },
  };
}

// 超卖检查：并发下的正确性靠「预留是原子的」，这里给出一个可测的判据
export function oversold(stock, committed) {
  return committed > stock ? { oversold: true, by: committed - stock } : { oversold: false };
}

// 补货：补货点由「日均销量乘提前期」定出，不能凭感觉
export function reorderPoint(dailySales, leadDays, { safetyDays = 3 } = {}) {
  return Math.ceil(dailySales * (leadDays + safetyDays));
}
