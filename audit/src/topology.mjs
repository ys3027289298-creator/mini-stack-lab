
// 审计写入拓扑选型：集中日志服务 vs 各服务自写各自的表
// 两个方案各算一次改造成本与查询耗时，按这两项加权排序，分低者胜
export const TOPOLOGIES = Object.freeze({
  CENTRAL: 'central_log_service',
  PER_SERVICE: 'per_service_tables',
});

// 输入为各方案的估算值；权重默认两项等权，合规场景可把查询耗时（跨服务追溯能力）调高
export function compareTopologies(options, { weights = { retrofitCost: 0.5, queryLatencyMs: 0.5 } } = {}) {
  const entries = Object.entries(options);
  const maxCost = Math.max(...entries.map(([, v]) => v.retrofitCost));
  const maxLatency = Math.max(...entries.map(([, v]) => v.queryLatencyMs));
  const scored = entries.map(([name, v]) => {
    const costScore = v.retrofitCost / maxCost;                 // 归一到 0~1，越大越差
    const latencyScore = v.queryLatencyMs / maxLatency;
    const score = weights.retrofitCost * costScore + weights.queryLatencyMs * latencyScore;
    return {
      name,
      retrofitCost: v.retrofitCost,
      queryLatencyMs: v.queryLatencyMs,
      note: v.note ?? '',
      score: +score.toFixed(4),
    };
  }).sort((a, b) => a.score - b.score);
  return { ranking: scored, choice: scored[0].name };
}

// 基准估算（人日 / 毫秒），数字按当前服务规模给出，误差目标 ±20%
// 集中式：所有服务改投递端 + 新建一个日志服务；自写式：每服务各改一次、查询侧再做关联层
export function baselineEstimates(serviceCount = 24) {
  return {
    [TOPOLOGIES.CENTRAL]: {
      // 新建日志服务 25 人日 + 每服务接入 1.5 人日
      retrofitCost: 25 + serviceCount * 1.5,
      // 单一存储，跨服务关联是一次带索引查询
      queryLatencyMs: 120,
      note: '查询/关联/链校验集中一处；需改所有服务并运维一个新服务',
    },
    [TOPOLOGIES.PER_SERVICE]: {
      // 每服务本地改造 0.8 人日，无新服务
      retrofitCost: serviceCount * 0.8,
      // 跨服务追溯要扇出 N 个表再归并，链路越长越慢
      queryLatencyMs: 80 + serviceCount * 35,
      note: '单服务改动小、无新组件；跨服务关联与全局链校验困难',
    },
  };
}
