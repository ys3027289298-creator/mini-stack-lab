
// 购物车：加购合并、库存上限、失效清理、金额计算
export function createCart() {
  const items = new Map();
  return {
    // 同商品同规格合并数量，不同规格分开
    // price 是元单位入参（兼容旧调用），priceCents 是整数分快照；二者给其一即可。
    // 合并数量时若本次没带新价格，保留首次加入时的快照价——购物车里存的是加入时价格，
    // 结算时才用价目表当前价重算。
    add(sku, qty, { spec = '', price, priceCents, stock = Infinity } = {}) {
      if (!(qty > 0)) return { ok: false, reason: 'bad_qty' };
      const key = `${sku}|${spec}`;
      const cur = items.get(key);
      const next = (cur?.qty ?? 0) + qty;
      if (next > stock) return { ok: false, reason: 'no_stock', available: stock };
      const explicitCents = Number.isInteger(priceCents) ? priceCents : undefined;
      const explicitYuan = price !== undefined ? price : undefined;
      const nextPriceCents = explicitCents
        ?? (explicitYuan !== undefined ? Math.round(explicitYuan * 100) : cur?.priceCents ?? 0);
      const nextPrice = explicitYuan !== undefined
        ? explicitYuan
        : explicitCents !== undefined
          ? explicitCents / 100
          : cur?.price ?? 0;
      items.set(key, { sku, spec, qty: next, price: nextPrice, priceCents: nextPriceCents });
      return { ok: true, qty: next };
    },
    remove(key) { return items.delete(key); },
    get(key) { return items.get(key) ?? null; },
    // 金额：全程按分（最小货币单位）累加，最后再除，避免浮点累加与中途取整误差
    total() {
      let cents = 0;
      for (const it of items.values()) {
        const unitCents = Number.isInteger(it.priceCents) ? it.priceCents : Math.round(it.price * 100);
        cents += unitCents * it.qty;
      }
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
