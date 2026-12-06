
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  clamp01, historyFactor, categoryFactor, priceFactor, riskScore,
  fixedSampleRate, riskSampleRate, shouldSample, prioritize, planSlots,
  mulberry32, simulateCoverage, comparePolicies, DEFAULT_CATEGORY_RISK,
} from '../src/risksampling.mjs';

const high = { id: 'h', violations: 6, category: '化妆品', price: 180, referencePrice: 100 };
const mid = { id: 'm', violations: 2, category: '服装', price: 130, referencePrice: 100 };
const low = { id: 'l', violations: 0, category: '图书', price: 100, referencePrice: 100 };

test('clamp01 截断到 [0,1]', () => {
  assert.equal(clamp01(-3), 0);
  assert.equal(clamp01(1.4), 1);
  assert.equal(clamp01(0.5), 0.5);
  assert.equal(clamp01('x'), 0);
});

test('违规历史因子饱和：5 次封顶', () => {
  assert.equal(historyFactor(0), 0);
  assert.equal(historyFactor(2), 0.4);
  assert.equal(historyFactor(5), 1);
  assert.equal(historyFactor(99), 1);
});

test('类目因子查表，未知类目走保守默认', () => {
  assert.equal(categoryFactor('食品'), DEFAULT_CATEGORY_RISK.食品);
  assert.equal(categoryFactor('不存在的类目'), 0.4);
  assert.equal(categoryFactor('定制', { table: { 定制: 1 }, unknown: 0.1 }), 1);
});

test('价格偏离因子：无参考价为 0，偏离 50% 封顶', () => {
  assert.equal(priceFactor(100, 100), 0);
  assert.equal(priceFactor(130, 100), 0.6); // 偏离 30% / 饱和阈值 50%
  assert.equal(priceFactor(150, 100), 1);
  assert.equal(priceFactor(200, 100), 1);
  assert.equal(priceFactor(100, 0), 0);
  assert.equal(priceFactor(undefined, 100), 0);
});

test('三项加权评分：高风险商家显著高于新/低风险商家', () => {
  assert.ok(riskScore(high) > 0.9);
  assert.ok(riskScore(mid) > 0.4 && riskScore(mid) < 0.5);
  assert.ok(riskScore(low) < 0.1);
  assert.ok(riskScore(high) > riskScore(mid) > riskScore(low));
});

test('风险分随任一因子单调上升', () => {
  const base = { id: 'x', violations: 0, category: '图书', price: 100, referencePrice: 100 };
  const moreHistory = { ...base, violations: 4 };
  const riskierCategory = { ...base, category: '保健食品' };
  const biggerDeviation = { ...base, price: 160, referencePrice: 100 };
  assert.ok(riskScore(moreHistory) > riskScore(base));
  assert.ok(riskScore(riskierCategory) > riskScore(base));
  assert.ok(riskScore(biggerDeviation) > riskScore(base));
});

test('权重可配置且按总和归一；权重全为 0 得 0 分', () => {
  const m = { violations: 5, category: '图书', price: 1, referencePrice: 1 };
  assert.equal(riskScore(m, { weights: { history: 1, category: 0, price: 0 } }), 1);
  assert.equal(riskScore(m, { weights: { history: 0, category: 1, price: 0 } }), DEFAULT_CATEGORY_RISK.图书);
  assert.equal(riskScore(m, { weights: { history: 0, category: 0, price: 0 } }), 0);
  // 等比放大权重不改变分数
  const s1 = riskScore(high, { weights: { history: 1, category: 1, price: 1 } });
  const s2 = riskScore(high, { weights: { history: 2, category: 2, price: 2 } });
  assert.equal(s1, s2);
});

test('固定比例所有商家相同；风险抽样率随分数递增且封顶', () => {
  assert.equal(fixedSampleRate(0.1), 0.1);
  assert.equal(riskSampleRate(0), 0.05);
  assert.equal(riskSampleRate(1), 0.55);
  assert.equal(riskSampleRate(0.5), 0.3);
  assert.equal(riskSampleRate(2), 0.55); // 分数先截断到 1，默认上限 55%
  assert.equal(riskSampleRate(1, { base: 0, boost: 1 }), 1); // 策略可配成满分全抽
  assert.equal(riskSampleRate(1, { base: 0.8, boost: 0.5 }), 1); // 结果封顶 1
  assert.ok(riskSampleRate(riskScore(high)) > 0.5);
  assert.ok(riskSampleRate(riskScore(low)) < 0.1);
});

test('shouldSample 用注入 rng 做确定性判定', () => {
  assert.equal(shouldSample(low, {}, () => 0.5).sampled, false); // 低风险率约 0.08
  assert.equal(shouldSample(high, {}, () => 0.01).sampled, true); // 高风险率约 0.51
  const fixed = shouldSample(high, { fixed: true, rate: 0.2 }, () => 0.15);
  assert.equal(fixed.sampled, true);
  assert.equal(fixed.rate, 0.2);
});

test('prioritize 按风险分降序，同分按 id 稳定', () => {
  const ordered = prioritize([low, high, mid, { id: 'a', violations: 0, category: '图书', price: 100, referencePrice: 100 }, { id: 'b', violations: 0, category: '图书', price: 100, referencePrice: 100 }]);
  assert.deepEqual(ordered.map((m) => m.id), ['h', 'm', 'a', 'b', 'l']);
});

test('planSlots 配额之和恰为目标，且高风险拿到更多名额', () => {
  const plan = planSlots([high, mid, low], 3);
  const byId = Object.fromEntries(plan.map((p) => [p.id, p.quota]));
  assert.equal(plan.reduce((s, p) => s + p.quota, 0), 3);
  assert.deepEqual(byId, { h: 2, m: 1, l: 0 });
});

test('planSlots 大配额下最大余数法分配精确', () => {
  const plan = planSlots([high, mid, low], 9);
  const byId = Object.fromEntries(plan.map((p) => [p.id, p.quota]));
  assert.deepEqual(byId, { h: 5, m: 3, l: 1 });
  assert.equal(plan.reduce((s, p) => s + p.quota, 0), 9);
});

test('planSlots 边界输入', () => {
  assert.deepEqual(planSlots([], 5), []);
  assert.deepEqual(planSlots([high], 0), []);
  const one = planSlots([high], 7);
  assert.equal(one[0].quota, 7);
});

test('mulberry32 同种子同序列、不同种子不同序列', () => {
  const r1 = mulberry32(42);
  const r2 = mulberry32(42);
  assert.equal(r1(), r2());
  assert.notEqual(mulberry32(1)(), mulberry32(2)());
  const r = mulberry32(7);
  for (let i = 0; i < 100; i++) {
    const x = r();
    assert.ok(x >= 0 && x < 1);
  }
});

test('simulateCoverage 经验覆盖率贴近抽样率', () => {
  const rows = simulateCoverage([high, low], (m) => (m.id === 'h' ? 0.5 : 0.05), { trials: 4000, rng: mulberry32(99) });
  const hCov = rows.find((r) => r.id === 'h').coverage;
  const lCov = rows.find((r) => r.id === 'l').coverage;
  assert.ok(Math.abs(hCov - 0.5) < 0.03);
  assert.ok(Math.abs(lCov - 0.05) < 0.02);
});

test('策略对比：风险加权让高风险商家覆盖率显著高于固定比例', () => {
  const report = comparePolicies([high, mid, low], { trials: 3000 });
  assert.deepEqual(report.highRiskIds, ['h']);
  assert.ok(report.fixed.highRiskCoverage < 0.2);
  assert.ok(report.risk.highRiskCoverage > 0.4);
  assert.ok(report.uplift > 0.25);
  assert.ok(report.risk.highRiskCoverage > report.fixed.highRiskCoverage);
});

test('新商家无违规历史但类目高危/价格异常时仍会被提高抽样（不按资历一刀切）', () => {
  const newMerchant = { id: 'newbie', violations: 0, category: '保健食品', price: 999, referencePrice: 100 };
  const score = riskScore(newMerchant);
  assert.ok(score > riskScore(low)); // 没有违规历史，但类目与价格把风险分顶起来
  assert.ok(riskSampleRate(score) > 0.3); // 显著高于固定 10%
  const riskRows = simulateCoverage([newMerchant], (m) => riskSampleRate(riskScore(m)), { trials: 3000, rng: mulberry32(5) });
  const fixedRows = simulateCoverage([newMerchant], () => 0.1, { trials: 3000, rng: mulberry32(5) });
  assert.ok(riskRows[0].coverage > 0.3);
  assert.ok(Math.abs(fixedRows[0].coverage - 0.1) < 0.03);
  assert.ok(riskRows[0].coverage > fixedRows[0].coverage + 0.2);
});
