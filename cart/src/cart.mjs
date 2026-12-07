
// 购物车：加购合并、数量上限、价格快照、失效清理、金额计算、结算

// 同一商品的数量上限，超过的部分截断；截断必须显式告知
export const MAX_QTY = 99;

export function createCart() {
  const items = new Map();
  return {
    // 同商品同规格合并数量，不同规格分开；合并后超上限的部分截断
    add(sku, qty, { spec = '', price = 0, stock = Infinity } = {}) {
      if (!(qty > 0)) return { ok: false, reason: 'bad_qty' };
      const key = `${sku}|${spec}`;
      const cur = items.get(key);
      const merged = (cur?.qty ?? 0) + qty;
      if (merged > stock) return { ok: false, reason: 'no_stock', available: stock };
      const next = Math.min(merged, MAX_QTY);
      // 判据：合并前后的数量差大于零即发生了截断，
      // 告知内容必须包含上限值 cap 和被截掉的数量 dropped
      const dropped = merged - next;
      items.set(key, { sku, spec, qty: next, price, valid: cur?.valid ?? true });
      if (dropped > 0) return { ok: true, qty: next, truncated: true, cap: MAX_QTY, dropped };
      return { ok: true, qty: next };
    },
    remove(key) { return items.delete(key); },
    get(key) { return items.get(key) ?? null; },
    // 金额：按分算，最后再除，避免浮点累加误差；只算有效商品，和结算口径一致
    total() {
      let cents = 0;
      for (const it of items.values()) {
        if (it.valid === false) continue;
        cents += Math.round(it.price * 100) * it.qty;
      }
      return { cents, amount: cents / 100 };
    },
    // 失效：库存不足或已下架的标成失效，保留在列表里，但从可结算中剔除
    sweep(check) {
      const invalid = [];
      for (const [k, it] of items) {
        const r = check(it);
        if (!r.ok) { it.valid = false; invalid.push({ key: k, reason: r.reason }); }
        else if (r.stock !== undefined && it.qty > r.stock) it.qty = r.stock;
      }
      return invalid;
    },
    // 结算：以加购时的快照价为准；失效商品在结算前剔一次；优惠顺序固定
    checkout({ prices = {}, promos = [] } = {}) {
      const notices = [];
      const bill = [];
      const excluded = [];
      // 剔除动作在结算前做一次，判据是商品的有效标志；失效的留在列表里不进账单
      for (const [k, it] of items) {
        if (it.valid === false) { excluded.push(k); continue; }
        bill.push({ key: k, ...it });
      }
      let cents = 0;
      const changed = [];
      for (const it of bill) {
        const snap = Math.round(it.price * 100);
        cents += snap * it.qty;
        const cur = prices[it.key] ?? prices[it.sku];
        if (cur !== undefined && Math.round(cur * 100) !== snap) {
          changed.push({ key: it.key, snapshot: it.price, current: cur });
        }
      }
      // 判据：用户看到的价（快照）和结算的价相等；不等时给一次明确提示，仍按快照价结算
      if (changed.length > 0) notices.push({ type: 'price_changed', items: changed });
      // 优惠顺序定死：先折扣、后满减——这是用户实付最少的顺序，写进 README
      // 两种顺序的差额 = 满减金额 × (1 − 折扣率)
      let payable = cents;
      for (const p of promos) {
        if (p.type === 'discount') payable = Math.round(payable * p.rate);
      }
      for (const p of promos) {
        if (p.type === 'full_reduction' && payable >= Math.round(p.threshold * 100)) {
          payable -= Math.round(p.off * 100);
        }
      }
      if (payable < 0) payable = 0;
      return { items: bill, excluded, cents: payable, amount: payable / 100, notices };
    },
    get size() { return items.size; },
    list() { return [...items.entries()].map(([k, v]) => ({ key: k, ...v })); },
  };
}
