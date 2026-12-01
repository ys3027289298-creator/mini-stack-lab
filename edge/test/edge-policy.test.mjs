import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  REGION_ORIGIN_LATENCY_MS,
  HOT_EDGE_LATENCY_MS,
  COLD_START_LATENCY_MS,
  HIT_RATE_GATE,
  KEEP_ALIVE_MS,
  BURST_GROWTH_THRESHOLD,
  averageEdgeLatency,
  breakEvenHitRate,
  fleetHitRateGate,
  warmHitProbability,
  keepAliveForHitTarget,
  periodGrowth,
  isBurstRate,
  reclaimDecision,
} from '../src/edge.mjs';

// 题目给的四个地域延迟常量
test('地域延迟表与题面一致', () => {
  assert.deepEqual(REGION_ORIGIN_LATENCY_MS, { cn: 80, sea: 200, eu: 350, sa: 500 });
  assert.equal(HOT_EDGE_LATENCY_MS, 20);
  assert.equal(COLD_START_LATENCY_MS, 250); // 200~300 中值
});

// 摊薄式子：L = h*热 + (1-h)*冷
test('平均延迟公式端点与中点', () => {
  assert.equal(averageEdgeLatency({ hitRate: 1 }), HOT_EDGE_LATENCY_MS);
  assert.equal(averageEdgeLatency({ hitRate: 0 }), COLD_START_LATENCY_MS);
  // h=0.75 -> 0.75*20 + 0.25*250 = 77.5，恰好略低于国内回源 80
  assert.equal(averageEdgeLatency({ hitRate: HIT_RATE_GATE }), 77.5);
  assert.equal(averageEdgeLatency({ hitRate: 0.75 }), 77.5);
  assert.throws(() => averageEdgeLatency({ hitRate: 1.2 }), RangeError);
});

// 反解命中率下限：国内是最苛刻地域，标称参数下 h*≈0.739，按 0.05 网格取整 = 0.75（题面七成五）
test('反解国内命中率下限约 0.74，门槛取 0.75', () => {
  const hMinCn = breakEvenHitRate({ originMs: 80 });
  assert.ok(Math.abs(hMinCn - 170 / 230) < 1e-12, `hMinCn=${hMinCn}`);
  assert.ok(hMinCn > 0.73 && hMinCn < 0.75);
  const fleet = fleetHitRateGate();
  assert.equal(fleet.bindingRegion, 'cn');
  assert.equal(fleet.gate, 0.75);
  assert.equal(HIT_RATE_GATE, 0.75);
  // 恰好在 hMin 处平均延迟等于回源 80
  assert.ok(Math.abs(averageEdgeLatency({ hitRate: hMinCn }) - 80) < 1e-9);
});

// 越远的地域边缘优势越大：东南亚 h*≈0.217；欧洲/南美冷请求都比回源快，h*=0
test('远地域门槛更低甚至为 0', () => {
  assert.ok(Math.abs(breakEvenHitRate({ originMs: 200 }) - 50 / 230) < 1e-12);
  assert.equal(breakEvenHitRate({ originMs: 350 }), 0);
  assert.equal(breakEvenHitRate({ originMs: 500 }), 0);
});

// 冷启动取区间两端时，国内 h* 落在 0.63~0.82，0.75 在区间中央（两成容差覆盖）
test('冷启动不确定性下 0.75 门槛稳健', () => {
  const low = breakEvenHitRate({ originMs: 80, coldMs: 200, hotMs: 10 });
  const high = breakEvenHitRate({ originMs: 80, coldMs: 300, hotMs: 30 });
  assert.ok(low > 0.6 && low < 0.7);
  assert.ok(high > 0.75 && high < 0.85);
  assert.ok(HIT_RATE_GATE >= low && HIT_RATE_GATE <= high * 1.05);
});

// 泊松命中概率：T=0 趋近 0；T 很大趋近 1；ρT=ln4 时恰为 0.75
test('泊松热命中概率与反解保活时长', () => {
  assert.equal(warmHitProbability({ ratePerSec: 0, keepAliveMs: 300_000 }), 0);
  const atGate = warmHitProbability({ ratePerSec: 0.004621, keepAliveMs: 300_000 });
  assert.ok(Math.abs(atGate - 0.75) < 0.01);
  // 密度 0.005/s（平均间隔 200s）、目标 0.75 -> 最小保活 ≈ 277s，推荐 300s 覆盖
  const tMin = keepAliveForHitTarget({ ratePerSec: 0.005, hitGate: 0.75 });
  assert.ok(tMin > 270_000 && tMin < 285_000, `tMin=${tMin}`);
  assert.ok(KEEP_ALIVE_MS >= tMin);
  assert.equal(KEEP_ALIVE_MS, 300_000); // 5 分钟
  assert.throws(() => warmHitProbability({ ratePerSec: -1, keepAliveMs: 1000 }), RangeError);
});

// 环比增幅与突发判定：阈值 +100%（翻倍）
test('环比增幅计算与翻倍阈值', () => {
  assert.deepEqual(periodGrowth({ currentRate: 20, previousRate: 10 }), { growth: 1, ratio: 2 });
  assert.deepEqual(periodGrowth({ currentRate: 15, previousRate: 10 }), { growth: 0.5, ratio: 1.5 });
  assert.equal(isBurstRate({ currentRate: 20, previousRate: 10 }).burst, true);
  // 19/10 = 1.9 倍，环比增幅 +90%，未达 +100% 门槛
  assert.equal(isBurstRate({ currentRate: 19, previousRate: 10 }).burst, false);
  assert.equal(isBurstRate({ currentRate: 10, previousRate: 10 }).burst, false);
  // 从上期 0 起量算突发
  assert.equal(isBurstRate({ currentRate: 5, previousRate: 0 }).burst, true);
  assert.equal(isBurstRate({ currentRate: 0, previousRate: 0 }).burst, false);
  assert.equal(BURST_GROWTH_THRESHOLD, 1);
});

// 回收决策：空闲超时才回收；突发期间强制保留
test('回收决策尊重保活窗口与突发兜底', () => {
  assert.deepEqual(
    reclaimDecision({ idleMs: 1000, keepAliveMs: KEEP_ALIVE_MS }),
    { reclaim: false, idleExpired: false, burstActive: false, retainReason: 'keep-alive' },
  );
  assert.equal(reclaimDecision({ idleMs: 300_001, keepAliveMs: KEEP_ALIVE_MS }).reclaim, true);
  // 边界：等于保活时长不回收（与 coldStartRate 的 interval > keepAlive 一致）
  assert.equal(reclaimDecision({ idleMs: 300_000, keepAliveMs: KEEP_ALIVE_MS }).reclaim, false);
  // 突发兜底：即使空闲超时也不回收
  const guarded = reclaimDecision({ idleMs: 600_000, keepAliveMs: KEEP_ALIVE_MS, burstActive: true });
  assert.equal(guarded.reclaim, false);
  assert.equal(guarded.retainReason, 'burst-guard');
});

// 反例量化：突发后全冷（h=0）平均 250ms，是国内回源 80ms 的 3.1 倍，不如回源
test('全冷突发比回源差，门槛附近才反超', () => {
  const allCold = averageEdgeLatency({ hitRate: 0 });
  assert.equal(allCold, 250);
  assert.ok(allCold / REGION_ORIGIN_LATENCY_MS.cn > 3);
  const atGate = averageEdgeLatency({ hitRate: HIT_RATE_GATE });
  assert.ok(atGate < REGION_ORIGIN_LATENCY_MS.cn);
});
