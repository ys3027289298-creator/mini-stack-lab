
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
