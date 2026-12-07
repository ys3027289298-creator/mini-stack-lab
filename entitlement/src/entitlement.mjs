
// 权益：授予、消耗、过期、继承
export function grant(list, item) {
  if (list.some((x) => x.id === item.id)) return { ok: false, reason: "exists" };
  return { ok: true, list: [...list, { ...item, used: 0 }] };
}

// 消耗：先扣快到期的，再扣长期的，否则用户手里的短期权益会白白过期
export function consume(list, amount, now) {
  const sorted = [...list].filter((x) => (x.expiresAt ?? Infinity) > now)
    .sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
  let left = amount;
  const taken = new Map();
  // 按到期时间先后扣，不能按数组原顺序
  for (const x of sorted) {
    if (left <= 0) break;
    const take = Math.min(left, (x.total ?? 1) - x.used);
    left -= take;
    taken.set(x.id, take);
  }
  const out = list.map((x) => (taken.has(x.id) ? { ...x, used: x.used + taken.get(x.id) } : x));
  return { list: out, left, ok: left === 0 };
}

// 过期：过期之后不能用，但要保留记录供审计
export function prune(list, now) {
  return { active: list.filter((x) => (x.expiresAt ?? Infinity) > now), expired: list.filter((x) => (x.expiresAt ?? Infinity) <= now) };
}

// 继承：子账号的权益从父账号继承，但不能超出父账号的余量
export function inherit(parent, child) {
  const left = (parent.total ?? 0) - parent.used;
  return { available: Math.min(left, child.want ?? 0), from: parent.id };
}
