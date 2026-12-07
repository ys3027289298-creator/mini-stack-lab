// 配置项默认值的失败安全策略（配置规范 R1 的可执行版本）
//
// 规则：对任何一个控制开关，先问「把它关掉之后，事后能不能从数据里发现」。
//   - 不能发现（关掉后产出的数据与正常数据同形）：默认值必须取严格方向；
//   - 能发现（有关闭标记、调用日志、版本字段、对账差异等独立痕迹）：允许声明宽松默认；
//   - 可发现性未知，或影响面估不出来：默认取严格方向，同时进入人工复核队列。
// 判据由影响面决定：未走该控制的单据数 × 平均金额。

import { createHash } from 'node:crypto';

export const POLICY_RULE =
  '开关关闭后若无法事后发现，默认值必须取严格方向；可发现性或影响面无法判定时从严并转人工';

// 稳定序列化：对象键递归排序。同一份配置无论以什么插入顺序传入，字符串都相同，
// 指纹、重放比对、差异摘要都建立在这个性质上。
export function stableStringify(value) {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value !== null && typeof value === 'object') {
    return Object.keys(value)
      .sort()
      .reduce((acc, key) => {
        acc[key] = sortDeep(value[key]);
        return acc;
      }, {});
  }
  return value;
}

// 登记一个配置项。spec 字段：
//   key           配置项全限定名，全局唯一
//   defaultValue  代码里那一行默认值（评审与指纹保护的对象）
//   type          可选：boolean | number | string | json，登记时校验默认值类型
//   unit          可选：值的计量单位说明（cents / days / hours / count ...）
//   description   业务含义
//   failSafe      可选，控制开关的安全元数据：
//     strictValue        严格方向上的取值（审批开关为 true，直接付款通道为 false）
//     offDetectable      关闭后能否事后发现：true 能 / false 不能 / null 无法判定
//     impactEstimable    影响面能否量化，默认 true
//     impactFormula      影响面估算式的文字说明
export function defineKey(spec) {
  if (!spec || typeof spec.key !== 'string' || spec.key.trim() === '') {
    throw new Error('defineKey: 缺少有效的 key');
  }
  if (!Object.prototype.hasOwnProperty.call(spec, 'defaultValue')) {
    throw new Error(`defineKey: ${spec.key} 缺少 defaultValue`);
  }
  if (spec.type !== undefined && !matchesType(spec.defaultValue, spec.type)) {
    throw new Error(`defineKey: ${spec.key} 的默认值 ${JSON.stringify(spec.defaultValue)} 与类型 ${spec.type} 不符`);
  }
  if (spec.failSafe !== undefined && spec.failSafe !== null) {
    const fs = spec.failSafe;
    if (fs.offDetectable !== true && fs.offDetectable !== false && fs.offDetectable !== null) {
      throw new Error(`defineKey: ${spec.key} failSafe.offDetectable 只允许 true / false / null`);
    }
    if (!Object.prototype.hasOwnProperty.call(fs, 'strictValue')) {
      throw new Error(`defineKey: ${spec.key} failSafe 缺少 strictValue`);
    }
  }
  return { ...spec };
}

function matchesType(value, type) {
  switch (type) {
    case 'boolean':
      return typeof value === 'boolean';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'string':
      return typeof value === 'string';
    case 'json':
      return true;
    default:
      throw new Error(`defineKey: 未知类型 ${type}`);
  }
}

// 策略推导：返回该配置项在没有任何环境显式赋值时应当使用的兜底值与依据。
// 这是加载器的最后一层兜底；即使代码里的字面默认被写错，这里仍给出规范要求的严格值。
export function policyDefault(spec) {
  const fs = spec.failSafe;
  if (!fs) {
    return { value: spec.defaultValue, basis: 'declared', reviewRequired: false };
  }
  if (fs.offDetectable === false) {
    return {
      value: fs.strictValue,
      basis: 'undetectable-off-forces-strict',
      reviewRequired: false,
    };
  }
  if (fs.offDetectable === true && fs.impactEstimable !== false) {
    return {
      value: spec.defaultValue,
      basis: 'detectable-off-allows-declared',
      reviewRequired: false,
    };
  }
  // 可发现性未知，或影响面估不出来：默认从严，并且这个判断必须交给人工。
  return {
    value: fs.strictValue,
    basis: 'unassessable-forces-strict',
    reviewRequired: true,
    reason: fs.offDetectable === null ? 'off-detectability-unknown' : 'impact-not-estimable',
  };
}

// 配置项目录：登记、规范审计、默认值指纹与基线校验。
export function createRegistry(specs) {
  const map = new Map();
  for (const raw of specs) {
    const spec = defineKey(raw);
    if (map.has(spec.key)) throw new Error(`createRegistry: 重复配置项 ${spec.key}`);
    map.set(spec.key, spec);
  }

  return {
    size() {
      return map.size;
    },
    keys() {
      return [...map.keys()].sort();
    },
    has(key) {
      return map.has(key);
    },
    get(key) {
      const spec = map.get(key);
      if (!spec) throw new Error(`registry: 未知配置项 ${key}`);
      return spec;
    },
    policyFor(key) {
      return policyDefault(this.get(key));
    },
    // 加载器兜底使用的生效默认值（策略推导结果）。
    defaultFor(key) {
      return policyDefault(this.get(key)).value;
    },
    // 规范审计：代码里的字面默认值必须与策略推导一致；
    // 无法判定的键进入人工复核队列。
    auditDefaults() {
      const violations = [];
      const reviewQueue = [];
      for (const key of this.keys()) {
        const spec = map.get(key);
        const decision = policyDefault(spec);
        if (spec.failSafe && spec.defaultValue !== decision.value) {
          violations.push({
            key,
            declared: spec.defaultValue,
            required: decision.value,
            basis: decision.basis,
          });
        }
        if (decision.reviewRequired) {
          reviewQueue.push({ key, reason: decision.reason, forcedDefault: decision.value });
        }
      }
      return { compliant: violations.length === 0, violations, reviewQueue };
    },
    // 启动或 CI 调用：存在违反规范的字面默认时就地失败。
    assertCompliant() {
      const audit = this.auditDefaults();
      if (!audit.compliant) {
        const detail = audit.violations
          .map(
            (v) =>
              `${v.key}: 字面默认 ${JSON.stringify(v.declared)} 违反 ${v.basis}，应为 ${JSON.stringify(v.required)}`,
          )
          .join('；');
        throw new Error(`配置默认值不符合失败安全规范：${detail}`);
      }
      return audit;
    },
    // 默认值指纹：把每个键的字面默认与安全元数据纳入哈希。
    // 默认值被误改、安全分类被弱化，都会得到不同指纹。
    fingerprint() {
      const material = {};
      for (const key of this.keys()) {
        const spec = map.get(key);
        material[key] = {
          defaultValue: spec.defaultValue,
          strictValue: spec.failSafe ? spec.failSafe.strictValue : null,
          offDetectable: spec.failSafe ? spec.failSafe.offDetectable : null,
        };
      }
      return createHash('sha256').update(stableStringify(material)).digest('hex');
    },
    pins() {
      const pins = {};
      for (const key of this.keys()) pins[key] = map.get(key).defaultValue;
      return pins;
    },
    // 与提交的基线 { fingerprint, pins } 比对，返回逐项变更。
    verifyPinRecord(pin) {
      if (!pin || typeof pin !== 'object' || typeof pin.pins !== 'object') {
        throw new Error('verifyPinRecord: 基线文件形状应为 { fingerprint, pins }');
      }
      const changed = [];
      const expectedKeys = new Set([...Object.keys(pin.pins), ...this.keys()]);
      for (const key of [...expectedKeys].sort()) {
        if (!map.has(key)) {
          changed.push({ key, kind: 'removed', pinned: pin.pins[key] });
        } else if (!Object.prototype.hasOwnProperty.call(pin.pins, key)) {
          changed.push({ key, kind: 'added', current: map.get(key).defaultValue });
        } else if (pin.pins[key] !== map.get(key).defaultValue) {
          changed.push({
            key,
            kind: 'value-changed',
            pinned: pin.pins[key],
            current: map.get(key).defaultValue,
          });
        }
      }
      const fingerprint = this.fingerprint();
      const fingerprintOk = pin.fingerprint === fingerprint;
      return {
        ok: changed.length === 0 && fingerprintOk,
        changed,
        fingerprintOk,
        fingerprint,
        pinnedFingerprint: pin.fingerprint ?? null,
      };
    },
  };
}
