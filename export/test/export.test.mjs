
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createExporter, csvCell } from '../src/export.mjs';

const mkFetch = (total) => async (cursor, size) =>
  Array.from({ length: Math.min(size, total - cursor) }, (_, i) => ({ id: cursor + i + 1 }));

test('分批拉完', async () => {
  const e = createExporter({ batchSize: 10 });
  const r = await e.run(mkFetch(25), (rows) => rows.map((x) => x.id).join(','));
  assert.equal(r.ok, true);
  assert.equal(r.total, 25);
});
test('批次数量正确', async () => {
  const e = createExporter({ batchSize: 10 });
  const r = await e.run(mkFetch(25), (rows) => rows.map((x) => x.id).join(','));
  assert.equal(r.batches, 3);
});
test('空数据安全', async () => {
  const e = createExporter();
  const r = await e.run(async () => [], () => '');
  assert.equal(r.total, 0);
});
test('超上限中止', async () => {
  const e = createExporter({ batchSize: 10, maxBytes: 5 });
  const r = await e.run(mkFetch(100), () => '0123456789');
  assert.equal(r.reason, 'too_large');
});
test('断点记录 cursor', async () => {
  const e = createExporter({ batchSize: 10 });
  await e.run(mkFetch(25), () => 'x');
  assert.equal(e.checkpoint, 25);
});
test('从断点续传', async () => {
  const e = createExporter({ batchSize: 10 });
  e.resumeFrom(20);
  const r = await e.run(mkFetch(25), (rows) => rows.map((x) => x.id).join(','));
  assert.equal(r.total, 5);
});
test('非法断点被拒', () => {
  assert.equal(createExporter().resumeFrom(-1), false);
});
test('result 拼接各批', async () => {
  const e = createExporter({ batchSize: 2 });
  await e.run(mkFetch(4), (rows) => rows.map((x) => x.id).join(''));
  assert.equal(e.result(), '1234');
});

test('普通字段原样', () => {
  assert.equal(csvCell('abc'), 'abc');
});
test('含逗号要包起来', () => {
  assert.equal(csvCell('a,b'), '"a,b"');
});
test('含引号要转义', () => {
  assert.equal(csvCell('a"b'), '"a""b"');
});
test('含换行要包起来', () => {
  assert.equal(csvCell('a\nb'), '"a\nb"');
});
test('null 变空串', () => {
  assert.equal(csvCell(null), '');
});
