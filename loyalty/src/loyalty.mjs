
// 积分：累计、等级、过期、兑换
export function earn(balance, amount, rate = 1) {
  return { balance: balance + Math.floor(amount * rate) };
}

// 等级：按累计获得算，不按当前余额算，否则兑换一次就降级
export function tier(earned) {
  const steps = [{ at: 10000, name: "gold" }, { at: 3000, name: "silver" }, { at: 0, name: "basic" }];
  return steps.find((s) => earned >= s.at).name;
}

// 过期：按批次先进先出，先到期的先扣
export function spend(lots, amount, now) {
  const sorted = [...lots].filter((l) => l.expiresAt > now).sort((a, b) => a.expiresAt - b.expiresAt);
  let left = amount;
  const out = [];
  for (const l of sorted) {
    const take = Math.min(left, l.points);
    left -= take;
    out.push({ ...l, points: l.points - take });
  }
  return { lots: out, left, ok: left === 0 };
}
