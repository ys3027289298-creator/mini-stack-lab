// 事故场景的固定数据：配置目录、四个环境、单据生成器、事故前的朴素解析。
// 测试与导出演示脚本共用这一份数据，保证复现数字可核对。

import { defineKey } from './default-policy.mjs';

// 符合配置规范的目录（修复后）。共 13 个配置项，月度风险面算式用这个总数。
export const CATALOG_SPECS = [
  defineKey({
    key: 'reimburse.approvalRequired',
    type: 'boolean',
    defaultValue: true,
    unit: 'boolean',
    description: '报销单是否必须经过审批流。关闭后报销直接通过，事后无法从单据数据区分是否走过审批。',
    failSafe: {
      strictValue: true,
      offDetectable: false,
      impactEstimable: true,
      impactFormula: '未走审批单据数 × 平均金额',
    },
  }),
  defineKey({
    key: 'reimburse.approvalThresholdCents',
    type: 'number',
    defaultValue: 50000,
    unit: 'cents',
    description: '超过该金额（分）的报销必须进入审批。',
  }),
  defineKey({
    key: 'reimburse.receiptRequired',
    type: 'boolean',
    defaultValue: true,
    description: '报销必须上传票据，缺少票据不能提交。',
  }),
  defineKey({
    key: 'reimburse.autoApproveBelowCents',
    type: 'number',
    defaultValue: 0,
    unit: 'cents',
    description: '低于该金额（分）可自动通过；0 表示不允许自动通过。',
  }),
  defineKey({
    key: 'reimburse.legacyDirectPay',
    type: 'boolean',
    defaultValue: false,
    description: '旧版无审批直接付款通道。严格方向是关闭该通道；数据血缘没人说得清，可发现性无法判定。',
    failSafe: { strictValue: false, offDetectable: null, impactEstimable: false },
  }),
  defineKey({
    key: 'finance.syncEnabled',
    type: 'boolean',
    defaultValue: true,
    description: '报销结果是否同步财务系统。',
  }),
  defineKey({
    key: 'finance.syncBatchSize',
    type: 'number',
    defaultValue: 500,
    unit: 'count',
    description: '同步财务系统的每批单据数。',
  }),
  defineKey({
    key: 'audit.retentionDays',
    type: 'number',
    defaultValue: 180,
    unit: 'days',
    description: '审计日志保留天数。',
  }),
  defineKey({
    key: 'audit.chainVerificationEnabled',
    type: 'boolean',
    defaultValue: true,
    description: '审计哈希链定时校验开关。',
  }),
  defineKey({
    key: 'notify.approvalChannel',
    type: 'string',
    defaultValue: 'feishu',
    description: '审批通知渠道。',
  }),
  defineKey({
    key: 'notify.timeoutEscalationHours',
    type: 'number',
    defaultValue: 24,
    unit: 'hours',
    description: '审批节点停留超时后的升级时限。',
  }),
  defineKey({
    key: 'feature.newExpenseForm',
    type: 'boolean',
    defaultValue: false,
    description: '新版报销表单灰度开关。关闭状态可由单据上的表单版本标记和埋点事后核对。',
    failSafe: { strictValue: true, offDetectable: true, impactEstimable: true },
  }),
  defineKey({
    key: 'experimental.aiReceiptOcr',
    type: 'boolean',
    defaultValue: false,
    description: 'AI 票据识别实验开关。关闭可由 OCR 调用日志事后发现。',
    failSafe: { strictValue: true, offDetectable: true, impactEstimable: true },
  }),
];

// 事故时的目录：审批开关那一行字面默认是 false（关闭审批），安全元数据不变。
// 规范审计会把它判为违规；这个目录只用于复现事故，不允许在生产代码里使用。
export function createLegacyCatalogSpecs() {
  return CATALOG_SPECS.map((spec) =>
    spec.key === 'reimburse.approvalRequired' ? { ...spec, defaultValue: false } : spec,
  );
}

// 四个环境：生产、测试都显式配过审批；两个新环境只配了基础设施两项，
// 没有声明任何继承关系，审批键落到代码默认值。
export function createIncidentEnvironments() {
  return [
    {
      id: 'production',
      extends: null,
      values: {
        'reimburse.approvalRequired': true,
        'reimburse.approvalThresholdCents': 50000,
        'reimburse.receiptRequired': true,
        'reimburse.autoApproveBelowCents': 0,
        'reimburse.legacyDirectPay': false,
        'finance.syncEnabled': true,
        'finance.syncBatchSize': 500,
        'audit.retentionDays': 365,
        'audit.chainVerificationEnabled': true,
        'notify.approvalChannel': 'feishu',
        'notify.timeoutEscalationHours': 24,
        'feature.newExpenseForm': true,
        'experimental.aiReceiptOcr': false,
      },
    },
    {
      id: 'test',
      extends: null,
      values: {
        'reimburse.approvalRequired': true,
        'reimburse.approvalThresholdCents': 50000,
        'reimburse.receiptRequired': true,
        'finance.syncEnabled': false,
        'finance.syncBatchSize': 100,
        'audit.retentionDays': 30,
        'notify.approvalChannel': 'feishu',
        'notify.timeoutEscalationHours': 8,
        'feature.newExpenseForm': true,
      },
    },
    {
      id: 'new_east',
      extends: null,
      values: {
        'finance.syncBatchSize': 200,
        'notify.approvalChannel': 'dingtalk',
      },
    },
    {
      id: 'new_west',
      extends: null,
      values: {
        'finance.syncBatchSize': 200,
        'notify.approvalChannel': 'wecom',
      },
    },
  ];
}

// 两个新环境上线三个月（92 天窗口）的单据量，按场景设定。
export const INCIDENT_WINDOW_DAYS = 92;
export const NEW_ENV_DOC_COUNTS = { new_east: 5200, new_west: 4180 };

// 确定性单据生成器（固定种子的 LCG）：同样的种子永远生成同样的单据，
// 测试和演示的金额合计可以精确复算，不依赖 Math.random。
export function createDocGenerator(seed = 20260801) {
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  const categories = ['travel', 'meal', 'office', 'transport'];
  return (envId, count, { minCents = 8000, maxCents = 600000 } = {}) => {
    const docs = [];
    for (let i = 0; i < count; i += 1) {
      const amountCents = minCents + Math.floor(next() * (maxCents - minCents));
      docs.push({
        docId: `${envId}-D${String(i + 1).padStart(5, '0')}`,
        envId,
        amountCents,
        category: categories[i % categories.length],
        dayOffset: i % INCIDENT_WINDOW_DAYS,
      });
    }
    return docs;
  };
}

// 事故前的朴素解析，复现当时那一行代码的语义：
// 环境显式配了用环境值，没配就用目录里的字面默认；没有策略、没有继承、没有审计。
export function naiveEffectiveValues(envs, specs) {
  const literalDefault = new Map(specs.map((s) => [s.key, s.defaultValue]));
  const result = {};
  for (const env of envs) {
    const values = {};
    for (const key of literalDefault.keys()) {
      values[key] = Object.prototype.hasOwnProperty.call(env.values ?? {}, key)
        ? env.values[key]
        : literalDefault.get(key);
    }
    result[env.id] = values;
  }
  return result;
}
