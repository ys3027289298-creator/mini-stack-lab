
// 下单：库存占用、超时释放、状态
export function reserve(stock, qty) {
  if (stock < qty) return { ok: false, reason: "not_enough", stock };
  return { ok: true, stock: stock - qty };
}

// 超时释放：占用超过时限要自动还回去，时限由支付窗口定出
export function expired(reservedAt, now, windowMs) {
  return { expired: now - reservedAt > windowMs, left: Math.max(0, windowMs - (now - reservedAt)) };
}

// 状态：只能往前推，不能回退
const NEXT = { created: ["paid", "canceled"], paid: ["shipped", "refunded"], shipped: ["done"], done: [], canceled: [], refunded: [] };
export function transition(from, to) {
  return { ok: (NEXT[from] ?? []).includes(to), from, to };
}
