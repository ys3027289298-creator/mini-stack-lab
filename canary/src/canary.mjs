
// 灰度发布：分流一致性、指标对比、自动回滚判定
export function bucket(userId, total = 10000) {
  let h = 0x811c9dc5;
  const s = String(userId);
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h % total;
}

// 同一用户永远同一边，避免来回切
export function assign(userId, percent, total = 10000) {
  if (percent <= 0) return 'stable';
  if (percent >= 100) return 'canary';
  return bucket(userId, total) < (percent / 100) * total ? 'canary' : 'stable';
}

// 两组指标对比：差值超过阈值就该回
export function compare(canary, stable, { maxDelta = 0.01 } = {}) {
  const deltas = {};
  const bad = [];
  for (const k of Object.keys(canary)) {
    if (typeof canary[k] !== 'number' || typeof stable[k] !== 'number') continue;
    const d = canary[k] - stable[k];
    deltas[k] = d;
    if (d > maxDelta) bad.push(k);
  }
  return { deltas, bad, rollback: bad.length > 0 };
}

// 需要多少样本才能判定：误差与样本数的平方根成反比
export function minSamples(effect, { alpha = 0.05, power = 0.8 } = {}) {
  if (effect <= 0) return -1;
  const z = 1.96 + 0.84;
  return Math.ceil((2 * z * z) / (effect * effect));
}
