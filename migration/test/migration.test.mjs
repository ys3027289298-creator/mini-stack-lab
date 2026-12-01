import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  WRITE_ORDER, dualWrite, readCompat, segmentSize,
  createSegmentPlanner, backfill, retentionWindow, canDropOld,
} from '../src/migration.mjs';

test('双写默认先旧后新', async () => {
  const calls = [];
  await dualWrite({ n: 1 }, { writeOld: async () => calls.push('old'), writeNew: async () => calls.push('new') });
  assert.deepEqual(calls, ['old', 'new']);
});
test('双写可以显式先新后旧', async () => {
  const calls = [];
  await dualWrite({ n: 1 }, {
    order: WRITE_ORDER.NEW_FIRST,
    writeOld: async () => calls.push('old'), writeNew: async () => calls.push('new'),
  });
  assert.deepEqual(calls, ['new', 'old']);
});
test('双写等待两次写完才返回', async () => {
  let old = 0, neu = 0;
  await dualWrite({ n: 1 }, { writeOld: async () => { old = 1; }, writeNew: async () => { neu = 1; } });
  assert.equal(old, 1);
  assert.equal(neu, 1);
});
test('读优先新字段', () => {
  const r = readCompat({ old: 'a', new: 'b' });
  assert.equal(r.value, 'b');
  assert.equal(r.from, 'new');
});
test('新字段为空回退旧字段', () => {
  const r = readCompat({ old: 'a', new: null });
  assert.equal(r.value, 'a');
  assert.equal(r.from, 'old');
});
test('0、false、空串不算空，不回退', () => {
  for (const v of [0, false, '']) {
    const r = readCompat({ old: 'a', new: v });
    assert.equal(r.value, v);
    assert.equal(r.from, 'new');
  }
});
test('两边都空返回 none', () => {
  assert.equal(readCompat({}).from, 'none');
});
test('迁移前写的旧值回退不需要修复', () => {
  const r = readCompat({ old: 'a', oldAt: 100 }, { since: 500 });
  assert.equal(r.value, 'a');
  assert.equal(r.needsRepair, false);
});
test('迁移后只落了旧字段的新写入需要修复', () => {
  const r = readCompat({ old: 'a', oldAt: 600 }, { since: 500 });
  assert.equal(r.value, 'a');
  assert.equal(r.needsRepair, true);
});
test('有旧字段但没有时间戳时不误判为需修复', () => {
  assert.equal(readCompat({ old: 'a' }, { since: 500 }).needsRepair, false);
});
test('新字段有值时即使旧值更新也不需要修复', () => {
  assert.equal(readCompat({ new: 'b', old: 'a', oldAt: 600 }, { since: 500 }).needsRepair, false);
});

test('分段大小由锁等待除以单行耗时定出', () => {
  assert.equal(segmentSize({ lockWaitMs: 100, perRowMs: 2 }), 50);
});
test('分段大小有上限', () => {
  assert.equal(segmentSize({ lockWaitMs: 100, perRowMs: 2, max: 10 }), 10);
});
test('分段大小至少为 1', () => {
  assert.equal(segmentSize({ lockWaitMs: 1, perRowMs: 100 }), 1);
});
test('非法参数退回 1', () => {
  assert.equal(segmentSize({ lockWaitMs: 0, perRowMs: 1 }), 1);
  assert.equal(segmentSize({ lockWaitMs: 10, perRowMs: 0 }), 1);
});

const rows = (list) => list.map((id) => ({ id }));
test('主键区间分段覆盖全部行且半开边界', () => {
  const planner = createSegmentPlanner({ size: 2 });
  const data = rows([5, 1, 3, 2, 4]);
  const segs = planner.plan(data);
  assert.equal(segs.length, 3);
  assert.deepEqual(segs[0], { from: null, to: 3 });
  assert.deepEqual(segs[1], { from: 3, to: 5 });
  assert.deepEqual(segs[2], { from: 5, to: null });
});
test('每段行数不超过分段大小', () => {
  const planner = createSegmentPlanner({ size: 2 });
  for (const s of planner.plan(rows([5, 1, 3, 2, 4]))) assert.ok(planner.rowsOf(s, rows([5, 1, 3, 2, 4])).length <= 2);
});
test('向上新插入的主键落进末段，已有行各自只落一段', () => {
  const planner = createSegmentPlanner({ size: 2 });
  const segs = planner.plan(rows([1, 2, 3, 4]));
  // 单调主键在回填进行中只会向上长，落进开放的末段
  assert.ok(planner.contains(segs.at(-1), { id: 5 }));
  assert.ok(planner.contains(segs.at(-1), { id: 6 }));
  for (const id of [1, 2, 3, 4]) {
    assert.equal(segs.filter((s) => planner.contains(s, { id })).length, 1);
  }
});
test('没有单调主键时按创建时间分段', () => {
  const data = [{ id: 'a', at: 10 }, { id: 'b', at: 20 }, { id: 'c', at: 20 }, { id: 'd', at: 30 }];
  const planner = createSegmentPlanner({ by: 'time', size: 2, timeKey: 'at' });
  const segs = planner.plan(data);
  assert.equal(segs.length, 2);
  // 边界落在同一时间戳中间，用 id 定序拆开，不丢记录
  assert.deepEqual(segs[0], { from: null, to: [20, 'c'] });
  assert.deepEqual(segs[1], { from: [20, 'c'], to: null });
  for (const r of data) assert.equal(segs.filter((s) => planner.contains(s, r)).length, 1);
});
test('同一时间戳的记录不会被重复计入两段', () => {
  const data = [{ id: 'a', at: 10 }, { id: 'b', at: 10 }, { id: 'c', at: 10 }];
  const planner = createSegmentPlanner({ by: 'time', size: 1 });
  const segs = planner.plan(data);
  for (const r of data) assert.equal(segs.filter((s) => planner.contains(s, r)).length, 1);
});
test('空表无分段', () => {
  assert.deepEqual(createSegmentPlanner().plan([]), []);
});

test('回填逐段提交', async () => {
  const planner = createSegmentPlanner({ size: 1 });
  const data = rows([1, 2, 3]);
  const seen = [];
  const r = await backfill({ planner, rows: data, applySegment: async (segRows) => seen.push(segRows) });
  assert.equal(r.ok, true);
  assert.equal(seen.length, 3);
  assert.equal(r.applied.length, 3);
});
test('冲突段整体重试，不重试数据错误', async () => {
  const planner = createSegmentPlanner({ size: 1 });
  const data = rows([1, 2]);
  let calls = 0;
  const r = await backfill({
    planner, rows: data, retries: 1,
    applySegment: async (segRows) => { calls++; if (segRows[0].id === 2 && calls === 2) return { conflict: true }; },
  });
  // 第一段 1 次；第二段撞冲突 1 次后重试成功 1 次
  assert.equal(r.attempts, 3);
  assert.equal(r.ok, true);
});
test('重试耗尽记为失败段并继续', async () => {
  const planner = createSegmentPlanner({ size: 1 });
  const data = rows([1, 2]);
  const r = await backfill({
    planner, rows: data, retries: 1,
    applySegment: async (segRows) => { if (segRows[0].id === 1) return { conflict: true }; },
  });
  assert.equal(r.ok, false);
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].seg.to, 2);
  assert.equal(r.applied.length, 1);
});
test('回填幂等：同一批数据跑两次结果相同', async () => {
  const planner = createSegmentPlanner({ size: 2 });
  const data = rows([1, 2, 3, 4, 5]);
  const run = async () => {
    const out = [];
    const r = await backfill({
      planner, rows: data,
      applySegment: async (segRows) => segRows.forEach((x) => out.push(x.id)),
    });
    return [...out].sort((a, b) => a - b);
  };
  assert.deepEqual(await run(), await run());
});
test('回填顺序改变不影响覆盖集合', async () => {
  const planner = createSegmentPlanner({ size: 2 });
  const data = rows([1, 2, 3, 4]);
  const cover = async (segs) => {
    const out = [];
    await backfill({ planner, rows: data, plan: segs, applySegment: async (segRows) => segRows.forEach((x) => out.push(x.id)) });
    return out.sort((a, b) => a - b);
  };
  const segs = planner.plan(data);
  assert.deepEqual(await cover([...segs].reverse()), await cover(segs));
});

test('回滚窗口结束前不能删旧字段', () => {
  const since = 1000;
  const w = retentionWindow({ since, rollbackHours: 2 });
  assert.equal(w.until, since + 2 * 3600_000);
  assert.equal(canDropOld({ since, rollbackHours: 2, now: w.until - 1 }), false);
  assert.equal(canDropOld({ since, rollbackHours: 2, now: w.until }), true);
});
test('窗口时长随回滚窗口变化', () => {
  const a = retentionWindow({ since: 0, rollbackHours: 1 });
  const b = retentionWindow({ since: 0, rollbackHours: 48 });
  assert.ok(b.until > a.until);
});
