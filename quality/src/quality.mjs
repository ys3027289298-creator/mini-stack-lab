
// 质检：连续抽检曲线、批量×AQL 二维判定表、量具校准有效期、录入量程校验、
// 复检重新抽样与种子、判定结果落库与报告引用、按表判定 vs SPC 的成本/漏检对比。
// 全部为无外部依赖的纯 ESM，时间一律用毫秒时间戳。

export const DAY_MS = 24 * 60 * 60 * 1000;

// 旧分档规则的锚点：一千件以下抽二十件，即 N=1000 时比例 2%。
export const CURVE_ANCHOR_N = 1000;
export const CURVE_ANCHOR_RATIO = 0.02;
export const DEFAULT_AQL_PCT = 1.0; // 合同常见 AQL 1.0（百分数，即 1.0%）

// ---------------------------------------------------------------------------
// 1. 连续抽检曲线：抽检数 = 批量 × 比例 再取整；比例随批量单调下降，
//    比例下限由合同 AQL 定出。取代“≤1000 抽 20、越过边界掉进更低比例档”的分档表。
// ---------------------------------------------------------------------------

// AQL 按百分数传入（1.0 表示 1.0%），它定下连续比例的下限。
export function aqlFloorRatio(aqlPct = DEFAULT_AQL_PCT) {
  const a = Number(aqlPct);
  if (!Number.isFinite(a) || a < 0) throw new Error('aqlPct 必须是非负的百分数');
  return a / 100;
}

// 连续比例 r(N)：在锚点 N0 处守住旧档的 2%，之后平滑衰减，大批量端趋近 AQL 下限。
// r(N) = floor + (start - floor) * N0 / N，对 N 单调不增，且处处连续、没有边界跳变。
export function sampleRatio(batchSize, {
  aqlPct = DEFAULT_AQL_PCT,
  anchorN = CURVE_ANCHOR_N,
  anchorRatio = CURVE_ANCHOR_RATIO,
} = {}) {
  const N = Number(batchSize);
  if (!Number.isInteger(N) || N <= 0) throw new Error('batchSize 必须是正整数');
  const floor = aqlFloorRatio(aqlPct);
  const start = Math.max(anchorRatio, floor); // 小批量端比例不低于旧档 2%，也不低于下限
  return floor + (start - floor) * (anchorN / N);
}

// 抽检数：批量乘比例后取整（四舍五入）；极小批量比例公式可能超过 1，此时全检。
export function sampleSize(batchSize, opts = {}) {
  const N = Number(batchSize);
  return Math.min(N, Math.max(1, Math.round(N * sampleRatio(N, opts))));
}

// 一次抽样计划的完整快照，落库和报告都引用它，避免各处各算一遍。
export function samplePlan(batchSize, opts = {}) {
  const N = Number(batchSize);
  const aqlPct = opts.aqlPct ?? DEFAULT_AQL_PCT;
  const ratio = sampleRatio(N, opts);
  const raw = N * ratio;
  return {
    batchSize: N,
    aqlPct: Number(aqlPct),
    floorRatio: aqlFloorRatio(aqlPct),
    ratio,
    raw,
    sampleSize: Math.min(N, Math.max(1, Math.round(raw))),
    rounding: 'round',
    curve: 'continuous-monotone',
  };
}

// ---------------------------------------------------------------------------
// 2. 判定表：按“批量档 × AQL”两个维度查不合格数的接收数 Ac / 拒收数 Re。
//    两个维度都齐且可解析才允许判定；判定只数不合格样本数，不看单个样本是否“都超限”。
//    表中 sampleN 是该批量档对应的表定样本量，Ac/Re 按 AQL 质量批的接收概率标定
//    （泊松近似下，Ac 取使 P(X<=Ac)>=0.90 的最小接收数，Re=Ac+1）。
// ---------------------------------------------------------------------------

export const ACCEPTANCE_AQLS = [0.65, 1.0, 1.5, 2.5, 4.0];

export const ACCEPTANCE_TABLE = [
  { min: 1, max: 50, n: 8, cells: { '0.65': [0, 1], '1': [0, 1], '1.5': [1, 2], '2.5': [1, 2], '4': [1, 2] } },
  { min: 51, max: 150, n: 20, cells: { '0.65': [1, 2], '1': [1, 2], '1.5': [1, 2], '2.5': [1, 2], '4': [2, 3] } },
  { min: 151, max: 280, n: 32, cells: { '0.65': [1, 2], '1': [1, 2], '1.5': [1, 2], '2.5': [2, 3], '4': [3, 4] } },
  { min: 281, max: 500, n: 50, cells: { '0.65': [1, 2], '1': [1, 2], '1.5': [2, 3], '2.5': [3, 4], '4': [4, 5] } },
  // 事故批 1050 落在这一档；合同 AQL 1.0 对应 Ac=2 / Re=3，三个不合格正好拒收。
  { min: 501, max: 1200, n: 80, cells: { '0.65': [1, 2], '1': [2, 3], '1.5': [3, 4], '2.5': [4, 5], '4': [6, 7] } },
  { min: 1201, max: 3200, n: 125, cells: { '0.65': [2, 3], '1': [3, 4], '1.5': [4, 5], '2.5': [5, 6], '4': [8, 9] } },
  { min: 3201, max: 10000, n: 200, cells: { '0.65': [3, 4], '1': [4, 5], '1.5': [5, 6], '2.5': [8, 9], '4': [12, 13] } },
  { min: 10001, max: 35000, n: 315, cells: { '0.65': [4, 5], '1': [5, 6], '1.5': [8, 9], '2.5': [12, 13], '4': [17, 18] } },
  { min: 35001, max: Number.POSITIVE_INFINITY, n: 500, cells: { '0.65': [6, 7], '1': [8, 9], '1.5': [11, 12], '2.5': [17, 18], '4': [26, 27] } },
];

// 二维查表：返回该批量档、该 AQL 列的接收/拒收数。维度缺失或 AQL 不在合同列里都不猜。
export function lookupAcceptance(batchSize, aqlPct) {
  const N = Number(batchSize);
  const a = Number(aqlPct);
  if (!Number.isInteger(N) || N <= 0) return { ok: false, reason: 'batchSize_required' };
  if (!Number.isFinite(a) || a < 0) return { ok: false, reason: 'aql_required' };
  const row = ACCEPTANCE_TABLE.find((b) => N >= b.min && N <= b.max);
  if (!row) return { ok: false, reason: 'batch_band_not_found', batchSize: N };
  const key = String(a);
  const cell = row.cells[key];
  if (!cell) return { ok: false, reason: 'aql_not_in_table', aqlPct: a, supportedAqls: ACCEPTANCE_AQLS };
  const [ac, re] = cell;
  return {
    ok: true,
    batchSize: N,
    aqlPct: a,
    batchBand: { min: row.min, max: row.max === Number.POSITIVE_INFINITY ? null : row.max },
    tableSampleN: row.n,
    ac,
    re,
  };
}

// 按产品规格限数不合格样本：读数落在 [spec.min, spec.max] 之外即不合格（边界算合格）。
export function countDefectives(readings, spec) {
  const min = spec?.min;
  const max = spec?.max;
  const defectiveIds = [];
  for (const r of readings ?? []) {
    const v = r?.value;
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    if ((Number.isFinite(min) && v < min) || (Number.isFinite(max) && v > max)) {
      defectiveIds.push(r.sampleId ?? null);
    }
  }
  return { defects: defectiveIds.length, defectiveIds };
}

// 判定：不合格数 >= Re 整批拒收，<= Ac 接收。纯函数，同输入永远同结论。
export function judgeBatch({ batchSize, aqlPct = DEFAULT_AQL_PCT, defects } = {}) {
  const d = Number(defects);
  if (!Number.isInteger(d) || d < 0) return { ok: false, reason: 'defects_required' };
  const table = lookupAcceptance(batchSize, aqlPct);
  if (!table.ok) return table;
  const decision = d >= table.re ? 'reject' : 'accept';
  return {
    ok: true,
    decision,
    rule: 'defect_count_2d_table',
    batchSize: table.batchSize,
    aqlPct: table.aqlPct,
    ac: table.ac,
    re: table.re,
    defects: d,
  };
}

// ---------------------------------------------------------------------------
// 3. 量具校准：测量时记录量具编号；判定时校验该编号在测量时点处于校准有效期内。
//    有效期终点由“校准日期 + 校准周期（天）”定出。过期量具的数据不能用于放行判定。
// ---------------------------------------------------------------------------

export function createGauge({ id, calibratedAt, cycleDays, rangeMin, rangeMax, name } = {}) {
  if (!id) throw new Error('量具必须记录编号 id');
  if (!Number.isFinite(Number(calibratedAt))) throw new Error('calibratedAt 必须是毫秒时间戳');
  const cycle = Number(cycleDays);
  if (!Number.isFinite(cycle) || cycle <= 0) throw new Error('cycleDays 必须是正的校准周期天数');
  return {
    id,
    name: name ?? String(id),
    calibratedAt: Number(calibratedAt),
    cycleDays: cycle,
    validUntil: Number(calibratedAt) + cycle * DAY_MS,
    rangeMin: rangeMin ?? null,
    rangeMax: rangeMax ?? null,
  };
}

// 某时点量具是否有效。有效期右端点闭区间：恰好到期那一刻仍有效，过 1ms 即过期。
export function gaugeStatus(gauge, at) {
  if (!gauge || !gauge.id) return { valid: false, reason: 'gauge_not_registered' };
  const t = at === undefined ? Date.now() : Number(at);
  if (!Number.isFinite(t)) return { valid: false, reason: 'bad_time' };
  if (t <= gauge.validUntil) return { valid: true, reason: 'valid', validUntil: gauge.validUntil };
  return {
    valid: false,
    reason: 'calibration_expired',
    validUntil: gauge.validUntil,
    expiredByMs: t - gauge.validUntil,
  };
}

// 逐条读数校验量具：用的是测量时点 measuredAt，因为过期之后测出来的数才是问题数据。
export function validateGauges(readings, gauges) {
  const registry = new Map((gauges ?? []).map((g) => [g.id, g]));
  const violations = [];
  for (const r of readings ?? []) {
    const status = gaugeStatus(registry.get(r?.gaugeId), r?.measuredAt);
    if (!status.valid) {
      violations.push({
        sampleId: r?.sampleId ?? null,
        gaugeId: r?.gaugeId ?? null,
        reason: status.reason,
        measuredAt: r?.measuredAt ?? null,
        validUntil: status.validUntil ?? null,
      });
    }
  }
  return { ok: violations.length === 0, violations };
}

// ---------------------------------------------------------------------------
// 4. 手工录入量程校验：读数超出量具量程当场拒绝，小数点错位（如 12.34 录成 1234）
//    会被量程挡住，不会进入判定。
// ---------------------------------------------------------------------------

export function enterReading(entry, { gauge } = {}) {
  if (!entry || typeof entry !== 'object') return { ok: false, reason: 'invalid_entry' };
  const { sampleId, value } = entry;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { ok: false, reason: 'value_not_number', sampleId };
  }
  const lo = gauge?.rangeMin ?? entry.rangeMin;
  const hi = gauge?.rangeMax ?? entry.rangeMax;
  if (Number.isFinite(lo) && value < lo) {
    return { ok: false, reason: 'out_of_range', sampleId, value, range: [lo, hi] };
  }
  if (Number.isFinite(hi) && value > hi) {
    return { ok: false, reason: 'out_of_range', sampleId, value, range: [lo, hi] };
  }
  return {
    ok: true,
    reading: {
      sampleId: sampleId ?? null,
      value,
      gaugeId: entry.gaugeId ?? gauge?.id ?? null,
      measuredAt: entry.measuredAt ?? null,
    },
  };
}

// 批量录入：按量具登记的量程逐条校验，分成接受与当场拒绝两堆。
export function ingestReadings(entries, gauges) {
  const registry = new Map((gauges ?? []).map((g) => [g.id, g]));
  const accepted = [];
  const rejected = [];
  for (const entry of entries ?? []) {
    const gauge = entry?.gaugeId ? registry.get(entry.gaugeId) : undefined;
    const result = enterReading(entry, { gauge });
    if (result.ok) accepted.push(result.reading);
    else rejected.push(result);
  }
  return { ok: rejected.length === 0, accepted, rejected };
}

// ---------------------------------------------------------------------------
// 5. 确定性抽样与复检：同种子必出同样的样本索引，种子落库以便复现；
//    复检必须重新抽样，不能拿同一样本重复测（重复测量会趋同，复检失去意义）。
// ---------------------------------------------------------------------------

// 字符串种子先 FNV-1a 散列成 uint32，数字种子直接取 uint32。
export function hashSeed(seed) {
  if (typeof seed === 'number' && Number.isFinite(seed)) return seed >>> 0;
  const s = String(seed ?? '');
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// mulberry32 确定性伪随机数生成器：无外部依赖，同序列可复现。
export function mulberry32(seed) {
  let a = hashSeed(seed);
  return function next() {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 无放回抽样：从 0..batchSize-1 中按种子抽 sampleSize 个索引，返回排序后的索引。
// exclude 里的索引不进样本池（可选，用于刻意避开已测单元）。
export function drawSample({ batchSize, sampleSize: n, seed = 0, exclude = [] } = {}) {
  const N = Number(batchSize);
  const want0 = Number(n);
  if (!Number.isInteger(N) || N <= 0) throw new Error('batchSize 必须是正整数');
  if (!Number.isInteger(want0) || want0 <= 0) throw new Error('sampleSize 必须是正整数');
  const blocked = new Set(exclude);
  const pool = [];
  for (let i = 0; i < N; i += 1) if (!blocked.has(i)) pool.push(i);
  const want = Math.min(want0, pool.length);
  const rand = mulberry32(seed);
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const indices = pool.slice(0, want).sort((a, b) => a - b);
  return { indices, seed: hashSeed(seed), sampleSize: indices.length };
}

// 复检抽样方案：样本量仍走连续曲线，但用新种子重新抽一批，种子随方案记录。
export function planReinspection({ batchSize, aqlPct = DEFAULT_AQL_PCT, seed, exclude = [] } = {}) {
  const sampleSizeN = sampleSize(batchSize, { aqlPct });
  const drawn = drawSample({ batchSize, sampleSize: sampleSizeN, seed: seed ?? 0, exclude });
  return {
    kind: 'reinspection',
    resampled: true,
    batchSize: Number(batchSize),
    aqlPct: Number(aqlPct),
    seed: drawn.seed,
    sampleSize: drawn.sampleSize,
    sampleIndices: drawn.indices,
  };
}

// 二项分布抽样（蒙特卡洛用）：n 次独立伯努利。
export function binomialDraw(rand, n, p) {
  let k = 0;
  for (let i = 0; i < n; i += 1) if (rand() < p) k += 1;
  return k;
}

// ---------------------------------------------------------------------------
// 6. 一次检验的纯编排：维度 -> 量具闸门 -> 数不合格 -> 二维表判定。
//    结构非法返回 { ok:false }；数据有效但量具失效返回 blocked 裁决（绝不放行）。
// ---------------------------------------------------------------------------

export function evaluateInspection(input = {}) {
  const {
    batchSize,
    aqlPct = DEFAULT_AQL_PCT,
    spec,
    readings = [],
    gauges = [],
  } = input;

  const table = lookupAcceptance(batchSize, aqlPct);
  if (!table.ok) return { ok: false, stage: 'dimensions', ...table };
  if (!spec || !Number.isFinite(Number(spec.min)) || !Number.isFinite(Number(spec.max)) || Number(spec.min) > Number(spec.max)) {
    return { ok: false, stage: 'spec', reason: 'spec_required' };
  }

  // 校准过期/未登记是放行硬闸门：这批数据只能判“无效，需换有效量具重测并重抽样”。
  const calibration = validateGauges(readings, gauges);
  if (!calibration.ok) {
    return {
      ok: true,
      verdict: { decision: 'blocked', reason: 'calibration_invalid', violations: calibration.violations },
    };
  }

  const { defects, defectiveIds } = countDefectives(readings, spec);
  const judged = judgeBatch({ batchSize: table.batchSize, aqlPct: table.aqlPct, defects });
  return {
    ok: true,
    verdict: {
      ...judged,
      defectiveIds,
      sampleCount: readings.length,
    },
  };
}

// ---------------------------------------------------------------------------
// 7. 检测库：检测数据入库时一并算好并冻结判定结果；导出报告只引用库里这份结果，
//    不重新判定。报告模板按首检/复检分开，字段与各自数据对齐，复用错模板会被拒。
// ---------------------------------------------------------------------------

export const REPORT_TEMPLATES = {
  first: {
    key: 'first',
    title: '首批检验报告',
    fields: [
      'reportNo', 'batchId', 'kind', 'batchSize', 'aqlPct', 'curveSampleSize', 'sampleSize',
      'defects', 'ac', 're', 'decision', 'gaugeIds', 'calibrationOk', 'verdictSource', 'issuedAt',
    ],
  },
  reinspection: {
    key: 'reinspection',
    title: '客户退回复检报告',
    fields: [
      'reportNo', 'batchId', 'kind', 'originalReportNo', 'reinspectionNo', 'resampled', 'seed',
      'batchSize', 'aqlPct', 'curveSampleSize', 'sampleSize', 'defects', 'ac', 're', 'decision',
      'gaugeIds', 'calibrationOk', 'verdictSource', 'issuedAt',
    ],
  },
};

function reportDataFromRecord(record) {
  const v = record.verdict ?? {};
  return {
    reportNo: record.reportNo,
    batchId: record.batchId,
    kind: record.kind,
    originalReportNo: record.originalReportNo ?? null,
    reinspectionNo: record.reinspectionNo ?? null,
    resampled: record.resampled ?? false,
    seed: record.seed ?? null,
    batchSize: record.batchSize,
    aqlPct: record.aqlPct,
    curveSampleSize: record.curveSampleSize ?? record.sampleSize,
    sampleSize: record.sampleSize,
    defects: Number.isInteger(v.defects) ? v.defects : null,
    ac: Number.isInteger(v.ac) ? v.ac : null,
    re: Number.isInteger(v.re) ? v.re : null,
    decision: v.decision ?? null,
    gaugeIds: record.gaugeIds ?? [],
    calibrationOk: v.decision !== 'blocked',
    verdictSource: 'stored_record', // 报告直接引用入库时的判定结果
    issuedAt: record.createdAt,
  };
}

// 按记录类型选模板渲染；显式指定的模板与记录类型不符（复检复用首检模板）直接报错。
export function renderReport(record, { template } = {}) {
  const kind = template ?? record.kind;
  const tpl = REPORT_TEMPLATES[kind];
  if (!tpl) return { ok: false, reason: 'unknown_template', template: kind };
  if (template && template !== record.kind) {
    return { ok: false, reason: 'template_kind_mismatch', expected: record.kind, got: template };
  }
  const data = reportDataFromRecord(record);
  const missing = tpl.fields.filter((f) => data[f] === undefined);
  if (missing.length) return { ok: false, reason: 'fields_missing', missing };
  const fields = {};
  for (const f of tpl.fields) fields[f] = data[f];
  return { ok: true, report: { template: tpl.key, title: tpl.title, fields, verdict: record.verdict } };
}

// 纯文本报告：结论行直接取自存储裁决，方便录屏/脚本验证时肉眼核对。
export function renderReportText(report) {
  const f = report.fields;
  const lines = [
    `${report.title}`,
    `报告编号：${f.reportNo}`,
    `批次：${f.batchId ?? '-'}　批量：${f.batchSize}　合同 AQL：${f.aqlPct}%`,
    `抽样：连续曲线样本量 ${f.curveSampleSize}，实测 ${f.sampleSize} 件${f.kind === 'reinspection' ? `，重新抽样种子 ${f.seed}，复检单号 ${f.reinspectionNo}，原报告 ${f.originalReportNo ?? '-'}` : ''}`,
  ];
  if (f.decision === 'blocked') {
    lines.push(`结论：不予放行（量具校准无效，原因 ${report.verdict?.reason ?? 'calibration_invalid'}）`);
    for (const v of report.verdict?.violations ?? []) {
      lines.push(`  - 样本 ${v.sampleId ?? '-'} 用量具 ${v.gaugeId ?? '-'}：${v.reason}`);
    }
  } else {
    const decisionText = f.decision === 'reject' ? '整批拒收' : '接收放行';
    lines.push(`不合格数：${f.defects}　判定表：Ac=${f.ac} Re=${f.re}（${f.aqlPct}% × 批量 ${f.batchSize}）`);
    lines.push(`结论：${decisionText}（${f.decision}）`);
  }
  lines.push(`量具编号：${(f.gaugeIds ?? []).join(', ') || '-'}　校准校验：${f.calibrationOk ? '通过' : '未通过'}`);
  lines.push(`判定结果引用自数据库存储结果（${f.verdictSource}），导出环节不重新判定。`);
  return lines.join('\n');
}

// 内存检测库（生产环境对应检测数据表 + 判定字段）。submit 时完成校验与判定并冻结结果。
export function createQualityDb({ now = () => Date.now() } = {}) {
  const records = new Map();
  let seq = 0;

  return {
    submit(req = {}) {
      const { entries = [], gauges = [], kind = 'first', ...rest } = req;
      const ingested = ingestReadings(entries, gauges);
      if (!ingested.ok) {
        return { ok: false, reason: 'entry_out_of_range', rejected: ingested.rejected };
      }
      const evaluation = evaluateInspection({ ...rest, readings: ingested.accepted, gauges });
      if (!evaluation.ok) return { ok: false, ...evaluation };

      seq += 1;
      const id = `QI-${String(seq).padStart(4, '0')}`;
      const ts = now();
      const aqlPct = rest.aqlPct ?? DEFAULT_AQL_PCT;
      const plan = samplePlan(rest.batchSize, { aqlPct });
      const record = {
        id,
        reportNo: req.reportNo ?? `RPT-${id}`,
        kind,
        batchId: rest.batchId ?? null,
        batchSize: rest.batchSize,
        aqlPct,
        spec: rest.spec ?? null,
        curveSampleSize: plan.sampleSize,
        sampleSize: ingested.accepted.length,
        sampleIndices: rest.sampleIndices ?? null,
        seed: rest.seed ?? null, // 复检种子随记录落库，首检为 null
        originalReportNo: kind === 'reinspection' ? (rest.originalReportNo ?? null) : null,
        reinspectionNo: kind === 'reinspection' ? (rest.reinspectionNo ?? `RE-${id}`) : null,
        resampled: kind === 'reinspection' ? (rest.resampled ?? true) : false,
        gaugeIds: [...new Set(ingested.accepted.map((r) => r.gaugeId).filter(Boolean))],
        readings: ingested.accepted,
        verdict: Object.freeze({ ...evaluation.verdict }),
        createdAt: ts,
      };
      records.set(id, record);
      return { ok: true, id, record };
    },
    get(id) {
      return records.get(id) ?? null;
    },
    list() {
      return [...records.values()];
    },
    exportReport(id, opts = {}) {
      const record = records.get(id);
      if (!record) return { ok: false, reason: 'not_found' };
      return renderReport(record, opts);
    },
    reportText(id, opts = {}) {
      const rendered = this.exportReport(id, opts);
      if (!rendered.ok) return rendered;
      return { ok: true, text: renderReportText(rendered.report) };
    },
    get size() {
      return records.size;
    },
  };
}

// ---------------------------------------------------------------------------
// 8. 两种判定路线对照：按表判定 vs 统计过程控制（p 控制图）。
//    两条路各算一次实施成本与漏检率（固定种子的蒙特卡洛，可复现），
//    再按“首年总代价 = 实施成本 + 年运营成本 + 漏检期望损失”挑一条。
// ---------------------------------------------------------------------------

export const STRATEGY_COST_MODEL = {
  laborRatePerDay: 1200,          // 质检/开发综合人天成本（元/人天）
  batchesPerYear: 2000,           // 年产批次数
  badLotRate: 0.05,               // 其中真正不合格的坏批占比
  escapeCostPerBatch: 300000,     // 单批漏出后的赔偿/退货损失（本次事故三十多万）
  table: {
    label: '按表判定（批量×AQL 二维表）',
    buildDays: 3,                  // 曲线、判定表、量具/录入/报告改造
    perBatchMinutes: 20,
    annualMaintDays: 2,            // 合同 AQL 与表维护
  },
  spc: {
    label: '统计过程控制（p 控制图）',
    buildDays: 20,                // 控制图体系、分组采集、看板、培训与基线建立
    perBatchMinutes: 45,           // 分组抽样、描点、判异、复盘
    annualMaintDays: 12,          // 控制限维护、周期评审
    subgroupSize: 20,
    subgroups: 4,
    sigma: 3,
  },
};

export const DEFAULT_COMPARISON = {
  runs: 4000,
  seed: 20260107,
  batchSize: 1050,
  aqlPct: DEFAULT_AQL_PCT,
  // 模拟的坏批真实不合格率区间：取本次事故类的严重偏移（客户整批退回的量级）。
  badRateRange: [0.05, 0.2],
};

// 按表路线漏检率：用二维表该档的完整计划（表定样本量 sampleN、Re），
// 坏批中抽 sampleN 件，不合格数 < Re 即漏放。
export function estimateTableMissRate({
  runs = DEFAULT_COMPARISON.runs,
  seed = DEFAULT_COMPARISON.seed,
  batchSize = DEFAULT_COMPARISON.batchSize,
  aqlPct = DEFAULT_COMPARISON.aqlPct,
  badRateRange = DEFAULT_COMPARISON.badRateRange,
} = {}) {
  const table = lookupAcceptance(batchSize, aqlPct);
  if (!table.ok) throw new Error(table.reason);
  const rand = mulberry32(seed);
  const [lo, hi] = badRateRange;
  let escapes = 0;
  for (let t = 0; t < runs; t += 1) {
    const p = lo + (hi - lo) * rand();
    const defects = binomialDraw(rand, table.tableSampleN, p);
    if (defects < table.re) escapes += 1;
  }
  return {
    route: 'table',
    runs,
    seed: hashSeed(seed),
    missRate: escapes / runs,
    escapes,
    plan: { batchSize, aqlPct, sampleN: table.tableSampleN, ac: table.ac, re: table.re },
  };
}

// SPC 路线漏检率：每批分 subgroups 组、每组 subgroupSize 件画 p 图，
// 控制限以合同 AQL 为目标中心（UCL = p0 + 3√(p0(1-p0)/k)），任一组越限即判异拒收。
// SPC 擅长发现过程漂移，但对“单批整体偏移”的批级放行并不比计数表更直接。
export function estimateSpcMissRate({
  runs = DEFAULT_COMPARISON.runs,
  seed = DEFAULT_COMPARISON.seed,
  aqlPct = DEFAULT_COMPARISON.aqlPct,
  badRateRange = DEFAULT_COMPARISON.badRateRange,
  subgroupSize = STRATEGY_COST_MODEL.spc.subgroupSize,
  subgroups = STRATEGY_COST_MODEL.spc.subgroups,
  sigma = STRATEGY_COST_MODEL.spc.sigma,
} = {}) {
  const rand = mulberry32(seed);
  const p0 = aqlPct / 100;
  const ucl = p0 + sigma * Math.sqrt((p0 * (1 - p0)) / subgroupSize);
  const signalCount = Math.ceil(subgroupSize * ucl - 1e-9); // 离散计数：达到该不合格数才越限
  const [lo, hi] = badRateRange;
  let escapes = 0;
  for (let t = 0; t < runs; t += 1) {
    const p = lo + (hi - lo) * rand();
    let signaled = false;
    for (let g = 0; g < subgroups; g += 1) {
      const defects = binomialDraw(rand, subgroupSize, p);
      if (defects >= signalCount) { signaled = true; break; }
    }
    if (!signaled) escapes += 1;
  }
  return {
    route: 'spc',
    runs,
    seed: hashSeed(seed),
    missRate: escapes / runs,
    escapes,
    chart: { p0, ucl, subgroupSize, subgroups, signalCount, inspectedPerLot: subgroupSize * subgroups },
  };
}

// 成本模型：实施成本（一次性人天）+ 年运营成本（每批工时 + 维护人天）。
export function strategyCosts(model = STRATEGY_COST_MODEL, miss = {}) {
  const out = {};
  for (const route of ['table', 'spc']) {
    const c = model[route];
    const m = miss[route]?.missRate ?? 0;
    const operatingDays = (model.batchesPerYear * c.perBatchMinutes) / (60 * 8) + c.annualMaintDays;
    const implementationCost = c.buildDays * model.laborRatePerDay;
    const annualOperatingCost = Math.round(operatingDays * model.laborRatePerDay);
    const expectedEscapeLoss = Math.round(m * model.batchesPerYear * model.badLotRate * model.escapeCostPerBatch);
    out[route] = {
      label: c.label,
      buildDays: c.buildDays,
      perBatchMinutes: c.perBatchMinutes,
      annualMaintDays: c.annualMaintDays,
      operatingDays: Number(operatingDays.toFixed(1)),
      implementationCost,
      annualOperatingCost,
      missRate: m,
      expectedEscapeLoss,
      firstYearTotal: implementationCost + annualOperatingCost + expectedEscapeLoss,
    };
  }
  return out;
}

// 两条路各算一次，按首年总代价挑低者；返回完整对照数据与结论。
export function compareStrategies(overrides = {}) {
  const sim = { ...DEFAULT_COMPARISON, ...overrides };
  const tableMiss = estimateTableMissRate(sim);
  const spcMiss = estimateSpcMissRate(sim);
  const costs = strategyCosts(STRATEGY_COST_MODEL, { table: tableMiss, spc: spcMiss });
  const chosen = costs.table.firstYearTotal <= costs.spc.firstYearTotal ? 'table' : 'spc';
  return {
    rule: '按实施成本与漏检率两个指标对照：首年总代价 = 实施成本 + 年运营成本 + 漏检期望损失（漏检率 × 年坏批数 × 单批赔偿），取低者',
    scenario: {
      runs: sim.runs,
      seed: sim.seed,
      batchSize: sim.batchSize,
      aqlPct: sim.aqlPct,
      badRateRange: sim.badRateRange,
      batchesPerYear: STRATEGY_COST_MODEL.batchesPerYear,
      badLotRate: STRATEGY_COST_MODEL.badLotRate,
      escapeCostPerBatch: STRATEGY_COST_MODEL.escapeCostPerBatch,
    },
    table: { ...costs.table, ...tableMiss },
    spc: { ...costs.spc, ...spcMiss },
    chosen,
    recommendation: chosen === 'table'
      ? '当前阶段选按表判定：实施成本低、批级放行的漏检率在事故类坏批上足够低；SPC 作为过程监控的后续增强，待基线数据和量具/录入治理成熟后再上。'
      : '按测算应选 SPC，但需先具备稳定过程基线与数据采集；否则建议先落按表判定守住放行闸门。',
  };
}

export function chooseStrategy(comparison) {
  return comparison?.chosen === 'spc' ? 'spc' : 'table';
}
