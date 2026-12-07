
// 购物车：添加合并、上限、失效、金额
export function add(items, item, max = 99) {
  const hit = items.find((i) => i.sku === item.sku);
  if (!hit) return { items: [...items, { ...item, qty: item.qty ?? 1 }], merged: false };
  const qty = Math.min(max, hit.qty + (item.qty ?? 1));
  return { items: items.map((i) => (i.sku === item.sku ? { ...i, qty } : i)), merged: true, capped: qty === max };
}

// 失效：下架或者库存为零的要从可结算里剔掉，但不能删
export function invalid(items) {
  return items.map((i) => ({ ...i, invalid: i.offShelf === true || i.stock === 0 }));
}

// 金额：按分算，数量乘单价再累加
export function total(items) {
  return { cents: items.filter((i) => !i.invalid).reduce((a, i) => a + Math.round(i.price * 100) * i.qty, 0) };
}
