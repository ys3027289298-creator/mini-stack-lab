
// 积分：获得与消耗、过期、等级换算、上限
export function earn(points, amount, { dailyCap = 1000 } = {}) {
  const can = Math.max(0, dailyCap - (points.todayEarned ?? 0));
  const got = Math.min(amount, can);
  if (got <= 0) return { ok: false, reason: 'capped', got: 0 };
  return { ok: true, got, capped: got < amount };
}

// 消耗：优先用最早过期的，避免积分白白过期
export function spend(buckets, amount) {
  if (amount <= 0) return { ok: false, reason: 'bad_amount' };
  const total = buckets.reduce((a, b) => a + b.points, 0);
  if (total < amount) return { ok: false, reason: 'insufficient', total };
  const sorted = [...buckets].sort((a, b) => a.expireAt - b.expireAt);
  let left = amount;
  const used = [];
  for (const b of sorted) {
    if (left <= 0) break;
    const take = Math.min(b.points, left);
    used.push({ bucket: b.id, used: take });
    left -= take;
  }
  return { ok: true, used, remainder: left };
}

// 过期：只清过期且未被冻结的
export function expire(buckets, now) {
  const gone = buckets.filter((b) => b.expireAt <= now && !b.frozen);
  return { expired: gone.reduce((a, b) => a + b.points, 0), ids: gone.map((b) => b.id) };
}

// 等级：按累计获得而不是当前余额算，否则花了积分会掉级
export function level(totalEarned, thresholds = [0, 100, 500, 2000]) {
  let lv = 0;
  for (let i = 0; i < thresholds.length; i++) if (totalEarned >= thresholds[i]) lv = i;
  const next = thresholds[lv + 1];
  return { level: lv, next, toNext: next === undefined ? 0 : next - totalEarned };
}
