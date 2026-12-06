
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DAY_MS,
  DEFAULT_AQL_PCT,
  ACCEPTANCE_AQLS,
  ACCEPTANCE_TABLE,
  aqlFloorRatio,
  sampleRatio,
  sampleSize,
  samplePlan,
  lookupAcceptance,
  countDefectives,
  judgeBatch,
  evaluateInspection,
  createGauge,
  gaugeStatus,
  validateGauges,
  enterReading,
  ingestReadings,
  hashSeed,
  mulberry32,
  drawSample,
  planReinspection,
  createQualityDb,
  renderReport,
  renderReportText,
  compareStrategies,
  chooseStrategy,
} from '../src/quality.mjs';

// 固定时钟与夹具：事故批 N=1050、合同 AQL=1.0%、规格 10.0±0.1。
const T0 = Date.UTC(2026, 0, 1);
const T_MEASURE = T0 + 10 * DAY_MS;
const SPEC = { min: 9.9, max: 10.1 };

const gOk = createGauge({ id: 'G-OK', calibratedAt: T0, cycleDays: 365, rangeMin: 0, rangeMax: 100 });
const gOld = createGauge({ id: 'G-OLD', calibratedAt: T0 - 400 * DAY_MS, cycleDays: 365, rangeMin: 0, rangeMax: 100 });

// 21 件读数（连续曲线在 1050 批上的样本量），其中 3 件超规格：10.25 / 9.80 / 10.30，
// 但都在量具 0~100 量程内。badGauge 可把不合格件挂到过期量具上。
function incidentReadings({ badGauge = 'G-OK' } = {}) {
  const readings = [];
  for (let i = 0; i < 21; i += 1) {
    readings.push({
      sampleId: `S${String(i + 1).padStart(2, '0')}`,
      value: 10 + ((i % 5) - 2) * 0.01,
      gaugeId: 'G-OK',
      measuredAt: T_MEASURE,
    });
  }
  const bad = [10.25, 9.8, 10.3];
  [2, 9, 17].forEach((idx, k) => {
    readings[idx] = { ...readings[idx], value: bad[k], gaugeId: badGauge };
  });
  return readings;
}

// 事故前的旧分档规则（仅用于回归对照，不进生产代码）：
// 一千件以下固定抽 20；越过 1000 落到“大批量档”，比例反而降到 1.2%。
const legacySampleSize = (N) => (N <= 1000 ? 20 : Math.round(N * 0.012));

// ===========================================================================
// 一、连续抽检曲线：边界不再跳档，比例单调下降，下限由 AQL 定
// ===========================================================================

test('旧档锚点保留：N=1000 抽 20、比例 2%', () => {
  assert.equal(sampleSize(1000, { aqlPct: 1 }), 20);
  assert.equal(sampleRatio(1000, { aqlPct: 1 }), 0.02);
  assert.equal(samplePlan(1000, { aqlPct: 1 }).sampleSize, 20);
});

test('事故批 1050 走连续曲线：样本量 21，不再掉进低比例档', () => {
  const plan = samplePlan(1050, { aqlPct: 1 });
  assert.equal(plan.raw, 20.5);
  assert.equal(plan.sampleSize, 21); // 1050 × 0.01952… = 20.5，取整
  assert.ok(plan.sampleSize >= 20);
  assert.ok(sampleRatio(1050, { aqlPct: 1 }) < 0.02); // 比例确实随批量下降
});

test('边界无悬崖：1000→1001 样本数不下降，而旧分档在 1050 跌到 13', () => {
  assert.equal(legacySampleSize(1000), 20);
  assert.equal(legacySampleSize(1050), 13); // 旧规则的边界缺陷复现
  assert.ok(sampleSize(1001, { aqlPct: 1 }) >= sampleSize(1000, { aqlPct: 1 }));
  assert.ok(sampleSize(1050, { aqlPct: 1 }) > legacySampleSize(1050));
});

test('比例随批量单调不增，且始终不低于 AQL 定下的下限', () => {
  const Ns = [10, 50, 100, 200, 500, 999, 1000, 1001, 1050, 2000, 5000, 10000, 50000, 100000];
  let prevRatio = Infinity;
  for (const N of Ns) {
    const r = sampleRatio(N, { aqlPct: 1 });
    assert.ok(r <= prevRatio + 1e-12, `N=${N} ratio=${r} 比前一点高`);
    assert.ok(r >= aqlFloorRatio(1) - 1e-12);
    prevRatio = r;
  }
});

test('样本数随批量单调不减（连续取整不会反向跳变）', () => {
  const Ns = [1, 2, 5, 10, 50, 100, 500, 999, 1000, 1001, 1050, 2000, 5000, 10000];
  let prev = 0;
  for (const N of Ns) {
    const n = sampleSize(N, { aqlPct: 1 });
    assert.ok(n >= prev, `N=${N} n=${n} < 上一点 ${prev}`);
    assert.ok(n <= N, '抽检数不可能超过批量');
    prev = n;
  }
});

test('公式就是 抽检数 = 批量 × 比例 再取整', () => {
  for (const N of [37, 256, 1050, 4321]) {
    const r = sampleRatio(N, { aqlPct: 1.5 });
    assert.equal(sampleSize(N, { aqlPct: 1.5 }), Math.min(N, Math.max(1, Math.round(N * r))));
  }
});

test('AQL 越严下限越低；大批量比例收敛到 AQL 下限', () => {
  assert.equal(aqlFloorRatio(1), 0.01);
  assert.equal(aqlFloorRatio(2.5), 0.025);
  assert.ok(sampleRatio(100000, { aqlPct: 0.65 }) >= 0.0065 - 1e-12);
  assert.ok(Math.abs(sampleRatio(100000, { aqlPct: 2.5 }) - 0.025) < 1e-12);
  // AQL 高于旧锚点比例时，小批量端取 AQL 下限，曲线退化为常值仍单调
  assert.equal(sampleRatio(1050, { aqlPct: 2.5 }), 0.025);
});

test('护栏：事故边界点曲线值相对旧锚点 20 的误差不超过两成', () => {
  for (const N of [999, 1000, 1001, 1050, 1200]) {
    const n = sampleSize(N, { aqlPct: DEFAULT_AQL_PCT });
    const relErr = Math.abs(n - 20) / 20;
    assert.ok(relErr <= 0.2, `N=${N} n=${n} 相对 20 偏差 ${relErr}`);
  }
});

test('非法批量与 AQL 抛错而不是悄悄算错', () => {
  assert.throws(() => sampleSize(0), /正整数/);
  assert.throws(() => sampleSize(10.5), /正整数/);
  assert.throws(() => sampleRatio(1000, { aqlPct: -1 }), /非负/);
});

// ===========================================================================
// 二、二维判定表：批量 × AQL 查不合格数阈值，三个不合格必须拒收
// ===========================================================================

test('事故格查表：1050 件 × AQL1.0 → Ac=2 / Re=3', () => {
  const t = lookupAcceptance(1050, 1);
  assert.equal(t.ok, true);
  assert.equal(t.batchBand.min, 501);
  assert.equal(t.batchBand.max, 1200);
  assert.equal(t.ac, 2);
  assert.equal(t.re, 3);
  assert.equal(t.tableSampleN, 80);
});

test('核心回归：这批 3 个不合格，按数查表判整批拒收；2 个则接收', () => {
  assert.equal(judgeBatch({ batchSize: 1050, aqlPct: 1, defects: 3 }).decision, 'reject');
  assert.equal(judgeBatch({ batchSize: 1050, aqlPct: 1, defects: 2 }).decision, 'accept');
  const r = judgeBatch({ batchSize: 1050, aqlPct: 1, defects: 3 });
  assert.equal(r.rule, 'defect_count_2d_table');
});

test('旧的“单个样本/全部超限才拒收”思路会放过事故批', () => {
  // 朴素规则：只有被抽的每一件都不合格才整批拒收——21 件里 3 件不合格时结论是放行。
  const naiveAllFailReject = (defects, n) => defects === n;
  assert.equal(naiveAllFailReject(3, 21), false);
  // 新的按不合格数查表：同样的数据拒收。
  assert.equal(judgeBatch({ batchSize: 1050, aqlPct: 1, defects: 3 }).decision, 'reject');
});

test('两个维度都齐了才能判：缺批量或缺 AQL、AQL 不在合同列都拒绝判定', () => {
  assert.equal(lookupAcceptance(undefined, 1).ok, false);
  assert.equal(lookupAcceptance(1050, undefined).reason, 'aql_required');
  assert.equal(lookupAcceptance(1050, 999).reason, 'aql_not_in_table');
  assert.equal(judgeBatch({ batchSize: 1050 }).ok, false);
  const bad = judgeBatch({ batchSize: 1050, aqlPct: 1, defects: -1 });
  assert.equal(bad.ok, false);
});

test('AQL 维度改变结论：同批 2 个不合格，AQL1.0 接收、AQL0.65 拒收', () => {
  assert.equal(judgeBatch({ batchSize: 1050, aqlPct: 1.0, defects: 2 }).decision, 'accept');
  assert.equal(judgeBatch({ batchSize: 1050, aqlPct: 0.65, defects: 2 }).decision, 'reject');
});

test('批量维度改变结论：AQL1.0 下 2 个不合格，100 件档拒收、1050 档接收', () => {
  assert.equal(judgeBatch({ batchSize: 100, aqlPct: 1, defects: 2 }).decision, 'reject'); // 51-150 档 Ac=1
  assert.equal(judgeBatch({ batchSize: 1050, aqlPct: 1, defects: 2 }).decision, 'accept');  // 501-1200 档 Ac=2
});

test('判定表两个方向都单调：批量越大 Ac 不减、AQL 越松 Ac 不减，且 Re=Ac+1', () => {
  for (const a of ACCEPTANCE_AQLS) {
    let prevAc = -1;
    for (const row of ACCEPTANCE_TABLE) {
      const [ac, re] = row.cells[String(a)];
      assert.ok(ac >= prevAc, `AQL=${a} 批量档 ${row.min} 的 Ac 回退`);
      assert.equal(re, ac + 1);
      prevAc = ac;
    }
  }
  for (const row of ACCEPTANCE_TABLE) {
    let prevAc = -1;
    for (const a of ACCEPTANCE_AQLS) {
      const [ac] = row.cells[String(a)];
      assert.ok(ac >= prevAc, `批量档 ${row.min} 的 AQL=${a} Ac 回退`);
      prevAc = ac;
    }
  }
});

test('按规格限数不合格：边界值算合格，越界才算', () => {
  const readings = [
    { sampleId: 'a', value: 10.1 },
    { sampleId: 'b', value: 9.9 },
    { sampleId: 'c', value: 10.1001 },
    { sampleId: 'd', value: 9.8999 },
    { sampleId: 'e', value: 10.0 },
  ];
  const r = countDefectives(readings, SPEC);
  assert.equal(r.defects, 2);
  assert.deepEqual(r.defectiveIds, ['c', 'd']);
});

test('确定性：同一批数据判两次结论完全一致', () => {
  const args = { batchSize: 1050, aqlPct: 1, defects: 3 };
  assert.deepEqual(judgeBatch(args), judgeBatch({ ...args }));
  const run = () => evaluateInspection({
    batchSize: 1050, aqlPct: 1, spec: SPEC, readings: incidentReadings(), gauges: [gOk],
  });
  assert.deepEqual(run(), run());
});

// ===========================================================================
// 三、量具校准：编号留痕、周期定有效期、过期数据不能放行
// ===========================================================================

test('有效期终点 = 校准日期 + 校准周期；端点闭区间，过 1ms 过期', () => {
  const g = createGauge({ id: 'G1', calibratedAt: T0, cycleDays: 30 });
  assert.equal(g.validUntil, T0 + 30 * DAY_MS);
  assert.equal(gaugeStatus(g, T0).valid, true);
  assert.equal(gaugeStatus(g, g.validUntil).valid, true);
  assert.equal(gaugeStatus(g, g.validUntil + 1).reason, 'calibration_expired');
});

test('护栏：有效期时长相对校准周期的误差为 0（远小于两成）', () => {
  const g = createGauge({ id: 'G365', calibratedAt: T0, cycleDays: 365 });
  const period = g.validUntil - g.calibratedAt;
  const relErr = Math.abs(period - 365 * DAY_MS) / (365 * DAY_MS);
  assert.equal(relErr, 0);
  assert.ok(relErr <= 0.2);
  const g30 = createGauge({ id: 'G30', calibratedAt: T0, cycleDays: 30 });
  assert.equal(g30.validUntil - g30.calibratedAt, 30 * DAY_MS);
});

test('量具登记参数非法直接报错', () => {
  assert.throws(() => createGauge({ calibratedAt: T0, cycleDays: 30 }), /编号/);
  assert.throws(() => createGauge({ id: 'G', calibratedAt: T0, cycleDays: 0 }), /周期/);
});

test('validateGauges：全部有效通过；过期量具逐条报出样本与编号', () => {
  const readings = incidentReadings({ badGauge: 'G-OLD' });
  const r = validateGauges(readings, [gOk, gOld]);
  assert.equal(r.ok, false);
  assert.equal(r.violations.length, 3);
  assert.ok(r.violations.every((v) => v.reason === 'calibration_expired' && v.gaugeId === 'G-OLD'));
  assert.deepEqual(r.violations.map((v) => v.sampleId), ['S03', 'S10', 'S18']);
});

test('未登记量具编号也判无效，防止漏记量具', () => {
  const r = validateGauges([{ sampleId: 'X1', gaugeId: 'G-WHO', measuredAt: T_MEASURE }], [gOk]);
  assert.equal(r.ok, false);
  assert.equal(r.violations[0].reason, 'gauge_not_registered');
});

test('端到端闸门：含过期量具读数时裁决 blocked，绝不给出接收/拒收放行结论', () => {
  const blocked = evaluateInspection({
    batchSize: 1050, aqlPct: 1, spec: SPEC,
    readings: incidentReadings({ badGauge: 'G-OLD' }), gauges: [gOk, gOld],
  });
  assert.equal(blocked.ok, true);
  assert.equal(blocked.verdict.decision, 'blocked');
  assert.equal(blocked.verdict.reason, 'calibration_invalid');
  assert.equal(blocked.verdict.violations.length, 3);

  // 只有一件好读数挂了过期量具，同样阻断。
  const oneBad = incidentReadings();
  oneBad[0] = { ...oneBad[0], gaugeId: 'G-OLD' };
  const b2 = evaluateInspection({
    batchSize: 1050, aqlPct: 1, spec: SPEC, readings: oneBad, gauges: [gOk, gOld],
  });
  assert.equal(b2.verdict.decision, 'blocked');
  assert.equal(b2.verdict.violations.length, 1);

  // 全部量具在有效期内：3 个不合格正常走到拒收。
  const ok = evaluateInspection({
    batchSize: 1050, aqlPct: 1, spec: SPEC, readings: incidentReadings(), gauges: [gOk],
  });
  assert.equal(ok.verdict.decision, 'reject');
  assert.equal(ok.verdict.defects, 3);
});

// ===========================================================================
// 四、手工录入量程校验：超量程当场拒绝，挡住小数点错位
// ===========================================================================

test('正常读数按量具量程通过', () => {
  const r = enterReading({ sampleId: 'a', value: 12.34, gaugeId: 'G-OK' }, { gauge: gOk });
  assert.equal(r.ok, true);
  assert.equal(r.reading.value, 12.34);
});

test('小数点错一位导致的 123.4 / 1234 超出 0~100 量程，当场拒绝', () => {
  assert.equal(enterReading({ sampleId: 'd1', value: 123.4 }, { gauge: gOk }).reason, 'out_of_range');
  const r2 = enterReading({ sampleId: 'd2', value: 1234, gaugeId: 'G-OK' }, { gauge: gOk });
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'out_of_range');
  assert.deepEqual(r2.range, [0, 100]);
});

test('低于量程下限、负数、非数字都被拒', () => {
  assert.equal(enterReading({ value: -1 }, { gauge: gOk }).reason, 'out_of_range');
  assert.equal(enterReading({ value: '10.0' }, { gauge: gOk }).reason, 'value_not_number');
  assert.equal(enterReading(null).ok, false);
});

test('ingestReadings 分批：合法入库、越界进 rejected', () => {
  const r = ingestReadings([
    { sampleId: 'ok', value: 10.0, gaugeId: 'G-OK', measuredAt: T_MEASURE },
    { sampleId: 'bad', value: 9999, gaugeId: 'G-OK', measuredAt: T_MEASURE },
  ], [gOk]);
  assert.equal(r.ok, false);
  assert.equal(r.accepted.length, 1);
  assert.equal(r.rejected.length, 1);
  assert.equal(r.rejected[0].sampleId, 'bad');
});

// ===========================================================================
// 五、确定性抽样与复检：种子可复现，复检重新抽样
// ===========================================================================

test('同一种子抽出同样的索引，种子被散列成确定数字', () => {
  assert.equal(hashSeed('RE-2026-001'), hashSeed('RE-2026-001'));
  assert.equal(hashSeed(42), 42 >>> 0);
  const a = drawSample({ batchSize: 1050, sampleSize: 21, seed: 'RE-1' });
  const b = drawSample({ batchSize: 1050, sampleSize: 21, seed: 'RE-1' });
  assert.deepEqual(a.indices, b.indices);
  assert.equal(a.seed, hashSeed('RE-1'));
});

test('样本索引无重复、数量正确、都在批量范围内', () => {
  const d = drawSample({ batchSize: 1050, sampleSize: 21, seed: 42 });
  assert.equal(d.indices.length, 21);
  assert.equal(new Set(d.indices).size, 21);
  assert.ok(d.indices.every((i) => Number.isInteger(i) && i >= 0 && i < 1050));
  // 返回排序后的稳定顺序，便于落库比对
  assert.deepEqual(d.indices, [...d.indices].sort((x, y) => x - y));
});

test('不同种子得到不同抽样；mulberry32 序列可复现', () => {
  const a = drawSample({ batchSize: 1050, sampleSize: 21, seed: 1 });
  const b = drawSample({ batchSize: 1050, sampleSize: 21, seed: 2 });
  assert.notDeepEqual(a.indices, b.indices);
  const r1 = mulberry32(7); const r2 = mulberry32(7);
  assert.deepEqual([r1(), r1(), r1()], [r2(), r2(), r2()]);
});

test('复检方案用新种子重新抽样并记录种子，同参数可复现', () => {
  const first = drawSample({ batchSize: 1050, sampleSize: 21, seed: 'FIRST' });
  const re = planReinspection({ batchSize: 1050, aqlPct: 1, seed: 'RE-2026-001' });
  assert.equal(re.kind, 'reinspection');
  assert.equal(re.resampled, true);
  assert.equal(re.sampleSize, 21);
  assert.equal(typeof re.seed, 'number');
  assert.notEqual(re.seed, first.seed);
  assert.notDeepEqual(re.sampleIndices, first.indices);
  const reAgain = planReinspection({ batchSize: 1050, aqlPct: 1, seed: 'RE-2026-001' });
  assert.deepEqual(reAgain.sampleIndices, re.sampleIndices);
});

// ===========================================================================
// 六、检测库持久化判定结果，报告引用存储结果；首检/复检模板分开
// ===========================================================================

test('入库时一并带上判定结果，报告直接引用这份结果且两次导出一致', () => {
  const db = createQualityDb({ now: () => T_MEASURE });
  const saved = db.submit({
    batchId: 'B-1050', batchSize: 1050, aqlPct: 1, spec: SPEC,
    entries: incidentReadings(), gauges: [gOk], kind: 'first',
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.record.verdict.decision, 'reject');
  assert.equal(saved.record.verdict.defects, 3);
  assert.equal(saved.record.curveSampleSize, 21);

  const r1 = db.exportReport(saved.id);
  const r2 = db.exportReport(saved.id);
  assert.equal(r1.ok, true);
  assert.equal(r1.report.fields.decision, 'reject');
  assert.equal(r1.report.verdict, saved.record.verdict); // 引用同一存储裁决，不重判
  assert.deepEqual(r1.report, r2.report);
  assert.match(db.reportText(saved.id).text, /整批拒收/);
  assert.match(db.reportText(saved.id).text, /Ac=2 Re=3/);
  assert.match(db.reportText(saved.id).text, /stored_record/);
});

test('同一批数据走入库判定两次，结论完全一致（确定性护栏）', () => {
  const db = createQualityDb({ now: () => T_MEASURE });
  const payload = {
    batchId: 'B-DUP', batchSize: 1050, aqlPct: 1, spec: SPEC,
    entries: incidentReadings(), gauges: [gOk], kind: 'first',
  };
  const a = db.submit(payload);
  const b = db.submit({ ...payload, entries: incidentReadings() });
  assert.equal(a.ok && b.ok, true);
  assert.deepEqual(a.record.verdict, b.record.verdict);
  assert.equal(a.record.verdict.decision, b.record.verdict.decision);
  assert.equal(db.size, 2);
});

test('越界录入在入库边界当场拒绝且不写库', () => {
  const db = createQualityDb();
  const res = db.submit({
    batchSize: 100, aqlPct: 1, spec: SPEC, gauges: [gOk],
    entries: [{ sampleId: 'X', value: 1234, gaugeId: 'G-OK', measuredAt: T_MEASURE }],
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'entry_out_of_range');
  assert.equal(res.rejected[0].reason, 'out_of_range');
  assert.equal(db.size, 0);
  assert.equal(db.exportReport('QI-9999').reason, 'not_found');
});

test('复检记录用复检模板：带种子、原报告号、复检单号；复用首检模板被拒', () => {
  const db = createQualityDb({ now: () => T_MEASURE });
  const first = db.submit({
    batchId: 'B-1050', batchSize: 1050, aqlPct: 1, spec: SPEC,
    entries: incidentReadings(), gauges: [gOk],
  });
  const plan = planReinspection({ batchSize: 1050, aqlPct: 1, seed: 'RE-2026-001' });
  // 对新抽中的 21 个单元重新测量（读数全部合格），而不是复用首次样本读数。
  const reEntries = plan.sampleIndices.map((unitIdx, i) => ({
    sampleId: `RU-${i + 1}`,
    value: 10 + (i % 3) * 0.005,
    gaugeId: 'G-OK',
    measuredAt: T_MEASURE + DAY_MS,
  }));
  const re = db.submit({
    batchId: 'B-1050', batchSize: 1050, aqlPct: 1, spec: SPEC,
    entries: reEntries, gauges: [gOk], kind: 'reinspection',
    seed: plan.seed, sampleIndices: plan.sampleIndices,
    originalReportNo: first.record.reportNo, reinspectionNo: 'RE-RPT-001',
  });
  assert.equal(re.ok, true);
  assert.equal(re.record.kind, 'reinspection');
  assert.equal(re.record.seed, plan.seed);
  assert.equal(re.record.verdict.decision, 'accept');

  const report = db.exportReport(re.id);
  assert.equal(report.ok, true);
  assert.equal(report.report.template, 'reinspection');
  assert.equal(report.report.fields.seed, plan.seed);
  assert.equal(report.report.fields.originalReportNo, first.record.reportNo);
  assert.equal(report.report.fields.reinspectionNo, 'RE-RPT-001');
  assert.equal(report.report.fields.resampled, true);
  assert.match(db.reportText(re.id).text, /重新抽样种子/);

  // 旧 bug：复检导出复用第一次模板，字段对不上——现在显式拦截。
  const mismatch = db.exportReport(re.id, { template: 'first' });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.reason, 'template_kind_mismatch');
  const firstMismatch = db.exportReport(first.id, { template: 'reinspection' });
  assert.equal(firstMismatch.reason, 'template_kind_mismatch');
});

test('过期量具数据入库后裁决为 blocked，报告如实写不予放行', () => {
  const db = createQualityDb({ now: () => T_MEASURE });
  const saved = db.submit({
    batchId: 'B-BAD-CAL', batchSize: 1050, aqlPct: 1, spec: SPEC,
    entries: incidentReadings({ badGauge: 'G-OLD' }), gauges: [gOk, gOld],
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.record.verdict.decision, 'blocked');
  const report = db.exportReport(saved.id);
  assert.equal(report.report.fields.decision, 'blocked');
  assert.equal(report.report.fields.calibrationOk, false);
  assert.match(db.reportText(saved.id).text, /不予放行/);
  // 报告引用的仍是库里那份 blocked 结果
  assert.equal(report.report.verdict, saved.record.verdict);
});

test('renderReport 对未知模板与缺字段有明确错误；文本报告可渲染', () => {
  assert.equal(renderReport({ kind: 'first' }, { template: 'whatever' }).reason, 'unknown_template');
  const r = renderReport({ kind: 'first', verdict: { decision: 'accept' }, reportNo: 'R1' });
  // 缺大批字段时 fields_missing（记录不是完整入库记录）
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'fields_missing');
  const text = renderReportText({
    title: '首批检验报告',
    fields: {
      reportNo: 'R1', batchId: 'B1', kind: 'first', batchSize: 1050, aqlPct: 1,
      curveSampleSize: 21, sampleSize: 21, decision: 'accept', defects: 0, ac: 2, re: 3,
      gaugeIds: ['G-OK'], calibrationOk: true, verdictSource: 'stored_record', issuedAt: T_MEASURE,
    },
    verdict: { decision: 'accept' },
  });
  assert.match(text, /首批检验报告/);
  assert.match(text, /接收放行/);
});

// ===========================================================================
// 七、按表判定 vs SPC：各算实施成本与漏检率，按两个指标挑一条
// ===========================================================================

test('对照测算：两条路都给出成本、漏检率与首年总代价，且默认选按表判定', () => {
  const cmp = compareStrategies();
  for (const route of ['table', 'spc']) {
    const r = cmp[route];
    assert.ok(r.implementationCost > 0);
    assert.ok(r.annualOperatingCost > 0);
    assert.ok(r.missRate >= 0 && r.missRate <= 1);
    assert.ok(r.firstYearTotal === r.implementationCost + r.annualOperatingCost + r.expectedEscapeLoss);
  }
  assert.equal(cmp.chosen, 'table');
  assert.equal(chooseStrategy(cmp), 'table');
  assert.ok(cmp.table.firstYearTotal < cmp.spc.firstYearTotal);
  // 事故类坏批区间上，按表计划（80 件、Ac2/Re3）漏检约 2.7%，SPC p 图约 3.4%
  assert.equal(cmp.table.escapes, 107);
  assert.equal(cmp.spc.escapes, 137);
  assert.ok(cmp.table.missRate < 0.05);
  assert.ok(cmp.spc.missRate < 0.05);
  // 实施成本差距明确：SPC 要建控制图体系与培训，人天 20 vs 3
  assert.ok(cmp.spc.implementationCost > cmp.table.implementationCost * 5);
});

test('对照测算确定性：同参数两次结果完全一致（固定种子），换种子结果变化', () => {
  const a = compareStrategies();
  const b = compareStrategies();
  assert.deepEqual(a, b);
  const c = compareStrategies({ seed: 7, runs: 1000 });
  const d = compareStrategies({ seed: 7, runs: 1000 });
  assert.deepEqual(c, d);
  const e = compareStrategies({ seed: 9, runs: 1000 });
  assert.notDeepEqual(c.table.missRate, e.table.missRate);
});

test('漏检率随坏批严重度上升而下降：严重偏移下两条路都几乎不漏', () => {
  const mild = compareStrategies({ runs: 2000, seed: 1, badRateRange: [0.02, 0.12] });
  const severe = compareStrategies({ runs: 2000, seed: 1, badRateRange: [0.08, 0.25] });
  assert.ok(severe.table.missRate < mild.table.missRate);
  assert.ok(severe.spc.missRate < mild.spc.missRate);
  assert.ok(severe.table.missRate < 0.02);
});
