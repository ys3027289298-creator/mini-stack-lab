
// 购物车：加购合并、库存上限、失效清理、金额计算
export function createCart() {
  const items = new Map();
  return {
    // 同商品同规格合并数量，不同规格分开
    add(sku, qty, { spec = '', price = 0, stock = Infinity } = {}) {
      if (!(qty > 0)) return { ok: false, reason: 'bad_qty' };
      const key = `${sku}|${spec}`;
      const cur = items.get(key);
      const next = (cur?.qty ?? 0) + qty;
      if (next > stock) return { ok: false, reason: 'no_stock', available: stock };
      items.set(key, { sku, spec, qty: next, price });
      return { ok: true, qty: next };
    },
    remove(key) { return items.delete(key); },
    get(key) { return items.get(key) ?? null; },
    // 金额：按分算，最后再除，避免浮点累加误差
    total() {
      let cents = 0;
      for (const it of items.values()) cents += Math.round(it.price * 100) * it.qty;
      return { cents, amount: cents / 100 };
    },
    // 失效：库存不足或已下架的要从车里清掉，并告诉用户是哪些
    sweep(check) {
      const removed = [];
      for (const [k, it] of items) {
        const r = check(it);
        if (!r.ok) { items.delete(k); removed.push({ key: k, reason: r.reason }); }
        else if (r.stock !== undefined && it.qty > r.stock) it.qty = r.stock;
      }
      return removed;
    },
    get size() { return items.size; },
    list() { return [...items.entries()].map(([k, v]) => ({ key: k, ...v })); },
  };
}
