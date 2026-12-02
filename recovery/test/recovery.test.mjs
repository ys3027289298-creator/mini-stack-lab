
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createJournal, recover } from '../src/recovery.mjs';

test('记录与计数', () => {
  const j = createJournal();
  j.record({ id: 'a' });
  assert.equal(j.size(), 1);
});
test('同 id 重复记录被识别', () => {
  const j = createJournal();
  j.record({ id: 'a' });
  assert.equal(j.record({ id: 'a' }).dup, true);
  assert.equal(j.size(), 1);
});
test('无 id 的记录不去重', () => {
  const j = createJournal();
  j.record({ x: 1 }); j.record({ x: 1 });
  assert.equal(j.size(), 2);
});
test('回滚撤销记录', () => {
  const j = createJournal();
  j.record({ id: 'a' }); j.record({ id: 'b' });
  const cp = j.checkpoint();
  j.record({ id: 'c' });
  assert.equal(j.rollbackTo(cp), 1);
  assert.equal(j.size(), 2);
});
test('回滚后可重新记录同 id', () => {
  const j = createJournal();
  j.record({ id: 'a' });
  j.rollbackTo(0);
  assert.equal(j.record({ id: 'a' }).dup, false);
});
test('非法检查点抛错', () => {
  assert.throws(() => createJournal().rollbackTo(5), RangeError);
});
test('从检查点重放', () => {
  const j = createJournal();
  j.record({ id: 1 }); j.record({ id: 2 }); j.record({ id: 3 });
  assert.equal(j.replayFrom(1).length, 2);
});
test('恢复流程按序重放', async () => {
  const j = createJournal();
  j.record({ id: 'a' }); j.record({ id: 'b' });
  const applied = [];
  const r = await recover({
    journal: j, checkpoint: 1,
    fetchRemote: async () => ({ v: 1 }),
    apply: async (op) => { applied.push(op.id); },
  });
  assert.deepEqual(applied, ['b']);
  assert.equal(r.replayed, 1);
});
test('单条重放失败不中断', async () => {
  const j = createJournal();
  j.record({ id: 'a' }); j.record({ id: 'b' });
  const r = await recover({
    journal: j, checkpoint: 0,
    fetchRemote: async () => ({}),
    apply: async (op) => { if (op.id === 'a') throw new Error('x'); },
  });
  assert.equal(r.steps.filter((s) => s.step === 'replay').length, 2);
});
