// 配置生效值导出接口（配置规范 R2）：按环境分组导出全部配置项的实际生效值，
// 附带每条值的来源；提供环境差异计数、维护扫描（阈值 10）、新环境上线核对。

import { stableStringify } from './default-policy.mjs';
import { loadEffective } from './environment-loader.mjs';

export const MAINTENANCE_DIFF_THRESHOLD = 10;

// 生成按环境分组的导出报告。报告对象本身不含时间戳，两次生成可逐字节比对。
export function buildExportReport({ envs, registry }) {
  const loaded = loadEffective({ envs, registry });
  const environments = loaded.environments.map((env) => ({
    envId: env.envId,
    extends: env.extends,
    keyCount: registry.size(),
    defaultedCount: Object.values(env.entries).filter((entry) => entry.defaulted).length,
    entries: registry.keys().map((key) => env.entries[key]),
  }));
  return {
    format: 'config-effective-values/v1',
    groupedBy: 'environment',
    totalKeys: registry.size(),
    environmentCount: environments.length,
    environments,
    issues: loaded.issues,
    digest: loaded.digest,
  };
}

function deepEqualJson(a, b) {
  return stableStringify(a) === stableStringify(b);
}

// 两个环境逐键比较生效值，返回差异条数与明细。差异只看实际生效值。
export function diffEnvironments(report, aId, bId) {
  const a = report.environments.find((env) => env.envId === aId);
  const b = report.environments.find((env) => env.envId === bId);
  if (!a) throw new Error(`diffEnvironments: 报告中没有环境 ${aId}`);
  if (!b) throw new Error(`diffEnvironments: 报告中没有环境 ${bId}`);
  const aEntries = new Map(a.entries.map((entry) => [entry.key, entry]));
  const bEntries = new Map(b.entries.map((entry) => [entry.key, entry]));
  const keys = [...new Set([...aEntries.keys(), ...bEntries.keys()])].sort();
  const differences = [];
  for (const key of keys) {
    const ae = aEntries.get(key);
    const be = bEntries.get(key);
    const av = ae ? ae.value : undefined;
    const bv = be ? be.value : undefined;
    if (!deepEqualJson(av, bv)) {
      differences.push({
        key,
        a: av,
        b: bv,
        aSource: ae ? ae.source : null,
        bSource: be ? be.source : null,
      });
    }
  }
  return { a: aId, b: bId, comparedKeys: keys.length, diffCount: differences.length, differences };
}

// 全部环境两两差异矩阵。
export function diffMatrix(report) {
  const ids = report.environments.map((env) => env.envId);
  const pairs = [];
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const diff = diffEnvironments(report, ids[i], ids[j]);
      pairs.push({ a: ids[i], b: ids[j], diffCount: diff.diffCount });
    }
  }
  return pairs;
}

// 维护扫描：任意环境对差异条数超过阈值（默认 10，规则是「超过十条」），
// 就判定至少一个环境没有维护，列出被标记的环境与对照对象。
export function maintenanceScan(report, { threshold = MAINTENANCE_DIFF_THRESHOLD } = {}) {
  const pairs = diffMatrix(report).map((pair) => ({
    ...pair,
    overThreshold: pair.diffCount > threshold,
  }));
  const flagged = new Map();
  for (const pair of pairs) {
    if (!pair.overThreshold) continue;
    for (const [envId, other] of [
      [pair.a, pair.b],
      [pair.b, pair.a],
    ]) {
      if (!flagged.has(envId)) flagged.set(envId, { envId, maxDiffCount: 0, against: [] });
      const row = flagged.get(envId);
      row.against.push({ envId: other, diffCount: pair.diffCount });
      row.maxDiffCount = Math.max(row.maxDiffCount, pair.diffCount);
    }
  }
  return {
    threshold,
    pairs,
    flagged: [...flagged.values()].sort((x, y) => y.maxDiffCount - x.maxDiffCount),
    ok: flagged.size === 0,
  };
}

// 新环境上线核对：列出所有仍在使用默认值的键（尤其是受治理安全键），
// 并与参考环境（默认 production）逐条比对。
export function checkNewEnvironment(report, envId, { reference = 'production' } = {}) {
  const env = report.environments.find((item) => item.envId === envId);
  if (!env) throw new Error(`checkNewEnvironment: 报告中没有环境 ${envId}`);
  const defaultedEntries = env.entries.filter((entry) => entry.defaulted);
  const safetyDefaulted = defaultedEntries
    .filter((entry) => entry.governed)
    .map((entry) => ({
      key: entry.key,
      value: entry.value,
      policyBasis: entry.policyBasis,
      reviewRequired: entry.reviewRequired,
    }));
  const referenceDiff = diffEnvironments(report, envId, reference);
  return {
    envId,
    reference,
    extends: env.extends,
    keyCount: env.keyCount,
    defaultedCount: defaultedEntries.length,
    defaultedKeys: defaultedEntries.map((entry) => entry.key),
    safetyDefaulted,
    manualReviewQueue: safetyDefaulted.filter((entry) => entry.reviewRequired),
    diffVsReference: referenceDiff,
    // 安全键存在「无法判定」项时不能直接放行；其余默认值要求上线人逐条确认。
    blockingReview: safetyDefaulted.some((entry) => entry.reviewRequired),
  };
}

// 导出为格式化 JSON 文本。
export function toJson(report) {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function csvCell(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

// 导出为 CSV：一行一个「环境 × 配置项」生效值，方便表格工具核对。
export function toCsv(report) {
  const header = [
    'env_id',
    'extends',
    'key',
    'value',
    'source',
    'source_env',
    'defaulted',
    'policy_basis',
  ];
  const lines = [header.join(',')];
  for (const env of report.environments) {
    for (const entry of env.entries) {
      // 所有单元格统一经过一次 csvCell 转义，值不要预先编码。
      const row = [
        env.envId,
        env.extends ?? '',
        entry.key,
        entry.value,
        entry.source,
        entry.sourceEnv ?? '',
        entry.defaulted,
        entry.policyBasis ?? '',
      ];
      lines.push(row.map(csvCell).join(','));
    }
  }
  return `${lines.join('\n')}\n`;
}

// 接口工厂：loader 可以是同步环境数组，也可以是返回环境数组的异步读取器
// （真实环境里对应配置中心 / 数据库读取，接口形状不变）。
export function createConfigExportApi({ registry, envs, loadEnvironments } = {}) {
  if (!registry) throw new Error('createConfigExportApi: 缺少 registry');
  const loader = loadEnvironments ?? (async () => envs);

  async function report() {
    const resolvedEnvs = await loader();
    return buildExportReport({ envs: resolvedEnvs, registry });
  }

  return {
    // 按环境分组的完整生效值报告对象。
    async exportGrouped() {
      return report();
    },
    async exportJson() {
      return toJson(await report());
    },
    async exportCsv() {
      return toCsv(await report());
    },
    // 取单个环境的全部生效值映射，或单个键的生效值。
    async effective(envId, key) {
      const current = await report();
      const env = current.environments.find((item) => item.envId === envId);
      if (!env) throw new Error(`effective: 未知环境 ${envId}`);
      if (key === undefined) {
        return Object.fromEntries(env.entries.map((entry) => [entry.key, entry.value]));
      }
      const entry = env.entries.find((item) => item.key === key);
      if (!entry) throw new Error(`effective: 环境 ${envId} 没有配置项 ${key}`);
      return entry.value;
    },
    async diff(aId, bId) {
      return diffEnvironments(await report(), aId, bId);
    },
    async diffMatrix() {
      return diffMatrix(await report());
    },
    async maintenanceScan(options) {
      return maintenanceScan(await report(), options);
    },
    async onboard(envId, options) {
      return checkNewEnvironment(await report(), envId, options);
    },
  };
}
