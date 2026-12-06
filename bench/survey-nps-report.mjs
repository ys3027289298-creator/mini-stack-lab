#!/usr/bin/env node
// 季度满意度 NPS 报表 · 服务端定时任务干跑（无外部依赖）。
//
// 用法：node bench/survey-nps-report.mjs
//
// 这里把数据库里的 survey_versions / survey_responses 导出成确定性的内存夹具
// （固定种子，可复跑），完整走一遍修正后的链路：
//   正常作答分布 -> 标定每题耗时系数 k
//   复合键去重(用户+版本) -> 已答筛选 -> 按题数折算的时长质控
//   -> NPS 汇总 -> 版本切换标注/分段 -> 报表表行
// 脚本末尾用断言锁住题面锚点（修正后 Q3 的 NPS = 42），失败则非零退出。
import assert from 'node:assert/strict';
import {
  calibrateSpeedCoefficient,
  buildReportSeries,
  durationSeconds,
  isAnsweredResponse,
} from '../survey/src/survey.mjs';

// 固定种子伪随机（mulberry32），保证每次复跑的分布与数字一致
function mulberry32(seed) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rng = mulberry32(20261207);

console.log('survey-nps-report · 季度满意度报表定时任务干跑');
console.log('口径：分母 = 已答且通过质控的答卷数；质控阈值 = k × 题目数，k 由正常作答分布标定');
console.log('');

// ---------- 1. 用正常作答的统计分布标定折算系数 ----------
// 240 份“正常完成”的标定样本，题目数 6/8/10/12 混合，
// 每题耗时围绕 8 秒分布（约 5.5~10.5 秒/题）。
const calibrationSamples = [];
const questionCounts = [6, 8, 10, 12];
for (let i = 0; i < 240; i += 1) {
  const questionCount = questionCounts[i % questionCounts.length];
  const secondsPerQuestion = 8 + (rng() + rng() - 1) * 2.6; // 近似居中的分布
  calibrationSamples.push({ questionCount, durationSec: Math.round(secondsPerQuestion * questionCount) });
}
const calibration = calibrateSpeedCoefficient(calibrationSamples, { quantile: 0.05 });
const k = calibration.coefficientSecPerQuestion;
console.log('[1] 标定折算系数（正常作答每题耗时分布的 P05 低分位）');
console.log(`    样本 n=${calibration.sampleCount}，mean=${calibration.meanSecPerQuestion.toFixed(2)}s/题，`
  + `std=${calibration.stdSecPerQuestion.toFixed(2)}，P05 k=${k.toFixed(3)} 秒/题`);
for (const q of [4, 8, 12]) {
  console.log(`    ${q} 题问卷折算阈值 = ${(k * q).toFixed(1)}s；旧的固定阈值一律 30s`);
}
console.log('');

// ---------- 2. 构造两个跨期问卷版本的原始记录（数据库导出夹具） ----------
const q2 = { id: 'sv-q2', period: '2026-Q2', questionCount: 8, sentCount: 60 };
const q3 = { id: 'sv-q3', period: '2026-Q3', questionCount: 12, sentCount: 80 };
const records = [];

// Q2：20 份干净有效答卷，12 推荐 / 5 中立 / 3 贬损 -> NPS = (12-3)/20 = 45
for (let i = 0; i < 20; i += 1) {
  let score;
  if (i < 12) score = i % 2 ? 9 : 10;
  else if (i < 15) score = [0, 3, 6][i - 12];
  else score = i % 2 ? 7 : 8;
  records.push({
    userId: `q2-u${i}`, versionId: 'sv-q2', score,
    durationSec: 80 + (i % 20), submittedAt: 2_000_000 + i * 1000,
  });
}

// Q3：50 份干净有效答卷，30 推荐 / 11 中立 / 9 贬损 -> NPS = (30-9)/50 = 42
for (let i = 0; i < 50; i += 1) {
  let score;
  if (i < 30) score = i % 2 === 0 ? 10 : 9;
  else if (i < 39) score = [0, 1, 2, 3, 4, 5, 6, 5, 4][i - 30];
  else score = i % 2 === 0 ? 8 : 7;
  records.push({
    userId: `u${i}`, versionId: 'sv-q3', score,
    durationSec: 110 + (i % 30), submittedAt: 1_000 + i * 1000,
  });
}
// 重复答卷：u0 对 sv-q3 提交了两次（题面事故），晚的一条为准
records.push({ userId: 'u0', versionId: 'sv-q3', score: 10, durationSec: 120, submittedAt: 999_999 });
// 时长质控剔除：一份 <30s（新旧规则都拦），两份落在 30s~折算阈值之间
// （旧固定 30s 会放行，按题数折算后被准确排除）
records.push({ userId: 'speed-1', versionId: 'sv-q3', score: 0, durationSec: 18, submittedAt: 5000 });
records.push({ userId: 'speed-2', versionId: 'sv-q3', score: 6, durationSec: 42, submittedAt: 5001 });
records.push({ userId: 'speed-3', versionId: 'sv-q3', score: 2, durationSec: 58, submittedAt: 5002 });
// 未答答卷
records.push({ userId: 'na-1', versionId: 'sv-q3', score: null, durationSec: 120, submittedAt: 6000 });
records.push({ userId: 'na-2', versionId: 'sv-q3', durationSec: 120, submittedAt: 6001 });
records.push({ userId: 'na-3', versionId: 'sv-q3', score: 5, answered: false, durationSec: 120, submittedAt: 6002 });

// ---------- 3. 跑定时报表链路 ----------
const series = buildReportSeries([q2, q3], records, { coefficientSecPerQuestion: k });
const q3Row = series.rows.find((r) => r.versionId === 'sv-q3');
const q2Row = series.rows.find((r) => r.versionId === 'sv-q2');

console.log('[2] 报表表行（定时任务 upsert 进报表表的内容）');
console.log('    period   version  题数 发出  分母(有效) P  Pa D  NPS     写入值 切换');
for (const row of series.tableRows) {
  console.log(
    `    ${String(row.period).padEnd(9)} ${String(row.survey_version_id).padEnd(7)} `
    + `${String(row.question_count).padStart(2)} ${String(row.sent_count).padStart(4)} `
    + `${String(row.denominator).padStart(6)}        ${String(row.promoters).padStart(2)}  `
    + `${String(row.passives).padStart(2)} ${String(row.detractors).padStart(2)}  `
    + `${String(row.nps).padStart(6)}  ${String(row.nps_value).padStart(4)}   `
    + (row.version_switch ? '是（版本切换标注）' : '否'),
  );
}
console.log('');

console.log('[3] Q3 清洗链路（分母怎么来的）');
console.log(`    原始记录 ${q3Row.rawCount} 条`);
console.log(`    复合键(用户+版本)去重移除 ${q3Row.duplicateRemoved} 条：u0/sv-q3 两次提交保留最新`);
console.log(`    未答剔除 ${q3Row.unansweredRejected} 条；时长质控剔除 ${q3Row.qcRejectedCount} 条：`);
for (const item of q3Row.rejections.filter((r) => r.stage === 'quality-control')) {
  console.log(`      - ${item.userId}: ${item.durationSec}s < 阈值 ${item.thresholdSec.toFixed(1)}s（${item.reason}）`);
}
console.log(`    分母 valid = ${q3Row.validCount} = 已答且通过质控`);
console.log(`    NPS = (推荐 ${q3Row.promoters} - 贬损 ${q3Row.detractors}) / ${q3Row.validCount} * 100 = ${q3Row.nps}`);
// 旧固定阈值在同一批过快记录上的判定对照
const legacyFixedPass = (r) => durationSeconds(r) !== null && durationSeconds(r) >= 30 && isAnsweredResponse(r);
for (const id of ['speed-1', 'speed-2', 'speed-3']) {
  const r = records.find((x) => x.userId === id);
  console.log(`    对照旧固定 30s：${id}(${durationSeconds(r)}s) 旧规则${legacyFixedPass(r) ? '放行（漏排）' : '排除'}`);
}
console.log('');

console.log('[4] 跨期版本切换标注与分段（不连成一条线）');
for (const br of series.breaks) {
  console.log(`    切换点 @row${br.index}: ${br.afterPeriod} ${br.fromVersionId} -> ${br.period} ${br.toVersionId}`);
}
for (const line of series.chartLines) {
  console.log(`    折线段 ${line.versionId}: ${line.points.map((p) => `${p.period}=${p.nps}`).join('，')}（段内可连线）`);
}
console.log(`    标注文案：${q3Row.breakNote}`);
console.log('    取舍：保留两个版本的全部有效样本（样本大），但在切换处断开并标注，');
console.log('          承担版本口径差异带来的噪声；不把两版数拼成一条连续趋势线。');
console.log('');

console.log('[5] 事故对照');
console.log('    旧报表表历史值：NPS=68（旧口径：分母用发出数 80、固定 30s 阈值、未按 用户+版本 去重）');
console.log(`    新定时任务从原始记录重算：2026-Q3 NPS=${q3Row.npsValue}（题面锚点 42）`);
console.log('');

// ---------- 4. 自检：锚点与四个修复点全部锁住 ----------
assert.equal(q3Row.npsValue, 42, 'Q3 修正后 NPS 必须是题面锚点 42');
assert.equal(q3Row.validCount, 50, '分母必须是 50 份有效答卷');
assert.equal(q3Row.denominatorBasis, 'answered_and_qc_passed');
assert.equal(q3Row.duplicateRemoved, 1, 'u0 的重复提交必须被复合键去重');
assert.equal(q3Row.unansweredRejected, 3);
assert.equal(q3Row.qcRejectedCount, 3, '三份过快答卷都要被折算质控排除');
assert.equal(q2Row.npsValue, 45);
assert.equal(series.breaks.length, 1);
assert.equal(series.breaks[0].fromVersionId, 'sv-q2');
assert.equal(series.breaks[0].toVersionId, 'sv-q3');
assert.equal(series.segments.length, 2, '两个版本必须分成两段折线');
assert.ok(k > 5 && k < 7, `标定系数应落在正常分布的合理区间，实际 ${k}`);
assert.equal(series.tableRows[1].version_switch, true);
assert.equal(series.tableRows[1].denominator, 50);

console.log('自检全部通过：分母口径 / 系数折算质控 / 复合键去重 / 版本切换标注 均符合预期。');
