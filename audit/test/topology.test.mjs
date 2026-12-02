
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareTopologies, baselineEstimates, TOPOLOGIES } from '../src/topology.mjs';

test('两方案各算改造成本与查询耗时，按两项排序给出选择', () => {
  const result = compareTopologies(baselineEstimates(24));
  assert.equal(result.ranking.length, 2);
  assert.ok([TOPOLOGIES.CENTRAL, TOPOLOGIES.PER_SERVICE].includes(result.choice));
  assert.equal(result.ranking[0].score, Math.min(...result.ranking.map((r) => r.score)));
});

test('服务少时自写式成本占优；服务多时集中式查询耗时反超致总分反超', () => {
  const small = compareTopologies(baselineEstimates(4));
  const large = compareTopologies(baselineEstimates(24));
  // 4 个服务：自写式 3.2 人日 vs 集中式 31 人日，自写式胜
  assert.equal(small.choice, TOPOLOGIES.PER_SERVICE);
  // 24 个服务：自写式跨 24 表扇出查询 920ms，集中式 120ms，查询权重等权下集中式反超
  assert.equal(large.choice, TOPOLOGIES.CENTRAL);
});

test('调权重：只看改造成本时自写式胜，只看查询耗时时集中式胜', () => {
  const opts = baselineEstimates(24);
  const costOnly = compareTopologies(opts, { weights: { retrofitCost: 1, queryLatencyMs: 0 } });
  const latencyOnly = compareTopologies(opts, { weights: { retrofitCost: 0, queryLatencyMs: 1 } });
  assert.equal(costOnly.choice, TOPOLOGIES.PER_SERVICE);
  assert.equal(latencyOnly.choice, TOPOLOGIES.CENTRAL);
});

test('基准估算含两项硬指标且为正数', () => {
  for (const v of Object.values(baselineEstimates())) {
    assert.ok(v.retrofitCost > 0);
    assert.ok(v.queryLatencyMs > 0);
  }
});
