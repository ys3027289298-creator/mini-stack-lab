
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

// ===== 边缘策略三参数：命中率门槛、保活时长、突发阈值 =====
// 题目实测的各地「用户 -> 中心回源」延迟（ms）
export const REGION_ORIGIN_LATENCY_MS = Object.freeze({
  cn: 80, // 国内
  sea: 200, // 东南亚
  eu: 350, // 欧洲
  sa: 500, // 南美
});

// 热节点就近服务的单程延迟假设：边缘 PoP 离用户近，取 20ms
// （与仓库既有测试里 cn -> hk = 20ms 同量级；敏感性区间 10~30ms）
export const HOT_EDGE_LATENCY_MS = 20;

// 冷请求延迟取题目「两三百毫秒」的中值 250ms（冷启动主导，含本地执行/网络）
export const COLD_START_LATENCY_MS = 250;

// 三个交付参数（由下面的模型反解/标定，见 edge/bench/edge-policy-sim.mjs）
export const HIT_RATE_GATE = 0.75; // 命中率门槛：75%
export const KEEP_ALIVE_MS = 300_000; // 保活时长：5 分钟
export const BURST_GROWTH_THRESHOLD = 1.0; // 突发阈值：环比增幅 +100%（速率翻倍）
export const BURST_HOLD_MS = 300_000; // 突发触发后临时保留时长：5 分钟

// 题目给的摊薄式子：平均延迟 = 命中率 × 热启动延迟 + (1 - 命中率) × 冷启动延迟
export function averageEdgeLatency({
  hitRate,
  hotMs = HOT_EDGE_LATENCY_MS,
  coldMs = COLD_START_LATENCY_MS,
} = {}) {
  if (!Number.isFinite(hitRate) || hitRate < 0 || hitRate > 1) {
    throw new RangeError(`hitRate 必须在 [0,1] 内，收到 ${String(hitRate)}`);
  }
  return hitRate * hotMs + (1 - hitRate) * coldMs;
}

// 从摊薄式子反解「边缘平均延迟 < 回源延迟」所需的命中率下限：
// h* = (coldMs - originMs) / (coldMs - hotMs)
// 若冷请求延迟本身已不慢于回源（coldMs <= originMs，如欧洲/南美），任意命中率都更快，返回 0。
export function breakEvenHitRate({
  originMs,
  hotMs = HOT_EDGE_LATENCY_MS,
  coldMs = COLD_START_LATENCY_MS,
} = {}) {
  if (![originMs, hotMs, coldMs].every((v) => Number.isFinite(v) && v > 0)) {
    throw new RangeError('originMs/hotMs/coldMs 都必须是正数');
  }
  const denom = coldMs - hotMs;
  if (denom <= 0) throw new RangeError('冷启动延迟必须大于热启动延迟');
  if (coldMs <= originMs) return 0;
  return (coldMs - originMs) / denom;
}

// 全网命中率门槛：各地分别反解后取最苛刻（h* 最大，即延迟差最小的国内），
// 再向上取到 0.05 的运营网格作为可执行门槛。标称参数下 h*≈0.739 -> 0.75。
export function fleetHitRateGate({
  regions = REGION_ORIGIN_LATENCY_MS,
  hotMs = HOT_EDGE_LATENCY_MS,
  coldMs = COLD_START_LATENCY_MS,
} = {}) {
  const rows = Object.entries(regions).map(([region, originMs]) => ({
    region,
    originMs,
    hMin: breakEvenHitRate({ originMs, hotMs, coldMs }),
  }));
  const binding = rows.reduce((worst, row) => (row.hMin > worst.hMin ? row : worst), rows[0]);
  if (!binding) throw new RangeError('regions 不能为空');
  const gate = Math.min(1, Math.ceil(binding.hMin * 20) / 20);
  return { rows, bindingRegion: binding.region, hMin: binding.hMin, gate };
}

// 泊松到达下请求落在热节点的概率：相邻请求间隔 ~ Exp(ratePerSec)，
// 上一个请求距今 <= keepAliveMs 即仍热：h = 1 - exp(-ratePerSec * keepAliveMs / 1000)
export function warmHitProbability({ ratePerSec, keepAliveMs }) {
  if (!Number.isFinite(ratePerSec) || ratePerSec < 0) {
    throw new RangeError(`ratePerSec 必须是非负数，收到 ${String(ratePerSec)}`);
  }
  if (!Number.isFinite(keepAliveMs) || keepAliveMs <= 0) {
    throw new RangeError(`keepAliveMs 必须是正数，收到 ${String(keepAliveMs)}`);
  }
  return 1 - Math.exp(-(ratePerSec / 1000) * keepAliveMs);
}

// 反解：密度 ratePerSec 的节点要达到目标命中率 hitGate，所需的最小保活时长（ms）：
// T >= -ln(1 - hitGate) / ratePerMs
export function keepAliveForHitTarget({ ratePerSec, hitGate = HIT_RATE_GATE }) {
  if (!Number.isFinite(ratePerSec) || ratePerSec <= 0) return Infinity;
  if (!Number.isFinite(hitGate) || hitGate <= 0 || hitGate >= 1) {
    throw new RangeError(`hitGate 必须在 (0,1) 内，收到 ${String(hitGate)}`);
  }
  return -Math.log(1 - hitGate) / (ratePerSec / 1000);
}

// 环比增幅：g = (本期速率 - 上期速率) / 上期速率；ratio = 本期/上期（倍数）。
// 上期为 0 时按「从零起量」处理：本期也为 0 记 0，否则增幅为 Infinity（典型突发）。
export function periodGrowth({ currentRate, previousRate }) {
  if (![currentRate, previousRate].every((v) => Number.isFinite(v) && v >= 0)) {
    throw new RangeError('速率必须是非负数');
  }
  if (previousRate === 0) {
    return currentRate === 0
      ? { growth: 0, ratio: 1 }
      : { growth: Infinity, ratio: Infinity };
  }
  return {
    growth: (currentRate - previousRate) / previousRate,
    ratio: currentRate / previousRate,
  };
}

// 突发判定：环比增幅达到阈值（默认 +100%，即速率翻倍）即判突发。
export function isBurstRate({
  currentRate,
  previousRate,
  growthThreshold = BURST_GROWTH_THRESHOLD,
} = {}) {
  const { growth, ratio } = periodGrowth({ currentRate, previousRate });
  const burst = Number.isFinite(growth) ? growth >= growthThreshold : currentRate > 0;
  return { burst, growth, ratio, growthThreshold };
}

// 回收决策：空闲超过保活窗口（与 coldStartRate 的严格大于一致）且不在突发保留期才回收。
// 突发兜底：burstActive 为真时一律不回收，临时保留节点。
export function reclaimDecision({
  idleMs,
  keepAliveMs = KEEP_ALIVE_MS,
  burstActive = false,
} = {}) {
  if (![idleMs, keepAliveMs].every((v) => Number.isFinite(v) && v >= 0)) {
    throw new RangeError('idleMs/keepAliveMs 必须是非负数');
  }
  const idleExpired = idleMs > keepAliveMs;
  const reclaim = idleExpired && !burstActive;
  return {
    reclaim,
    idleExpired,
    burstActive,
    retainReason: burstActive ? 'burst-guard' : idleExpired ? null : 'keep-alive',
  };
}
