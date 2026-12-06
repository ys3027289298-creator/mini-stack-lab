
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  // 既有问卷流程（回归）
  dedupe,
  // NPS 报表链路
  classifyNpsScore,
  isValidNpsScore,
  isAnsweredResponse,
  durationSeconds,
  quantileSorted,
  quantile,
  calibrateSpeedCoefficient,
  speedThresholdSeconds,
  passesDurationQc,
  submissionKey,
  dedupeSubmissions,
  summarizeNps,
  selectValidResponses,
  buildVersionReport,
  findVersionBreaks,
  annotateVersionBreaks,
  splitReportSegments,
  toChartLines,
  toReportTableRows,
  buildReportSeries,
} from '../src/survey.mjs';

// 题面锚点数据集：sv-q3（2026-Q3，12 题，发出 80 份）。
// 清洗后恰好 50 份有效答卷：30 推荐 / 11 中立 / 9 贬损，
// NPS = (30 - 9) / 50 * 100 = 42 —— 即事故后改对的数字。
function canonicalQ3Records() {
  const records = [];
  for (let i = 0; i < 50; i += 1) {
    let score;
    if (i < 30) score = i % 2 === 0 ? 10 : 9; // 推荐者 30
    else if (i < 39) score = [0, 1, 2, 3, 4, 5, 6, 5, 4][i - 30]; // 贬损者 9
    else score = i % 2 === 0 ? 8 : 7; // 中立者 11
    // k=5 秒/题、12 题 => 阈值 60 秒；u0 的首条记录正好 60（边界）
    const durationSec = i === 0 ? 60 : 70 + (i % 40);
    records.push({ userId: `u${i}`, versionId: 'sv-q3', score, durationSec, submittedAt: 1000 + i * 1000 });
  }
  // u0 同一用户、同一版本的第二次提交，时间更晚：去重后保留这条
  records.push({ userId: 'u0', versionId: 'sv-q3', score: 10, durationSec: 90, submittedAt: 99999 });
  // 两份答题过短，被按题目数折算的质控排除
  records.push({ userId: 'speed-1', versionId: 'sv-q3', score: 0, durationSec: 18, submittedAt: 5000 });
  records.push({ userId: 'speed-2', versionId: 'sv-q3', score: 6, durationSec: 45, submittedAt: 5001 });
  // 三份未答：评分 null、无评分、显式 answered=false
  records.push({ userId: 'na-1', versionId: 'sv-q3', score: null, durationSec: 100, submittedAt: 6000 });
  records.push({ userId: 'na-2', versionId: 'sv-q3', durationSec: 100, submittedAt: 6001 });
  records.push({ userId: 'na-3', versionId: 'sv-q3', score: 5, answered: false, durationSec: 100, submittedAt: 6002 });
  return records;
}

const Q3 = { id: 'sv-q3', period: '2026-Q3', questionCount: 12, sentCount: 80 };

test('NPS 评分分段边界正确', () => {
  assert.equal(classifyNpsScore(10), 'promoter');
  assert.equal(classifyNpsScore(9), 'promoter');
  assert.equal(classifyNpsScore(8), 'passive');
  assert.equal(classifyNpsScore(7), 'passive');
  assert.equal(classifyNpsScore(6), 'detractor');
  assert.equal(classifyNpsScore(0), 'detractor');
  assert.equal(isValidNpsScore(6.5), false);
  assert.equal(isValidNpsScore(11), false);
  assert.equal(isValidNpsScore(-1), false);
  assert.throws(() => classifyNpsScore('9'), /0\.\.10/);
});

test('已答判定以有效 NPS 评分为准，显式未完成也算未答', () => {
  assert.equal(isAnsweredResponse({ score: 9 }), true);
  assert.equal(isAnsweredResponse({ score: 0 }), true);
  assert.equal(isAnsweredResponse({ score: null }), false);
  assert.equal(isAnsweredResponse({}), false);
  assert.equal(isAnsweredResponse({ score: 9, answered: false }), false);
  assert.equal(isAnsweredResponse({ score: 9, completed: false }), false);
});

test('时长统一到秒，毫秒可换算', () => {
  assert.equal(durationSeconds({ durationSec: 42 }), 42);
  assert.equal(durationSeconds({ durationMs: 3000 }), 3);
  assert.equal(durationSeconds({}), null);
});

test('分位数线性插值口径确定', () => {
  assert.equal(quantileSorted([10, 20, 30], 0.5), 20);
  assert.equal(quantileSorted([0, 10], 0.5), 5);
  assert.equal(quantileSorted([10, 20, 30], 0), 10);
  assert.equal(quantileSorted([10, 20, 30], 1), 30);
  assert.equal(quantile([30, 10, 20], 0.25), 15);
  // 单样本在任意分位都返回该样本，不能算出 NaN
  assert.equal(quantileSorted([42], 0.05), 42);
  assert.equal(quantile([7], 0.5), 7);
  assert.throws(() => quantileSorted([], 0.5), /样本为空/);
});

test('折算系数从正常作答的每题耗时分布标定', () => {
  // 每题耗时恰好 4/5/6 秒（10 题分别用时 40/50/60 秒），中位数系数 = 5 秒/题
  const samples = [
    { questionCount: 10, durationSec: 40 },
    { questionCount: 10, durationSec: 50 },
    { questionCount: 10, durationSec: 60 },
  ];
  const cal = calibrateSpeedCoefficient(samples, { quantile: 0.5 });
  assert.equal(cal.coefficientSecPerQuestion, 5);
  assert.equal(cal.sampleCount, 3);
  assert.equal(cal.meanSecPerQuestion, 5);
  // 毫秒样本与不同题数也能归一到每题秒数
  const cal2 = calibrateSpeedCoefficient([{ questionCount: 8, durationMs: 64000 }], { quantile: 1 });
  assert.equal(cal2.coefficientSecPerQuestion, 8);
  // 只有一个样本、用默认 P05 分位时系数仍是该样本的每题秒数，不出 NaN
  const calOne = calibrateSpeedCoefficient([{ questionCount: 10, durationSec: 80 }]);
  assert.equal(calOne.coefficientSecPerQuestion, 8);
  assert.throws(() => calibrateSpeedCoefficient([]), /有效样本不足/);
});

test('阈值按题目数线性折算，固定秒数不可比的问题被消除', () => {
  const k = 5; // 标定系数 5 秒/题
  assert.equal(speedThresholdSeconds(4, k), 20);
  assert.equal(speedThresholdSeconds(8, k), 40);
  assert.equal(speedThresholdSeconds(12, k), 60);
  assert.equal(passesDurationQc({ durationSec: 60 }, 12, k), true); // 恰好阈值算通过
  assert.equal(passesDurationQc({ durationSec: 59 }, 12, k), false);
  assert.equal(passesDurationQc({}, 12, k), false);
});

test('复合去重键由用户标识和问卷版本共同决定', () => {
  assert.equal(submissionKey({ userId: 'u1', versionId: 'sv-q3' }), 'u1\u0000sv-q3');
  // 同一用户同一版本：重复，合并
  const sameVersion = dedupeSubmissions([
    { userId: 'u1', versionId: 'v1', score: 9, submittedAt: 100 },
    { userId: 'u1', versionId: 'v1', score: 10, submittedAt: 200 },
  ]);
  assert.equal(sameVersion.length, 1);
  assert.equal(sameVersion[0].score, 10); // 保留最新
  assert.equal(sameVersion[0].updated, true);
  // 同一用户跨版本：是两条不同答卷，不能去重
  const crossVersion = dedupeSubmissions([
    { userId: 'u1', versionId: 'v1', score: 9, submittedAt: 100 },
    { userId: 'u1', versionId: 'v2', score: 4, submittedAt: 200 },
  ]);
  assert.equal(crossVersion.length, 2);
  // 不同用户同版本：不去重
  const differentUsers = dedupeSubmissions([
    { userId: 'u1', versionId: 'v1', score: 9 },
    { userId: 'u2', versionId: 'v1', score: 9 },
  ]);
  assert.equal(differentUsers.length, 2);
  // 乱序输入时仍保留时间最新的一条
  const outOfOrder = dedupeSubmissions([
    { userId: 'u1', versionId: 'v1', score: 9, submittedAt: 500 },
    { userId: 'u1', versionId: 'v1', score: 3, submittedAt: 100 },
  ]);
  assert.equal(outOfOrder[0].score, 9);
  assert.equal(outOfOrder[0].updated, true);
});

test('旧 dedupe 的 user-only 行为保持不变（回归）', () => {
  const r = dedupe([{ user: 'u', at: 100, v: 1 }, { user: 'u', at: 200, v: 2 }]);
  assert.equal(r[0].v, 2);
  assert.equal(r[0].updated, true);
});

test('端到端：修正后的报表在锚点数据上算出 NPS=42，分母是有效答卷数', () => {
  const report = buildVersionReport(Q3, canonicalQ3Records(), { coefficientSecPerQuestion: 5 });
  assert.equal(report.rawCount, 56);
  assert.equal(report.duplicateRemoved, 1); // u0 第二次提交被合并
  assert.equal(report.unansweredRejected, 3);
  assert.equal(report.qcRejectedCount, 2); // 两份过快
  assert.equal(report.validCount, 50); // 分母 = 已答且通过质控
  assert.equal(report.denominatorBasis, 'answered_and_qc_passed');
  assert.equal(report.promoters, 30);
  assert.equal(report.passives, 11);
  assert.equal(report.detractors, 9);
  assert.ok(Math.abs(report.promoterRatio - 0.6) < 1e-12);
  assert.ok(Math.abs(report.detractorRatio - 0.18) < 1e-12);
  assert.ok(Math.abs(report.nps - 42) < 1e-9);
  assert.equal(report.npsValue, 42); // 写报表表的整数 NPS 回到 42
  assert.equal(report.minDurationSec, 60);
  assert.equal(report.sentCount, 80); // 发出数仍记录，但不参与分母
  // 剔除明细可追溯
  const reasons = report.rejections.map((r) => `${r.stage}:${r.reason}`);
  assert.ok(reasons.includes('answered:unanswered'));
  assert.ok(reasons.includes('quality-control:too-short'));
});

test('分母锁死：用发出数 80 当分母会得到 26 而不是 42', () => {
  const report = buildVersionReport(Q3, canonicalQ3Records(), { coefficientSecPerQuestion: 5 });
  const wrongNps = ((report.promoters - report.detractors) / report.sentCount) * 100;
  assert.equal(Math.round(wrongNps), 26); // 旧分母口径在同一批分类上的稀释结果
  assert.notEqual(report.npsValue, Math.round(wrongNps));
  const tableRow = toReportTableRows([report])[0];
  assert.equal(tableRow.denominator, 50);
  assert.equal(tableRow.denominator_basis, 'answered_and_qc_passed');
  assert.equal(tableRow.sent_count, 80);
  assert.equal(tableRow.nps_value, 42);
});

test('固定秒数阈值在短问卷上误杀正常答卷、在长问卷上漏掉秒答', () => {
  const shortVersion = { id: 'q4', period: 'p1', questionCount: 4, sentCount: 10 };
  const longVersion = { id: 'q12', period: 'p1', questionCount: 12, sentCount: 10 };
  const records = [
    // 4 题短问卷：正常作答 24 秒（6 秒/题，高于折算阈值 20），但低于旧固定阈值 30
    { userId: 'short-normal', versionId: 'q4', score: 9, durationSec: 24 },
    // 4 题短问卷：12 秒秒答
    { userId: 'short-speed', versionId: 'q4', score: 0, durationSec: 12 },
    // 12 题长问卷：正常 96 秒
    { userId: 'long-normal', versionId: 'q12', score: 10, durationSec: 96 },
    // 12 题长问卷：40 秒秒答（3.3 秒/题，低于折算阈值 60），却高于旧固定 30
    { userId: 'long-speed', versionId: 'q12', score: 2, durationSec: 40 },
  ];
  const shortReport = buildVersionReport(shortVersion, records, { coefficientSecPerQuestion: 5 });
  assert.equal(shortReport.validCount, 1);
  assert.equal(shortReport.rejections[0].userId, 'short-speed');
  const longReport = buildVersionReport(longVersion, records, { coefficientSecPerQuestion: 5 });
  assert.equal(longReport.validCount, 1);
  assert.equal(longReport.rejections[0].userId, 'long-speed');
  // 对照旧的固定 30 秒规则：两处都判错
  const legacyFixedPass = (r) => durationSeconds(r) !== null && durationSeconds(r) >= 30 && isAnsweredResponse(r);
  const shortNormal = records[0];
  const longSpeed = records[3];
  assert.equal(legacyFixedPass(shortNormal), false); // 短问卷正常答卷被误排除
  assert.equal(legacyFixedPass(longSpeed), true); // 长问卷秒答漏网
});

test('空答卷期不伪造 0 分，nps 留空', () => {
  const report = buildVersionReport(Q3, [], { coefficientSecPerQuestion: 5 });
  assert.equal(report.validCount, 0);
  assert.equal(report.nps, null);
  assert.equal(report.npsValue, null);
  const row = toReportTableRows([report])[0];
  assert.equal(row.nps, null);
  assert.equal(row.denominator, 0);
});

test('缺少系数或题数时报错而不是退回拍脑袋阈值', () => {
  assert.throws(() => buildVersionReport(Q3, canonicalQ3Records()), /coefficientSecPerQuestion/);
  assert.throws(
    () => buildVersionReport({ id: 'x', questionCount: 0 }, [], { coefficientSecPerQuestion: 5 }),
    /questionCount/,
  );
  assert.throws(() => selectValidResponses([], { questionCount: 12, coefficientSecPerQuestion: 0 }), /系数/);
});

test('不带版本字段的记录按当前版本归一，默认去重链路不抛错', () => {
  // 单版本调用：记录只有 userId 没有 versionId，也能走完 去重->质控->汇总
  const report = buildVersionReport(
    { id: 'only-v', period: 'p', questionCount: 5, sentCount: 10 },
    [
      { userId: 'u1', score: 9, durationSec: 40 },
      { userId: 'u1', score: 10, durationSec: 41, submittedAt: 2 }, // 同一用户重复，保留最新
      { userId: 'u2', score: 3, durationSec: 5 }, // 5 题 * k5 = 25s 阈值，5s 过快排除
    ],
    { coefficientSecPerQuestion: 5 },
  );
  assert.equal(report.rawCount, 3);
  assert.equal(report.duplicateRemoved, 1);
  assert.equal(report.qcRejectedCount, 1);
  assert.equal(report.validCount, 1);
  assert.equal(report.promoters, 1); // 保留的是 u1 最新一条（score 10）
  assert.equal(report.detractors, 0);
  assert.equal(report.npsValue, 100);
});

test('跨期版本切换被标注，且序列按版本分段、不连成一条线', () => {
  const q2 = { id: 'sv-q2', period: '2026-Q2', questionCount: 8, sentCount: 60 };
  const q2Records = [];
  for (let i = 0; i < 20; i += 1) {
    let score;
    if (i < 12) score = i % 2 ? 9 : 10; // 推荐 12
    else if (i < 15) score = [0, 3, 6][i - 12]; // 贬损 3
    else score = i % 2 ? 7 : 8; // 中立 5
    q2Records.push({ userId: `q2-u${i}`, versionId: 'sv-q2', score, durationSec: 50 + i });
  }
  const series = buildReportSeries([q2, Q3], [...q2Records, ...canonicalQ3Records()], {
    coefficientSecPerQuestion: 5,
  });
  assert.equal(series.rows.length, 2);
  assert.equal(series.rows[0].versionId, 'sv-q2');
  assert.equal(series.rows[0].npsValue, 45); // (12-3)/20 = 45
  assert.equal(series.rows[1].versionId, 'sv-q3');
  assert.equal(series.rows[1].npsValue, 42);

  assert.equal(series.breaks.length, 1);
  assert.deepEqual(series.breaks[0], {
    index: 1,
    afterPeriod: '2026-Q2',
    fromVersionId: 'sv-q2',
    period: '2026-Q3',
    toVersionId: 'sv-q3',
  });
  assert.equal(series.rows[0].versionSwitch, false);
  assert.equal(series.rows[1].versionSwitch, true);
  assert.match(series.rows[1].breakNote, /sv-q2/);
  assert.match(series.rows[1].breakNote, /sv-q3/);
  assert.match(series.rows[1].breakNote, /不得连成一条线/);

  // 分段：两个版本各一段，图表折线各自独立
  assert.equal(series.segments.length, 2);
  assert.equal(series.segments[0].versionId, 'sv-q2');
  assert.equal(series.segments[0].rows.length, 1);
  assert.equal(series.segments[1].versionId, 'sv-q3');
  assert.equal(series.chartLines.length, 2);
  assert.deepEqual(series.chartLines[1].points, [{ period: '2026-Q3', nps: 42 }]);

  // 报表表行带切换标注与 snake_case 列
  const q3TableRow = series.tableRows[1];
  assert.equal(q3TableRow.denominator, 50);
  assert.equal(q3TableRow.version_switch, true);
  assert.match(q3TableRow.version_break_note, /sv-q3/);
  assert.equal(series.tableRows[0].version_switch, false);
});

test('同一版本相邻多期仍归同一段，可以连线；不同版本绝不共段', () => {
  const rows = [
    { versionId: 'v1', period: 'p1', npsValue: 10 },
    { versionId: 'v1', period: 'p2', npsValue: 20 },
    { versionId: 'v2', period: 'p3', npsValue: 30 },
  ];
  const annotated = annotateVersionBreaks(rows);
  assert.equal(annotated[0].versionSwitch, false);
  assert.equal(annotated[1].versionSwitch, false); // 同版本延续
  assert.equal(annotated[2].versionSwitch, true);
  assert.equal(findVersionBreaks(annotated).length, 1);
  const segments = splitReportSegments(annotated);
  assert.equal(segments.length, 2);
  assert.equal(segments[0].rows.length, 2);
  assert.equal(toChartLines(segments)[0].points.length, 2);
});

test('buildReportSeries 可直接用标定样本定系数', () => {
  const calibrationSamples = [];
  for (let i = 0; i < 40; i += 1) {
    calibrationSamples.push({ questionCount: 10, durationSec: 70 + (i % 20) });
  }
  const version = { id: 'sv-c', period: 'p', questionCount: 10, sentCount: 10 };
  const records = [{ userId: 'u1', versionId: 'sv-c', score: 10, durationSec: 120 }];
  const series = buildReportSeries([version], records, { calibrationSamples });
  assert.ok(series.coefficientSecPerQuestion > 7);
  assert.ok(series.coefficientSecPerQuestion < 8);
  assert.equal(series.rows[0].npsValue, 100); // 唯一答卷是推荐者
});

test('summarizeNps 比例与差值公式直接可用', () => {
  const rows = [
    { score: 10 }, { score: 9 }, { score: 8 }, // P2 Pa1
    { score: 7 }, // Pa
    { score: 6 }, { score: 0 }, // D2
  ];
  const s = summarizeNps(rows);
  assert.equal(s.total, 6);
  assert.equal(s.promoters, 2);
  assert.equal(s.passives, 2);
  assert.equal(s.detractors, 2);
  assert.equal(s.nps, 0); // (2-2)/6
});
