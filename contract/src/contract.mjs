
// 前后端共享契约：同一份 schema 既生成校验也生成类型描述
export function defineContract(name, fields) {
  return {
    name,
    fields,
    validate(input) {
      const errors = {};
      for (const [k, spec] of Object.entries(fields)) {
        const v = input?.[k];
        if (v == null) { if (spec.required) errors[k] = 'required'; continue; }
        if (spec.type === 'string' && typeof v !== 'string') errors[k] = 'not_string';
        if (spec.type === 'number' && typeof v !== 'number') errors[k] = 'not_number';
        if (spec.type === 'boolean' && typeof v !== 'boolean') errors[k] = 'not_boolean';
        if (spec.enum && !spec.enum.includes(v)) errors[k] = 'not_in_enum';
      }
      return { ok: Object.keys(errors).length === 0, errors };
    },
    toTypeScript() {
      const lines = Object.entries(fields).map(([k, s]) => {
        const t = s.enum ? s.enum.map((x) => JSON.stringify(x)).join(' | ') : s.type;
        return `  ${k}${s.required ? '' : '?'}: ${t};`;
      });
      return `export interface ${name} {\n${lines.join('\n')}\n}`;
    },
    // 契约变更时对比，用于发现破坏性改动
    diff(next) {
      const breaking = [];
      const added = [];
      for (const k of Object.keys(next.fields)) {
        if (!(k in fields)) added.push(k);
      }
      for (const [k, s] of Object.entries(fields)) {
        const n = next.fields[k];
        if (!n) { breaking.push({ field: k, why: 'removed' }); continue; }
        if (s.type !== n.type) breaking.push({ field: k, why: 'type_changed' });
        if (!s.required && n.required) breaking.push({ field: k, why: 'became_required' });
        if (s.enum && (!n.enum || s.enum.some((e) => !n.enum.includes(e)))) {
          breaking.push({ field: k, why: 'enum_narrowed' });
        }
      }
      return { breaking, added, safe: breaking.length === 0 };
    },
  };
}

// FNV-1a 哈希：采样判定要可复现，不能碰随机数
function hash32(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h >>> 0;
}

// 确定性采样：只看 requestId，同样的请求序列跑两次判定完全一致
export function shouldSample(requestId, rate, total = 10000) {
  if (rate <= 0) return false;
  if (rate >= 1) return true;
  return hash32(String(requestId)) % total < rate * total;
}

// 采样率 = 可承受开销预算 ÷ 单次校验开销；漏检率上界 = 1 - 采样率
export function pickRate({ overheadBudget, checkCost }) {
  if (checkCost <= 0) return 1;
  return Math.min(1, Math.max(0, overheadBudget / checkCost));
}

// 运行时校验：契约检查只能发现声明不一致，
// 实现与声明不一致（声明返回字符串、实际返回数字）编译期看不出来，要靠它抓
export function withRuntimeCheck(contract, { rate, onViolation } = {}) {
  let total = 0, sampled = 0, violations = 0;
  const check = (requestId, payload) => {
    total++;
    if (!shouldSample(requestId, rate)) return { checked: false };
    sampled++;
    const r = contract.validate(payload);
    if (!r.ok) { violations++; onViolation?.(requestId, r.errors); }
    return { checked: true, ok: r.ok, errors: r.errors };
  };
  // 实测值，用来对照声明的三个数：采样率、漏检率上界、开销上界
  check.stats = () => ({
    total,
    sampled,
    violations,
    sampleRate: total ? sampled / total : 0,
    missRateBound: 1 - rate,
    checksPerRequest: total ? sampled / total : 0,
  });
  return check;
}
