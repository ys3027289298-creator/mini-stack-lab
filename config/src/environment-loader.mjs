// 环境模型与生效值加载：显式继承图、确定性解析、重放校验、继承传播分析。

import { stableStringify } from './default-policy.mjs';

// 建立环境继承图。继承只能来自显式声明的 extends；
// 名字前缀相同（test 与 test-new）不会产生任何继承关系。
export function createEnvironmentGraph(envs) {
  const byId = new Map();
  for (const raw of envs ?? []) {
    if (!raw || typeof raw.id !== 'string' || raw.id.trim() === '') {
      throw new Error('createEnvironmentGraph: 存在缺少有效 id 的环境');
    }
    if (byId.has(raw.id)) throw new Error(`createEnvironmentGraph: 重复环境 ${raw.id}`);
    byId.set(raw.id, {
      id: raw.id,
      extends: raw.extends ?? null,
      values: { ...(raw.values ?? {}) },
    });
  }
  for (const env of byId.values()) {
    if (env.extends !== null && !byId.has(env.extends)) {
      throw new Error(`createEnvironmentGraph: 环境 ${env.id} 声明继承不存在的环境 ${env.extends}`);
    }
  }

  // 返回 [根环境, ..., 直接父环境, 自身] 的显式继承链，并检测环。
  const chainOf = (id) => {
    const chain = [];
    const seen = new Set();
    let current = id;
    while (current !== null) {
      if (seen.has(current)) throw new Error(`createEnvironmentGraph: 继承链存在环，卡在 ${current}`);
      seen.add(current);
      chain.unshift(current);
      current = byId.get(current).extends;
    }
    return chain;
  };
  for (const id of byId.keys()) chainOf(id);

  return {
    byId,
    chainOf,
    ids: [...byId.keys()].sort(),
  };
}

// 解析单个环境的全部配置项生效值。优先级：
// 环境自身显式值 > 最近的显式父环境值 > 更上层祖先值 > 规范策略默认值。
export function resolveEnvironment(envId, graph, registry) {
  if (!graph.byId.has(envId)) throw new Error(`resolveEnvironment: 未知环境 ${envId}`);
  const self = graph.byId.get(envId);
  const chain = graph.chainOf(envId);
  const entries = {};

  for (const key of registry.keys()) {
    const def = registry.get(key);
    let value;
    let source;
    let sourceEnv = null;
    let resolved = false;

    // 从自身向根找，第一个出现的显式赋值生效。
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const chainEnvId = chain[i];
      const values = graph.byId.get(chainEnvId).values;
      if (Object.prototype.hasOwnProperty.call(values, key)) {
        value = values[key];
        sourceEnv = chainEnvId;
        source = chainEnvId === envId ? 'override' : 'inherited';
        resolved = true;
        break;
      }
    }

    if (!resolved) {
      const decision = registry.policyFor(key);
      value = decision.value;
      source = 'default';
      entries[key] = {
        key,
        value,
        source,
        sourceEnv: null,
        defaulted: true,
        governed: Boolean(def.failSafe),
        policyBasis: decision.basis,
        reviewRequired: decision.reviewRequired,
      };
    } else {
      entries[key] = {
        key,
        value,
        source,
        sourceEnv: source === 'inherited' ? sourceEnv : null,
        defaulted: false,
        governed: Boolean(def.failSafe),
        policyBasis: null,
        reviewRequired: false,
      };
    }
  }

  // 环境里写了目录中不存在的键：不静默丢弃，作为问题上报给导出报告。
  const issues = [];
  for (const key of Object.keys(self.values).sort()) {
    if (!registry.has(key)) {
      issues.push({ envId, code: 'unknown_key', key });
    }
  }

  return { envId, extends: self.extends, entries, issues };
}

// 加载全部环境。环境按 id 排序、键按 registry 顺序（已排序）遍历，
// 输出带稳定摘要，供重放比对。
export function loadEffective({ envs, registry }) {
  const graph = createEnvironmentGraph(envs);
  const environments = graph.ids.map((id) => resolveEnvironment(id, graph, registry));
  const issues = environments.flatMap((env) => env.issues);
  const digest = stableStringify(
    environments.map((env) => ({
      envId: env.envId,
      extends: env.extends,
      entries: env.entries,
    })),
  );
  return { environments, issues, digest };
}

// 同一批配置重放 runs 次，摘要必须一致；不一致说明加载顺序存在不确定性。
export function replayEffective(input, runs = 2) {
  const digests = [];
  for (let i = 0; i < runs; i += 1) {
    digests.push(loadEffective(input).digest);
  }
  const stable = digests.every((digest) => digest === digests[0]);
  return { stable, runs, digest: digests[0], digests };
}

export function assertReplayStable(input, runs = 2) {
  const result = replayEffective(input, runs);
  if (!result.stable) {
    throw new Error('配置重放结果不一致：加载顺序存在问题，同一批配置两次生效值不同');
  }
  return result;
}

// 多来源合并：按显式 priority 从高到低、同优先级按来源名排序，先到者生效。
// 结果只取决于 priority 与名称，与传入数组的顺序、文件读取顺序无关。
export function mergeSources(layers) {
  const ordered = [...(layers ?? [])].sort((a, b) => {
    const pa = a.priority ?? 0;
    const pb = b.priority ?? 0;
    if (pa !== pb) return pb - pa;
    return String(a.name).localeCompare(String(b.name));
  });
  const values = {};
  const provenance = {};
  for (const layer of ordered) {
    for (const [key, value] of Object.entries(layer.values ?? {})) {
      if (!Object.prototype.hasOwnProperty.call(values, key)) {
        values[key] = value;
        provenance[key] = layer.name;
      }
    }
  }
  return { values, provenance, order: ordered.map((layer) => layer.name) };
}

// 继承传播分析：子环境从父环境继承来的每个键都列出来；
// 受治理的安全键若在子环境生效为宽松值，标记 risky（父环境误配会沿继承传播）。
// 入参 report 是 buildExportReport 的产出（每个环境的 entries 为数组）。
export function propagationReport({ envs, report, registry }) {
  const extendsOf = new Map((envs ?? []).map((env) => [env.id, env.extends ?? null]));
  const rows = [];
  for (const env of report.environments) {
    if (extendsOf.get(env.envId) == null) continue;
    for (const entry of env.entries) {
      if (entry.source !== 'inherited') continue;
      const def = registry.get(entry.key);
      const governed = Boolean(def.failSafe);
      const risky = governed && entry.value !== def.failSafe.strictValue;
      rows.push({
        envId: env.envId,
        key: entry.key,
        inheritedFrom: entry.sourceEnv,
        value: entry.value,
        governed,
        risky,
      });
    }
  }
  return { rows, risky: rows.filter((row) => row.risky), inheritedCount: rows.length };
}

// 把单个环境的解析结果摊平成 key -> value 的普通映射，供业务消费层使用。
export function toValueMap(environmentResult) {
  const map = {};
  for (const entry of Object.values(environmentResult.entries)) map[entry.key] = entry.value;
  return map;
}
