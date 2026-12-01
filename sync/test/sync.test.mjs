
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createVersionVector,
  mergeFields,
  createRecordStore,
  mergeRecordFields,
  mergeWholeRecord,
  commitWithMerge,
  replayEdits,
} from '../src/sync.mjs';

test('递增', () => {
  const v = createVersionVector();
  v.bump('a');
  assert.equal(v.get().a, 1);
});
test('多次递增', () => {
  const v = createVersionVector();
  v.bump('a'); v.bump('a');
  assert.equal(v.get().a, 2);
});
test('合并取逐节点最大', () => {
  const v = createVersionVector({ a: 3, b: 1 });
  v.merge({ a: 1, b: 5 });
  assert.deepEqual(v.get(), { a: 3, b: 5 });
});
test('相同版本 equal', () => {
  const v = createVersionVector();
  assert.equal(v.compare({ a: 1 }, { a: 1 }), 'equal');
});
test('一方全大是 ahead', () => {
  const v = createVersionVector();
  assert.equal(v.compare({ a: 2 }, { a: 1 }), 'ahead');
});
test('一方全小是 behind', () => {
  const v = createVersionVector();
  assert.equal(v.compare({ a: 1 }, { a: 2 }), 'behind');
});
test('互有大小是并发冲突', () => {
  const v = createVersionVector();
  assert.equal(v.compare({ a: 2, b: 1 }, { a: 1, b: 2 }), 'concurrent');
});

test('后写覆盖', () => {
  const local = { n: { v: 1, at: 10 } };
  const remote = { n: { v: 2, at: 20 } };
  assert.equal(mergeFields(local, remote).n.v, 2);
});
test('同时刻按节点 id 定序', () => {
  const local = { n: { v: 1, at: 10, node: 'b' } };
  const remote = { n: { v: 2, at: 10, node: 'a' } };
  assert.equal(mergeFields(local, remote).n.v, 1);
});
test('单边字段保留', () => {
  assert.deepEqual(Object.keys(mergeFields({ a: { v: 1, at: 1 } }, { b: { v: 2, at: 2 } })).sort(), ['a', 'b']);
});
test('强制本地策略', () => {
  assert.equal(mergeFields({ a: { v: 1, at: 1 } }, { a: { v: 9, at: 9 } }, 'local').a.v, 1);
});
test('强制远端策略', () => {
  assert.equal(mergeFields({ a: { v: 1, at: 9 } }, { a: { v: 9, at: 1 } }, 'remote').a.v, 9);
});

function freshStore() {
  return createRecordStore({
    r1: {
      name: { v: '店一', at: 1, node: 'srv' },
      address: { v: 'A 街 1 号', at: 1, node: 'srv' },
      tags: { v: ['x'], at: 1, node: 'srv' },
    },
  });
}
const editPhone = {
  name: { v: '店二', at: 10, node: 'phone' },
  tags: { v: ['t1'], at: 10, node: 'phone' },
};
const editWeb = {
  address: { v: 'B 街 2 号', at: 20, node: 'web' },
  tags: { v: ['t2'], at: 20, node: 'web' },
};
const expectedFinal = {
  name: { v: '店二', at: 10, node: 'phone' },
  address: { v: 'B 街 2 号', at: 20, node: 'web' },
  tags: { v: ['t1', 't2', 'x'], at: 1, node: 'srv' },
};

test('CAS：版本号匹配才接受', () => {
  const s = freshStore();
  const ok = s.put('r1', { x: 1 }, 1);
  assert.equal(ok.ok, true);
  assert.equal(ok.version, 2);
  const stale = s.put('r1', { x: 2 }, 1);
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'conflict');
  assert.deepEqual(stale.current, { x: 1 });
});

test('字段级合并：普通字段 LWW，标签字段取并集', () => {
  const merged = mergeRecordFields(
    { tags: { v: ['t1', 'x'], at: 5, node: 'phone' }, name: { v: '旧名', at: 5, node: 'phone' } },
    { tags: { v: ['t2', 'x'], at: 9, node: 'web' }, name: { v: '新名', at: 9, node: 'web' } },
    ['tags'],
  );
  assert.deepEqual(merged.tags.v, ['t1', 't2', 'x']);
  assert.equal(merged.name.v, '新名');
});

test('整条记录合并：按时间戳与节点 id 确定唯一赢家', () => {
  const a = { _meta: { at: 10, node: 'phone' }, v: 'a' };
  const b = { _meta: { at: 20, node: 'web' }, v: 'b' };
  assert.equal(mergeWholeRecord(a, b, 'phone', 'web').winner, 'remote');
  const tieA = { _meta: { at: 10, node: 'z' }, v: 'a' };
  const tieB = { _meta: { at: 10, node: 'a' }, v: 'b' };
  assert.equal(mergeWholeRecord(tieA, tieB).winner, 'local');
});

test('提交被拒后自动合并重试，不丢字段', () => {
  const s = freshStore();
  s.put('r1', { name: { v: '服务端新值', at: 50, node: 'srv' } }, 1);
  const draft = { address: { v: '本地新地址', at: 30, node: 'web' } };
  const res = commitWithMerge(s, 'r1', draft, 1, { node: 'web' });
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 2);
  assert.equal(res.record.name.v, '服务端新值');
  assert.equal(res.record.address.v, '本地新地址');
});

test('同序重放两次：记录内容与版本号完全相同', () => {
  const r1 = replayEdits(freshStore(), 'r1', 1, [editPhone, editWeb], { unionFields: ['tags'] });
  const r2 = replayEdits(freshStore(), 'r1', 1, [editPhone, editWeb], { unionFields: ['tags'] });
  assert.deepEqual(r1, r2);
  assert.deepEqual(r1.record, expectedFinal);
});

test('乱序重放：最终字段内容一致（与投递顺序无关）', () => {
  const ordered = replayEdits(freshStore(), 'r1', 1, [editPhone, editWeb], { unionFields: ['tags'] });
  const shuffled = replayEdits(freshStore(), 'r1', 1, [editWeb, editPhone], { unionFields: ['tags'] });
  assert.deepEqual(ordered.record, shuffled.record);
  assert.deepEqual(shuffled.record, expectedFinal);
});
