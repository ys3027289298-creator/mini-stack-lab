// 治理度量：脏数据规模与回溯判定、环境差异阈值之外的月度风险面算式、月度节奏。

const DAY_MS = 24 * 60 * 60 * 1000;

// 从单据直接汇总影响面：金额一律按分（整数）累加，平均金额允许小数。
export function exposureFromDocs(docs) {
  const list = docs ?? [];
  const count = list.length;
  let totalCents = 0;
  for (const doc of list) {
    if (!Number.isInteger(doc.amountCents) || doc.amountCents < 0) {
      throw new Error(`exposureFromDocs: 单据 ${doc?.docId ?? '?'} 的 amountCents 必须是非负整数`);
    }
    totalCents += doc.amountCents;
  }
  return {
    count,
    totalCents,
    totalYuan: totalCents / 100,
    avgAmountCents: count === 0 ? 0 : totalCents / count,
    exposureCents: totalCents,
  };
}

// 影响面估算公式：未走控制的单据数 × 平均金额。
export function dirtyExposure({ count, avgAmountCents } = {}) {
  if (!Number.isInteger(count) || count < 0) {
    throw new Error('dirtyExposure: count 必须是非负整数');
  }
  if (typeof avgAmountCents !== 'number' || !Number.isFinite(avgAmountCents) || avgAmountCents < 0) {
    throw new Error('dirtyExposure: avgAmountCents 必须是非负有限数');
  }
  const exposureCents = Math.round(count * avgAmountCents);
  return { count, avgAmountCents, exposureCents, exposureYuan: exposureCents / 100 };
}

// 回溯清理判定：这些单据已经同步进财务系统，而财务数据同形、事后无法识别，
// 所以只要存在脏单据就必须回溯；materialityCents 用于决定处置优先级。
export function cleanupDecision(exposure, { financeSynced = true, materialityCents = 0 } = {}) {
  if (!exposure || typeof exposure.exposureCents !== 'number') {
    throw new Error('cleanupDecision: 需要 dirtyExposure / exposureFromDocs 的结果');
  }
  const backfillRequired = financeSynced && exposure.count > 0;
  return {
    backfillRequired,
    material: exposure.exposureCents > materialityCents,
    exposureCents: exposure.exposureCents,
    exposureYuan: exposure.exposureCents / 100,
    count: exposure.count,
    reason: backfillRequired
      ? 'bypass-docs-synced-to-finance-and-indistinguishable'
      : 'no-dirty-records-or-not-synced',
  };
}

// 月度风险面算式：配置项总数 N × 默认值占比 r。
// defaultedKeys 是该范围内实际生效值来自默认的配置项数。
export function riskSurface({ totalKeys, defaultedKeys }) {
  if (!Number.isInteger(totalKeys) || totalKeys < 0) {
    throw new Error('riskSurface: totalKeys 必须是非负整数');
  }
  if (!Number.isInteger(defaultedKeys) || defaultedKeys < 0 || defaultedKeys > totalKeys) {
    throw new Error('riskSurface: defaultedKeys 必须是 0..totalKeys 的整数');
  }
  const defaultRatio = totalKeys === 0 ? 0 : defaultedKeys / totalKeys;
  return {
    totalKeys,
    defaultedKeys,
    defaultRatio: Number(defaultRatio.toFixed(4)),
    potentialRisk: Math.round(totalKeys * defaultRatio),
  };
}

// 生成某月的风险月报：每个环境一行风险面，外加舰队汇总。
export function monthlyRiskReport({ registry, report, month }) {
  if (!registry || typeof registry.size !== 'function') {
    throw new Error('monthlyRiskReport: 缺少 registry');
  }
  if (!report || !Array.isArray(report.environments)) {
    throw new Error('monthlyRiskReport: 缺少 export 报告');
  }
  if (typeof month !== 'string' || !/^\d{4}-\d{2}$/.test(month)) {
    throw new Error('monthlyRiskReport: month 格式应为 YYYY-MM');
  }
  const totalKeys = registry.size();
  const environments = report.environments.map((env) => ({
    envId: env.envId,
    ...riskSurface({ totalKeys, defaultedKeys: env.defaultedCount }),
  }));
  const defaultedCells = environments.reduce((sum, env) => sum + env.defaultedKeys, 0);
  const totalCells = totalKeys * report.environmentCount;
  const fleetRatio = totalCells === 0 ? 0 : defaultedCells / totalCells;
  return {
    month,
    totalKeys,
    environmentCount: report.environmentCount,
    reportDigest: report.digest,
    environments,
    fleet: {
      defaultedCells,
      totalCells,
      defaultRatio: Number(fleetRatio.toFixed(4)),
      potentialRiskCells: defaultedCells,
    },
  };
}

// 月度节奏：从未跑过（lastRunAtMs 为空）或距上次达到 intervalDays 就该跑。
export function isMonthlyDue(lastRunAtMs, nowMs, { intervalDays = 30 } = {}) {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) {
    throw new Error('isMonthlyDue: nowMs 必须是有限时间戳');
  }
  if (lastRunAtMs === null || lastRunAtMs === undefined) return true;
  if (typeof lastRunAtMs !== 'number' || !Number.isFinite(lastRunAtMs)) {
    throw new Error('isMonthlyDue: lastRunAtMs 必须是有限时间戳或空');
  }
  return nowMs - lastRunAtMs >= intervalDays * DAY_MS;
}

// 把月报格式化成可直接打印 / 发群的纯文本。
export function formatMonthlyReport(monthly) {
  const lines = [
    `配置风险月报 ${monthly.month}`,
    `配置项总数 ${monthly.totalKeys}，环境数 ${monthly.environmentCount}`,
  ];
  for (const env of monthly.environments) {
    const percent = (env.defaultRatio * 100).toFixed(1);
    lines.push(
      `  ${env.envId}: 默认值生效 ${env.defaultedKeys}/${env.totalKeys}（${percent}%），潜在风险面 ${env.potentialRisk}`,
    );
  }
  const fleetPercent = (monthly.fleet.defaultRatio * 100).toFixed(1);
  lines.push(
    `舰队合计默认值单元格 ${monthly.fleet.defaultedCells}/${monthly.fleet.totalCells}（${fleetPercent}%）`,
  );
  lines.push('判据：开关关闭后无法事后发现的配置项必须默认严格；环境间生效值差异超过 10 条判定为未维护。');
  return lines.join('\n');
}
