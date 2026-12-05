// 功能开关注册：组内逻辑与、组间依赖、共享底层引用计数、安全默认、确定性重放。
// 三个线上失效场景在这里各对应一条可判定规则：
// 1) 同一功能的三个开关只开了两个 → 整组 AND 为关（入口不该可见），并报 PARTIAL_GROUP；
// 2) 两个功能共用底层开关，一方关闭把底层也关掉 → 共享开关按引用计数回收，只有归零才关；
// 3) 回滚代码后旧代码不认识新开关 → 未知开关一律取安全默认（默认关）。

export const SAFE_DEFAULT_MAX_IMPACT = 0.01; // 影响面 >= 1% 的开关默认关
export const MAX_SHARED_FAN_IN = 2;          // 共享开关使用方数上限，超过则拆分

const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

// 默认值由影响面定：影响面未知（含旧代码不认得的新开关）按最大影响处理。
// 低影响开关也只有显式声明 defaultOn 才允许默认开，不会自己变开。
export function safeDefault(impact, { declaredDefaultOn = false, maxImpact = SAFE_DEFAULT_MAX_IMPACT } = {}) {
  if (!Number.isFinite(impact)) return false;
  if (impact >= maxImpact) return false;
  return declaredDefaultOn === true;
}

function normalizeFlag(f) {
  if (typeof f === 'string') return { id: f, impact: 1, declaredDefaultOn: false };
  if (!f || typeof f.id !== 'string' || !f.id) throw new TypeError('flag 需要非空 id');
  return { id: f.id, impact: f.impact ?? 1, declaredDefaultOn: f.declaredDefaultOn === true };
}

// groups: [{ id, flags: [id | {id, impact, declaredDefaultOn}], requires?: sharedId }]
// shared: [{ id, impact, declaredDefaultOn? }]
// 组内开关不允许跨组复用；共享底层开关单独注册，由依赖它的组按引用计数持有。
export function createRegistry({ groups = [], shared = [] } = {}) {
  const groupIds = new Set();
  const flagMeta = new Map();
  const normalizedGroups = [];

  for (const g of groups) {
    if (!g || typeof g.id !== 'string' || !g.id) throw new TypeError('group 需要非空 id');
    if (groupIds.has(g.id)) throw new TypeError(`group 重复: ${g.id}`);
    if (!Array.isArray(g.flags) || g.flags.length === 0) throw new TypeError(`group ${g.id} 没有开关`);
    groupIds.add(g.id);
    const flags = g.flags.map(normalizeFlag);
    for (const f of flags) {
      if (flagMeta.has(f.id)) throw new TypeError(`开关跨组共用: ${f.id}`);
      flagMeta.set(f.id, f);
    }
    normalizedGroups.push(Object.freeze({ id: g.id, flags: Object.freeze(flags), requires: g.requires ?? null }));
  }

  const normalizedShared = shared.map((s) => {
    if (!s || typeof s.id !== 'string' || !s.id) throw new TypeError('shared 需要非空 id');
    if (flagMeta.has(s.id)) throw new TypeError(`共享开关与组内开关重名: ${s.id}`);
    const meta = { id: s.id, impact: s.impact ?? 1, declaredDefaultOn: s.declaredDefaultOn === true };
    flagMeta.set(s.id, meta);
    return meta;
  });

  const dependents = new Map(normalizedShared.map((s) => [s.id, []]));
  for (const g of normalizedGroups) {
    if (!g.requires) continue;
    if (!dependents.has(g.requires)) throw new TypeError(`group ${g.id} 依赖未注册的共享开关 ${g.requires}`);
    dependents.get(g.requires).push(g.id);
  }

  const sharedInfo = Object.freeze(normalizedShared.map((s) => Object.freeze({
    id: s.id,
    impact: s.impact,
    dependents: Object.freeze([...dependents.get(s.id)]),
    fanIn: dependents.get(s.id).length,
  })));

  const defaults = {};
  for (const [id, m] of flagMeta) defaults[id] = safeDefault(m.impact, { declaredDefaultOn: m.declaredDefaultOn });

  return Object.freeze({
    groups: Object.freeze(normalizedGroups),
    shared: sharedInfo,
    flagIds: Object.freeze([...flagMeta.keys()]),
    defaults: Object.freeze(defaults),
    hasFlag: (id) => flagMeta.has(id),
  });
}

function readValue(registry, config, id) {
  if (!registry.hasFlag(id)) return { id, value: false, source: 'unknown' };
  if (hasOwn(config, id) && typeof config[id] === 'boolean') return { id, value: config[id], source: 'config' };
  return { id, value: registry.defaults[id] === true, source: 'default' };
}

// 纯函数：同一 registry + 同一 config 永远得到逐字段相同的判定。
// 不读时间、不读随机数、不依赖外部可变状态。
export function audit(registry, config = {}) {
  const cfg = config ?? {};
  const violations = [];
  const unknown = [];

  for (const k of Object.keys(cfg)) {
    if (!registry.hasFlag(k)) {
      unknown.push(k);
      violations.push({
        code: 'UNKNOWN_FLAG', severity: 'error', id: k,
        detail: '未注册开关（旧代码回滚后常见）：按安全默认关处理，不读配置值；配置与代码版本不匹配需人工核对',
      });
    }
  }

  // 组内逻辑与：任一项为假则整组为假。缺项走默认值，不会出现“一半有”。
  const groups = {};
  for (const g of registry.groups) {
    const members = g.flags.map((f) => readValue(registry, cfg, f.id));
    const on = members.every((m) => m.value === true);
    const partial = !on && members.some((m) => m.value === true);
    groups[g.id] = { on, partial, requires: g.requires, members };
    if (partial) {
      violations.push({
        code: 'PARTIAL_GROUP', severity: 'error', id: g.id,
        detail: '组内开关没有一起开或一起关，整组按逻辑与保持关闭',
      });
    }
  }

  // 共享底层开关的引用计数 = 仍在使用它的功能组数量。回收条件是归零。
  const shared = {};
  for (const s of registry.shared) {
    const refs = s.dependents.filter((id) => groups[id]?.on === true).length;
    let on = refs > 0;
    if (hasOwn(cfg, s.id) && typeof cfg[s.id] === 'boolean') {
      if (cfg[s.id] === false && refs > 0) {
        violations.push({
          code: 'SHARED_STOLEN', severity: 'error', id: s.id,
          detail: `${refs} 个功能仍在使用，共享开关不能被单方直接关闭；引用计数优先`,
        });
        on = true;
      } else if (cfg[s.id] === true && refs === 0) {
        violations.push({
          code: 'SHARED_UNUSED_ON', severity: 'warning', id: s.id,
          detail: '引用计数为 0，共享开关按回收规则关闭',
        });
        on = false;
      }
    }
    shared[s.id] = { on, refs, dependents: [...s.dependents], fanIn: s.fanIn };
  }

  const flags = {};
  for (const g of registry.groups) for (const f of g.flags) flags[f.id] = groups[g.id].on;
  for (const s of registry.shared) flags[s.id] = shared[s.id].on;

  const defaulted = registry.flagIds.filter((id) => !(hasOwn(cfg, id) && typeof cfg[id] === 'boolean'));

  violations.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)
    || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));

  const errors = violations.filter((v) => v.severity === 'error').length;
  return {
    verdict: errors === 0 ? 'pass' : 'fail',
    errors,
    groups,
    shared,
    flags,
    unknown,
    defaulted,
    violations,
  };
}

// 重放：同一份配置跑两次必须给同样判定（由调用方或测试比对 JSON）。
export function replay(registry, config) {
  return audit(registry, config);
}

// 共享底层开关的处置：0 个使用方直接回收，1 个单方持有，2 个用引用计数，
// 超过上限则拆分，避免多个功能的生命周期被一个开关绑死。
export function sharedPlan(fanIn, { maxFanIn = MAX_SHARED_FAN_IN } = {}) {
  if (!Number.isInteger(fanIn) || fanIn < 0) throw new TypeError('fanIn 必须是非负整数');
  if (fanIn === 0) return { action: 'unused', fanIn, refs: 0, recycleAt: 0 };
  if (fanIn === 1) return { action: 'single-owner', fanIn, refs: 1, recycleAt: 0 };
  if (fanIn <= maxFanIn) return { action: 'refcount', fanIn, refs: fanIn, recycleAt: 0 };
  return { action: 'split', fanIn, copies: fanIn };
}

// 组织方式对比：binding 为 'and' 时每个功能组收敛成 1 个决策位；
// 按发布批次分组只是给开关打批次标签，不做功能绑定（binding 'none'），组合数不下降。
export function organizationProfile({ name, groups, binding = 'and' }) {
  if (!Array.isArray(groups) || groups.length === 0) throw new TypeError('groups 不能为空');
  if (binding !== 'and' && binding !== 'none') throw new TypeError(`未知 binding: ${binding}`);
  const sizes = groups.map((g) => {
    if (!Array.isArray(g) || g.length === 0) throw new TypeError('每个组至少一个开关');
    return g.length;
  });
  const flags = sizes.reduce((n, x) => n + x, 0);
  const maxScope = sizes.reduce((n, x) => Math.max(n, x), 0);
  const combos = binding === 'and' ? 2 ** groups.length : 2 ** flags;
  return { name, binding, groupCount: groups.length, flags, maxScope, combos };
}

// 排序按两项：组合数（越少越好），再看单组审查面（越窄越好）。
export function rankOrganizations(profiles) {
  return [...profiles].sort((a, b) => a.combos - b.combos
    || a.maxScope - b.maxScope
    || a.name.localeCompare(b.name));
}
