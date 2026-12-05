
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createUploader, percent } from '../src/upload.mjs';

test('切片覆盖全部字节', () => {
  const u = createUploader({ chunkSize: 100 });
  const c = u.chunks(250);
  assert.equal(c.length, 3);
  assert.equal(c[2].to, 250);
});
test('零字节无切片', () => {
  assert.equal(createUploader().chunks(0).length, 0);
});

test('全部成功', async () => {
  const u = createUploader({ chunkSize: 10, concurrency: 2 });
  const r = await u.run(30, async () => {});
  assert.equal(r.ok, true);
  assert.equal(r.sent, 3);
});
test('部分失败不阻塞', async () => {
  const u = createUploader({ chunkSize: 10, concurrency: 1 });
  let n = 0;
  const r = await u.run(30, async () => { if (n++ === 1) throw new Error('x'); });
  assert.equal(r.ok, false);
  assert.equal(r.failed, 1);
});
test('失败后可恢复剩余', () => {
  const u = createUploader();
  assert.equal(u.resume([{ index: 0 }, { index: 1 }], async () => {}).pending, 2);
});
test('进度统计', async () => {
  const u = createUploader({ chunkSize: 10 });
  await u.run(20, async () => {});
  assert.equal(u.progress().done, 2);
});

test('百分比', () => {
  assert.equal(percent(1, 0, 4), 25);
});
test('失败不算完成', () => {
  assert.equal(percent(0, 2, 4), 0);
});
test('零总数为 0', () => {
  assert.equal(percent(1, 0, 0), 0);
});
test('不超过 100', () => {
  assert.equal(percent(10, 0, 4), 100);
});
