
// 问卷：跳题逻辑、必答校验、进度、去重
export function next(questions, answers, current) {
  const q = questions[current];
  if (!q) return { end: true };
  const a = answers[q.id];
  // 有跳转规则就按规则走，否则顺序往下
  if (q.jump && a !== undefined && q.jump[a] !== undefined) return { index: q.jump[a] };
  return current + 1 < questions.length ? { index: current + 1 } : { end: true };
}

// 校验：必答未填的列出来，跳过的题不算未答
export function validate(questions, answers, visited = new Set()) {
  const missing = [];
  for (const q of questions) {
    if (!visited.has(q.id)) continue;
    if (!q.required) continue;
    const a = answers[q.id];
    if (a === undefined || a === null || a === '' || (Array.isArray(a) && !a.length)) missing.push(q.id);
  }
  return { ok: missing.length === 0, missing };
}

// 进度：分母是实际会访问到的题，不是总题数，否则进度条永远走不完
export function progress(questions, visited) {
  const reachable = questions.filter((q) => visited.has(q.id)).length;
  const done = [...visited].length;
  return { done, reachable: Math.max(reachable, done), ratio: reachable ? done / reachable : 0 };
}

// 去重：同一用户重复提交只算最后一次，且要标记为已更新
export function dedupe(list) {
  const m = new Map();
  for (const r of list) {
    const prev = m.get(r.user);
    if (!prev || r.at >= prev.at) m.set(r.user, { ...r, updated: !!prev });
  }
  return [...m.values()];
}

// ============================================================================
// 季度满意度 NPS 报表（服务端定时任务的纯计算内核）
//
// 事故里 42 被报成 68，链路上有四个口径问题，这里逐个对应：
// 1. 分母错用“发出去的问卷数”，没填的问卷也进了分母。正确分母是
//    已答且通过质控的答卷数：denominator = count(answered && qcPassed)。
// 2. 时长质控原来用拍的固定秒数，题目数不同的问卷不可比；阈值要按题目数折算
//    thresholdSec = coefficientSecPerQuestion * questionCount，
//    系数从正常作答的每题耗时分布里标定（见 calibrateSpeedCoefficient）。
// 3. 同一用户在同一问卷版本下提交两次被计两遍；去重键 = 用户标识 + 问卷版本。
// 4. 跨期问卷版本不同，两版的数不能连成一条线；切换处要标注并分段。
//
// 输入记录对应数据库表 survey_responses / survey_versions 的行，
// 定时任务调用 buildReportSeries 得到行后 upsert 进报表表（toReportTableRows）。
// 字段约定：
//   response: { userId, versionId(或 surveyVersion), submittedAt(或 at),
//               score(0..10 的 NPS 评分), durationSec 或 durationMs,
//               answered?/completed? }
//   version:  { id, period, questionCount, sentCount }
// ============================================================================

export const NPS_PROMOTER_MIN_SCORE = 9; // 推荐者：9-10 分
export const NPS_DETRACTOR_MAX_SCORE = 6; // 贬损者：0-6 分；7-8 为中立者
export const DEFAULT_SPEED_QUANTILE = 0.05; // 正常每题耗时分布的低分位作为折算系数

// 取记录上的第一个非空字段
function pickField(record, keys) {
  for (const key of keys) {
    const value = record?.[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

// 提交时间归一为毫秒数；数字按 epoch 毫秒，字符串按 ISO 等可解析时间
function submissionTimeMs(record) {
  const t = pickField(record, ['submittedAt', 'at', 'createdAt']);
  if (t === undefined) return 0;
  if (typeof t === 'number') return Number.isFinite(t) ? t : 0;
  const ms = Date.parse(t);
  return Number.isNaN(ms) ? 0 : ms;
}

// NPS 评分必须是 0..10 的整数
export function isValidNpsScore(score) {
  return Number.isInteger(score) && score >= 0 && score <= 10;
}

// 已答：NPS 评分有效；显式 answered=false / completed=false 的算未答
export function isAnsweredResponse(record) {
  if (record?.answered === false || record?.completed === false) return false;
  return isValidNpsScore(record?.score);
}

// 答题时长统一到秒；只给了毫秒就换算，都没有返回 null
export function durationSeconds(record) {
  if (typeof record?.durationSec === 'number' && Number.isFinite(record.durationSec)) {
    return record.durationSec;
  }
  if (typeof record?.durationMs === 'number' && Number.isFinite(record.durationMs)) {
    return record.durationMs / 1000;
  }
  return null;
}

// NPS 分段：9-10 推荐者，7-8 中立者，0-6 贬损者
export function classifyNpsScore(score) {
  if (!isValidNpsScore(score)) {
    throw new Error(`NPS 评分必须是 0..10 的整数，实际收到 ${String(score)}`);
  }
  if (score >= NPS_PROMOTER_MIN_SCORE) return 'promoter';
  if (score >= NPS_DETRACTOR_MAX_SCORE + 1) return 'passive';
  return 'detractor';
}

// 已排序数组的分位数，线性插值（与 Excel PERCENTILE.INC / numpy linear 同口径）
export function quantileSorted(sortedValues, p) {
  if (!Array.isArray(sortedValues) || sortedValues.length === 0) {
    throw new Error('quantileSorted: 样本为空');
  }
  if (!Number.isFinite(p) || p < 0 || p > 1) throw new Error(`quantileSorted: 分位 p 必须在 [0,1]，收到 ${p}`);
  if (sortedValues.length === 1) return sortedValues[0]; // 单样本的任何分位都是它自己，避免取到 undefined
  if (p <= 0) return sortedValues[0];
  if (p >= 1) return sortedValues[sortedValues.length - 1];
  const position = p * (sortedValues.length - 1);
  const low = Math.floor(position);
  const fraction = position - low;
  return sortedValues[low] + (sortedValues[low + 1] - sortedValues[low]) * fraction;
}

export function quantile(values, p) {
  return quantileSorted([...values].sort((a, b) => a - b), p);
}

// 从“正常作答”样本标定每题耗时系数 k（秒/题）。
// 样本元素只要带 durationSec/durationMs 与 questionCount（正常完成的答卷）。
// 取每题耗时分布的低分位作为 k：低于 k*题数 即视为过快，正常作答基本落在阈值之上。
export function calibrateSpeedCoefficient(samples, options = {}) {
  const quantileP = options.quantile ?? DEFAULT_SPEED_QUANTILE;
  const perQuestionSeconds = [];
  for (const sample of samples || []) {
    const seconds = durationSeconds(sample);
    const questionCount = sample?.questionCount;
    if (seconds == null || !Number.isInteger(questionCount) || questionCount <= 0) continue;
    perQuestionSeconds.push(seconds / questionCount);
  }
  const minSamples = options.minSamples ?? 1;
  if (perQuestionSeconds.length < minSamples) {
    throw new Error(`calibrateSpeedCoefficient: 有效样本不足（${perQuestionSeconds.length} < ${minSamples}）`);
  }
  const sorted = [...perQuestionSeconds].sort((a, b) => a - b);
  const coefficientSecPerQuestion = quantileSorted(sorted, quantileP);
  const mean = perQuestionSeconds.reduce((sum, x) => sum + x, 0) / perQuestionSeconds.length;
  const variance = perQuestionSeconds.reduce((sum, x) => sum + (x - mean) ** 2, 0) / perQuestionSeconds.length;
  return {
    coefficientSecPerQuestion,
    quantile: quantileP,
    sampleCount: perQuestionSeconds.length,
    meanSecPerQuestion: mean,
    stdSecPerQuestion: Math.sqrt(variance),
    perQuestionSeconds: sorted,
  };
}

// 按题目数折算的过快阈值（秒）：threshold = k * questionCount
export function speedThresholdSeconds(questionCount, coefficientSecPerQuestion) {
  return questionCount * coefficientSecPerQuestion;
}

// 单条答卷是否通过时长质控；恰好等于阈值算通过（>=）
export function passesDurationQc(record, questionCount, coefficientSecPerQuestion) {
  const seconds = durationSeconds(record);
  if (seconds == null) return false;
  return seconds >= speedThresholdSeconds(questionCount, coefficientSecPerQuestion);
}

// 复合去重键：用户标识 + 问卷版本。跨版本的同一用户不算重复。
export function submissionKey(record, options = {}) {
  const userKey = options.userKey || 'userId';
  const versionKey = options.versionKey || 'versionId';
  const user = pickField(record, [userKey, 'user']);
  const version = pickField(record, [versionKey, 'surveyVersion', 'version']);
  if (user === undefined || version === undefined) {
    throw new Error('submissionKey: 记录缺少用户标识或问卷版本字段');
  }
  return `${user}\u0000${version}`;
}

// 按 (用户标识, 问卷版本) 去重：同一键保留提交时间最新的一条，
// 被合并掉重复时在保留行上标 updated=true（与旧 dedupe 的标记约定一致）。
export function dedupeSubmissions(list, options = {}) {
  const keyOf = options.key || ((record) => submissionKey(record, options));
  const kept = new Map();
  for (const record of list || []) {
    const key = keyOf(record);
    const previous = kept.get(key);
    if (!previous) {
      kept.set(key, { ...record });
      continue;
    }
    const winner = submissionTimeMs(record) >= submissionTimeMs(previous) ? record : previous;
    kept.set(key, { ...winner, updated: true });
  }
  return [...kept.values()];
}

// NPS 汇总。分母就是传入的有效答卷数，不再是发出去的问卷数。
// NPS = 推荐者比例 - 贬损者比例 = (P - D) / total * 100。
// 没有有效答卷时 nps 为 null（报表留空，而不是伪造一个 0）。
export function summarizeNps(responses, options = {}) {
  const scoreKey = options.scoreKey || 'score';
  const promoters = [];
  const passives = [];
  const detractors = [];
  for (const response of responses || []) {
    const kind = classifyNpsScore(response[scoreKey]);
    if (kind === 'promoter') promoters.push(response);
    else if (kind === 'passive') passives.push(response);
    else detractors.push(response);
  }
  const total = promoters.length + passives.length + detractors.length;
  const promoterRatio = total ? promoters.length / total : 0;
  const detractorRatio = total ? detractors.length / total : 0;
  const nps = total ? ((promoters.length - detractors.length) / total) * 100 : null;
  return {
    total,
    promoters: promoters.length,
    passives: passives.length,
    detractors: detractors.length,
    promoterRatio,
    detractorRatio,
    promoterPercent: promoterRatio * 100,
    detractorPercent: detractorRatio * 100,
    nps,
    npsValue: nps == null ? null : Math.round(nps),
  };
}

// 分母口径的显式实现：返回“已答且通过质控”的答卷与剔除明细。
// 这就是题面式子：denominator = count(answered && qcPassed)。
export function selectValidResponses(records, { questionCount, coefficientSecPerQuestion }) {
  if (!Number.isInteger(questionCount) || questionCount <= 0) {
    throw new Error('selectValidResponses: questionCount 必须是正整数');
  }
  if (!(coefficientSecPerQuestion > 0)) {
    throw new Error('selectValidResponses: coefficientSecPerQuestion 必须为正数（先标定系数）');
  }
  const thresholdSec = speedThresholdSeconds(questionCount, coefficientSecPerQuestion);
  const valid = [];
  const rejected = [];
  for (const record of records || []) {
    const userId = pickField(record, ['userId', 'user']);
    if (!isAnsweredResponse(record)) {
      rejected.push({ userId, stage: 'answered', reason: 'unanswered', durationSec: durationSeconds(record), thresholdSec });
      continue;
    }
    const seconds = durationSeconds(record);
    if (seconds == null) {
      rejected.push({ userId, stage: 'quality-control', reason: 'missing-duration', durationSec: null, thresholdSec });
      continue;
    }
    if (seconds < thresholdSec) {
      rejected.push({ userId, stage: 'quality-control', reason: 'too-short', durationSec: seconds, thresholdSec });
      continue;
    }
    valid.push(record);
  }
  return { valid, rejected, denominator: valid.length, thresholdSec };
}

// 单个问卷版本的报表行：去重 → 已答 → 折算时长质控 → NPS 汇总。
// version: { id, period, questionCount, sentCount }
// options: { coefficientSecPerQuestion, dedupe=true, userKey?, versionKey? }
export function buildVersionReport(version, responses, options = {}) {
  if (!version || version.id === undefined || version.id === null) {
    throw new Error('buildVersionReport: 需要 version = { id, period, questionCount, sentCount }');
  }
  const coefficient = options.coefficientSecPerQuestion;
  if (!(coefficient > 0)) {
    throw new Error('buildVersionReport: 缺少正数 coefficientSecPerQuestion，请先用 calibrateSpeedCoefficient 标定');
  }
  if (!Number.isInteger(version.questionCount) || version.questionCount <= 0) {
    throw new Error(`buildVersionReport: 版本 ${version.id} 的 questionCount 必须是正整数，固定秒数无法折算`);
  }
  const userKey = options.userKey || 'userId';
  const versionKey = options.versionKey || 'versionId';

  // 记录不带版本字段时，按“单版本调用”的约定归一到当前版本（补到 versionKey 上），
  // 否则复合去重键会因缺少版本而抛错。带版本字段的记录保持原样。
  const normalized = (responses || []).map((record) => {
    const recordVersion = pickField(record, [versionKey, 'surveyVersion', 'version']);
    return recordVersion === undefined || recordVersion === null
      ? { ...record, [versionKey]: version.id }
      : record;
  });
  // 只取属于该版本的记录
  const inVersion = normalized.filter((record) => {
    const recordVersion = pickField(record, [versionKey, 'surveyVersion', 'version']);
    return recordVersion === version.id;
  });

  // 环节 1：复合键去重（用户标识 + 问卷版本）
  const deduped = options.dedupe === false
    ? inVersion
    : dedupeSubmissions(inVersion, { userKey, versionKey });
  const duplicateRemoved = inVersion.length - deduped.length;

  // 环节 2+3：已答且通过按题目数折算的时长质控 —— 分母在这里确定
  const { valid, rejected, thresholdSec } = selectValidResponses(deduped, {
    questionCount: version.questionCount,
    coefficientSecPerQuestion: coefficient,
  });
  const summary = summarizeNps(valid);
  const unansweredRejected = rejected.filter((item) => item.stage === 'answered').length;
  const qcRejected = rejected.filter((item) => item.stage === 'quality-control');

  return {
    period: version.period ?? null,
    versionId: version.id,
    questionCount: version.questionCount,
    sentCount: version.sentCount ?? null, // 发出数只作背景字段，不再当分母
    coefficientSecPerQuestion: coefficient,
    minDurationSec: thresholdSec,
    denominatorBasis: 'answered_and_qc_passed',
    rawCount: inVersion.length,
    duplicateRemoved,
    unansweredRejected,
    qcRejectedCount: qcRejected.length,
    validCount: summary.total, // 报表分母：已答且通过质控的答卷数
    ...summary,
    rejections: rejected,
  };
}

// 找相邻行之间的版本切换点（rows 按时间先后排列，每个元素是一个版本的报表行）
export function findVersionBreaks(rows) {
  const breaks = [];
  for (let i = 1; i < rows.length; i += 1) {
    const previous = rows[i - 1];
    const current = rows[i];
    if (previous.versionId !== current.versionId) {
      breaks.push({
        index: i,
        afterPeriod: previous.period,
        fromVersionId: previous.versionId,
        period: current.period,
        toVersionId: current.versionId,
      });
    }
  }
  return breaks;
}

// 在报表行上标注版本切换：切换后的第一行带 versionSwitch=true 与给报表/图表的标注文案
export function annotateVersionBreaks(rows) {
  return rows.map((row, index) => {
    const previous = rows[index - 1];
    const versionSwitch = index > 0 && previous.versionId !== row.versionId;
    if (!versionSwitch) return { ...row, versionSwitch: false, breakNote: null };
    const note = `问卷版本由 ${previous.versionId}（${previous.period ?? '上期'}）切换为 ${row.versionId}（${row.period ?? '本期'}）：两版题目数与口径不同，此处标注切换，两版数值不得连成一条线`;
    return { ...row, versionSwitch: true, breakNote: note };
  });
}

// 按连续相同版本分段：图表每段画一条线，版本切换处自然断开，绝不跨版本连线。
// 同一版本若在序列中相邻出现（多期同版）仍归为同一段，可以连线。
export function splitReportSegments(rows) {
  const segments = [];
  for (const row of rows) {
    const last = segments[segments.length - 1];
    if (!last || last.versionId !== row.versionId) {
      segments.push({ versionId: row.versionId, rows: [row] });
    } else {
      last.rows.push(row);
    }
  }
  return segments;
}

// 图表可用的折线数据：每个版本段一条线，点是各期 NPS 整数口径
export function toChartLines(segments) {
  return segments.map((segment) => ({
    versionId: segment.versionId,
    points: segment.rows.map((row) => ({ period: row.period, nps: row.npsValue })),
  }));
}

function roundTo(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

// 定时任务写进报表表的行（列名按数据库表习惯用 snake_case）。
// 分母列 denominator 永远是 valid_responses，sent_count 仅留作发送规模参考。
export function toReportTableRows(rows) {
  return rows.map((row) => ({
    period: row.period,
    survey_version_id: row.versionId,
    question_count: row.questionCount,
    sent_count: row.sentCount,
    denominator_basis: row.denominatorBasis,
    denominator: row.validCount,
    raw_response_count: row.rawCount,
    duplicate_removed: row.duplicateRemoved,
    unanswered_rejected: row.unansweredRejected,
    qc_rejected: row.qcRejectedCount,
    promoters: row.promoters,
    passives: row.passives,
    detractors: row.detractors,
    promoter_ratio: roundTo(row.promoterRatio, 4),
    detractor_ratio: roundTo(row.detractorRatio, 4),
    nps: row.nps == null ? null : roundTo(row.nps, 2),
    nps_value: row.npsValue,
    qc_coefficient_sec_per_question: row.coefficientSecPerQuestion,
    min_duration_sec: roundTo(row.minDurationSec, 2),
    version_switch: row.versionSwitch === true,
    version_break_note: row.breakNote || null,
  }));
}

// 服务端定时报表的完整入口：给定按时间排好的版本列表与原始答卷，
// 先标定/使用系数，再逐版本算行、标注切换、分段、生成报表表行。
// options: { coefficientSecPerQuestion } 或 { calibrationSamples, calibrationOptions }
export function buildReportSeries(versions, responses, options = {}) {
  let coefficient = options.coefficientSecPerQuestion;
  if (!(coefficient > 0)) {
    if (!options.calibrationSamples) {
      throw new Error('buildReportSeries: 需要 coefficientSecPerQuestion 或 calibrationSamples 之一');
    }
    coefficient = calibrateSpeedCoefficient(options.calibrationSamples, options.calibrationOptions).coefficientSecPerQuestion;
  }
  const rows = (versions || []).map((version) => buildVersionReport(version, responses, { ...options, coefficientSecPerQuestion: coefficient }));
  const annotatedRows = annotateVersionBreaks(rows);
  const breaks = findVersionBreaks(annotatedRows);
  const segments = splitReportSegments(annotatedRows);
  return {
    coefficientSecPerQuestion: coefficient,
    rows: annotatedRows,
    breaks,
    segments,
    chartLines: toChartLines(segments),
    tableRows: toReportTableRows(annotatedRows),
  };
}

