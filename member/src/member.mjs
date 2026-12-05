
// 会员：等级判定、成长值、权益、降级保护
export function level(exp, thresholds = [0, 500, 2000, 8000]) {
  let lv = 0;
  for (let i = 0; i < thresholds.length; i++) if (exp >= thresholds[i]) lv = i;
  return { level: lv, next: thresholds[lv + 1] ?? null, gap: thresholds[lv + 1] === undefined ? 0 : thresholds[lv + 1] - exp };
}

// 成长值：消费加、退款减，但只扣到当前等级的下限，不直接掉级
export function adjust(exp, delta, thresholds = [0, 500, 2000, 8000]) {
  const cur = level(exp, thresholds).level;
  const floor = thresholds[cur];
  const next = exp + delta;
  if (delta >= 0) return { exp: next, clamped: false };
  const clamped = Math.max(floor, next);
  return { exp: clamped, clamped: clamped !== next, dropped: false };
}

// 权益：按等级取，等级不够的降级到默认权益而不是报错
export function benefit(table, lv, key) {
  for (let i = lv; i >= 0; i--) {
    if (table[i] && table[i][key] !== undefined) return { value: table[i][key], fromLevel: i };
  }
  return { value: null, fromLevel: null };
}

// 有效期：等级有时效，到期未续要降级
export function expired(grantedAt, now, { validMs = 365 * 86400000 } = {}) {
  return { expired: now - grantedAt > validMs, ageMs: now - grantedAt };
}
