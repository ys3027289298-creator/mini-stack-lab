
// 边缘函数：地域路由、冷启动、超时预算、缓存命中
export function pickRegion(clientRegion, regions) {
  if (!regions?.length) return null;
  const exact = regions.find((r) => r.name === clientRegion);
  if (exact) return exact;
  // 就近：按延迟表
  let best = null;
  for (const r of regions) {
    const ms = r.latency?.[clientRegion] ?? Infinity;
    if (!best || ms < (best.latency?.[clientRegion] ?? Infinity)) best = r;
  }
  return best;
}

// 总预算 = 冷启动 + 执行 + 回源，超了就要降级
export function budget({ coldMs = 0, execMs, originMs }, { totalMs }) {
  const used = coldMs + execMs + originMs;
  return { used, left: totalMs - used, exceeded: used > totalMs };
}

// 冷启动率：请求间隔与保活窗口的关系
export function coldStartRate(intervalMs, keepAliveMs) {
  if (intervalMs <= 0 || keepAliveMs <= 0) return -1;
  return intervalMs > keepAliveMs ? 1 : 0;
}

// 边缘缓存键：地域相关的必须带上地域
export function cacheKey(url, { varyRegion = false, region } = {}) {
  if (!url) return null;
  if (!varyRegion) return url;
  if (!region) return null;
  return `${region}|${url}`;
}
