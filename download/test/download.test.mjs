import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  selectChecksum, createHasher, checksumOf, verifyDownload,
  contentDisposition, checkResume, successRate, nextChunkSize,
  streamDownload, compareTransferModes, createDownloader, checksumForFile,
} from '../src/download.mjs';

// 构造对象存储：分片读，最后一片可能不足整片
const storageOf = (data, maxChunk = Infinity) => async (from, want) =>
  data.subarray(from, Math.min(data.length, from + Math.min(want, maxChunk)));
// 构造会损坏内容的传输：字节数不变，中间一段被改
const corruptingSend = (record, at) => async (buf) => {
  const copy = Buffer.from(buf);
  for (let i = at; i < Math.min(copy.length, at + 4); i++) copy[i] ^= 0xff;
  record.push(copy);
};

test('结束条件按实际字节：最后一片不足整片也完整发送', async () => {
  const data = Buffer.from('0123456789'); // 10 字节，片大小 4 → 4+4+2
  const out = [];
  const r = await streamDownload({ total: data.length, read: storageOf(data), send: async (b) => out.push(Buffer.from(b)), chunkSize: 4 });
  assert.equal(r.ok, true);
  assert.equal(r.sent, 10);
  assert.equal(Buffer.concat(out).toString(), '0123456789');
});

test('不按分片整数倍估算：总长 13、片 5 也精确', async () => {
  const data = Buffer.from('abcdefghijklm');
  const out = [];
  const r = await streamDownload({ total: data.length, read: storageOf(data), send: async (b) => out.push(Buffer.from(b)), chunkSize: 5 });
  assert.equal(r.sent, 13);
  assert.equal(Buffer.concat(out).length, 13);
});

test('单分片即可覆盖', async () => {
  const data = Buffer.from('hello');
  const out = [];
  await streamDownload({ total: 5, read: storageOf(data), send: async (b) => out.push(Buffer.from(b)), chunkSize: 64 });
  assert.equal(Buffer.concat(out).toString(), 'hello');
});

test('零字节文件不进循环', async () => {
  let calls = 0;
  const r = await streamDownload({ total: 0, read: async () => Buffer.alloc(0), send: async () => { calls++; }, chunkSize: 4 });
  assert.equal(r.ok, true);
  assert.equal(r.sent, 0);
  assert.equal(calls, 0);
});

test('短读报错而不是提前结束', async () => {
  const r = await streamDownload({ total: 10, read: async () => Buffer.alloc(0), send: async () => {}, chunkSize: 4 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'short_read');
});

test('total 缺失直接拒绝', async () => {
  const r = await streamDownload({ total: undefined, read: async () => Buffer.alloc(1), send: async () => {} });
  assert.equal(r.status, 400);
});

test('续传从中间开始，且只发剩余', async () => {
  const data = Buffer.from('0123456789');
  const out = [];
  const r = await streamDownload({ total: 10, read: storageOf(data), send: async (b) => out.push(Buffer.from(b)), chunkSize: 4, from: 4, resume: true });
  assert.equal(r.ok, true);
  assert.equal(r.status, 206);
  assert.equal(Buffer.concat(out).toString(), '456789');
});

test('续传 offset 等于总长：拒绝，不发零字节', async () => {
  const out = [];
  const r = await streamDownload({ total: 10, read: storageOf(Buffer.alloc(10)), send: async (b) => out.push(b), from: 10, resume: true, chunkSize: 4 });
  assert.equal(r.ok, false);
  assert.equal(r.status, 416);
  assert.equal(out.length, 0);
});

test('续传 offset 超过总长：同样拒绝', async () => {
  const out = [];
  const r = await streamDownload({ total: 10, read: storageOf(Buffer.alloc(10)), send: async (b) => out.push(b), from: 99, resume: true, chunkSize: 4 });
  assert.equal(r.status, 416);
  assert.equal(out.length, 0);
});

test('checkResume 边界', () => {
  assert.equal(checkResume(0, 10).status, 200);
  assert.equal(checkResume(5, 10).status, 206);
  assert.equal(checkResume(10, 10).status, 416);
  assert.equal(checkResume(11, 10).status, 416);
  assert.equal(checkResume(-1, 10).status, 400);
  assert.equal(checkResume(1.5, 10).status, 400);
});

test('小文件选强校验，大文件选快校验', () => {
  assert.equal(selectChecksum(1024), 'sha256');
  assert.equal(selectChecksum(4 * 1024 * 1024), 'sha256');
  assert.equal(selectChecksum(4 * 1024 * 1024 + 1), 'crc32c');
});

test('sha256 与标准一致', () => {
  const h = createHasher('sha256').update('abc').hex();
  assert.equal(h, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('crc32c 与标准一致', () => {
  const h = createHasher('crc32c').update('123456789').hex();
  assert.equal(h, 'e3069283');
});

test('两次同样内容给同样校验值', () => {
  const a = checksumOf(Buffer.from('same'));
  const b = checksumOf(Buffer.from('same'));
  assert.deepEqual(a, b);
});

test('按片累加与整块结果相同', () => {
  const whole = createHasher('crc32c').update('abcdef').hex();
  const part = createHasher('crc32c').update('abc').update('def').hex();
  assert.equal(whole, part);
});

test('校验通过', () => {
  const data = Buffer.from('file-body');
  const { algorithm, value } = checksumOf(data, data.length, { strongLimit: 1024 });
  assert.equal(verifyDownload(data, { algorithm, expected: value, total: data.length }).ok, true);
});

test('字节数对但内容错：校验失败', () => {
  const data = Buffer.from('file-body');
  const { algorithm, value } = checksumOf(data, data.length, { strongLimit: 1024 });
  const bad = Buffer.from(data);
  bad[0] ^= 0xff;
  const r = verifyDownload(bad, { algorithm, expected: value, total: bad.length });
  assert.equal(r.lengthOk, true);
  assert.equal(r.checksumOk, false);
  assert.equal(r.ok, false);
});

test('少字节：长度校验先失败', () => {
  const data = Buffer.from('truncated');
  const { algorithm, value } = checksumOf(data, data.length, { strongLimit: 1024 });
  const r = verifyDownload(data.subarray(0, 5), { algorithm, expected: value, total: data.length });
  assert.equal(r.lengthOk, false);
  assert.equal(r.ok, false);
});

test('中文文件名有 UTF-8 编码', () => {
  const h = contentDisposition('合同附件（已签）.pdf');
  const m = /filename\*=UTF-8''([^;]+)$/.exec(h);
  assert.ok(m, '必须带 filename*');
  assert.equal(decodeURIComponent(m[1]), '合同附件（已签）.pdf');
});
test('ASCII 回退不含非 ASCII 字节', () => {
  const h = contentDisposition('合同.pdf');
  const plain = /filename="([^"]*)"/.exec(h)[1];
  assert.match(plain, /^[\x20-\x7e]*$/);
});
test('头里不出现换行', () => {
  const h = contentDisposition('a\r\nb.pdf');
  assert.equal(h.includes('\r'), false);
  assert.equal(h.includes('\n'), false);
});
test('空文件名有回退', () => {
  assert.match(contentDisposition(''), /filename="download"/);
});

test('成功率', () => {
  assert.equal(successRate([]), 1);
  assert.equal(successRate([{ ok: true }, { ok: true }, { ok: false }]), 2 / 3);
});
test('网络好分片翻倍', () => {
  assert.equal(nextChunkSize(1024, [true, true, true], { min: 1, max: 1e9 }), 2048);
});
test('失败多分片减半', () => {
  assert.equal(nextChunkSize(1024, [true, false, false], { min: 1, max: 1e9 }), 512);
});
test('分片有上下界', () => {
  assert.equal(nextChunkSize(1024, [true, true], { min: 1024, max: 4096 }), 2048);
  assert.equal(nextChunkSize(1024, [false], { min: 1024, max: 4096 }), 1024);
  assert.equal(nextChunkSize(4096, [true, true], { min: 16, max: 4096 }), 4096);
});
test('只看最近几次', () => {
  assert.equal(nextChunkSize(1024, [...Array(8).fill(false), true], { min: 1, max: 1e9, window: 4 }), 512);
});

test('整块读出内存随文件线性增长', () => {
  const c = compareTransferModes(100 * 1024 * 1024, 64 * 1024);
  assert.equal(c.buffered.memoryBytes, 100 * 1024 * 1024);
  assert.equal(c.streaming.memoryBytes, 64 * 1024);
});
test('大文件选流式，小文件选整块', () => {
  assert.equal(compareTransferModes(100 * 1024 * 1024).chosen, 'streaming');
  assert.equal(compareTransferModes(1024, 64 * 1024).chosen, 'buffered');
});

test('下载会话：响应头带长度、范围和校验值', () => {
  const data = Buffer.from('abcdefghij');
  const { algorithm, value } = checksumForFile(data, { strongLimit: 1024 });
  const d = createDownloader({ total: 10, name: '合同.pdf', checksum: value, algorithm, chunkSize: 4 });
  const h = d.headers();
  assert.equal(h['Content-Length'], '10');
  assert.equal(h['Accept-Ranges'], 'bytes');
  assert.equal(h['X-Content-Checksum'], `${algorithm}:${value}`);
  assert.ok(h['Content-Disposition'].includes("filename*=UTF-8''"));
  const rh = d.headers(4);
  assert.equal(rh['Content-Range'], 'bytes 4-9/10');
  assert.equal(rh['Content-Length'], '6');
});

test('下载会话：完整流程并自检通过', async () => {
  const data = Buffer.from('0123456789');
  const { algorithm, value } = checksumForFile(data, { strongLimit: 1024 });
  const d = createDownloader({ total: 10, checksum: value, algorithm, chunkSize: 3 });
  const out = [];
  const r = await d.serve({ read: storageOf(data), send: async (b) => out.push(Buffer.from(b)) });
  const merged = Buffer.concat(out);
  assert.equal(merged.length, 10);
  assert.equal(d.verify(merged).ok, true);
});

test('下载会话：越界续传在读取前被拒', async () => {
  let reads = 0;
  const d = createDownloader({ total: 10 });
  const r = await d.serve({ read: async () => { reads++; return Buffer.alloc(1); }, send: async () => {}, from: 10 });
  assert.equal(r.status, 416);
  assert.equal(reads, 0);
});

test('下载会话：内容损坏时自检不过', async () => {
  const data = Buffer.from('0123456789');
  const { algorithm, value } = checksumForFile(data, { strongLimit: 1024 });
  const d = createDownloader({ total: 10, checksum: value, algorithm, chunkSize: 5 });
  const got = [];
  await d.serve({ read: storageOf(data), send: corruptingSend(got, 2) });
  assert.equal(d.verify(Buffer.concat(got)).ok, false);
});

test('同一个文件下载两次字节相同', async () => {
  const data = Buffer.from('stable-content-12345');
  const { algorithm, value } = checksumForFile(data, { strongLimit: 1024 });
  const d1 = createDownloader({ total: data.length, checksum: value, algorithm, chunkSize: 4 });
  const d2 = createDownloader({ total: data.length, checksum: value, algorithm, chunkSize: 7 });
  const a = [], b = [];
  await d1.serve({ read: storageOf(data), send: async (x) => a.push(Buffer.from(x)) });
  await d2.serve({ read: storageOf(data), send: async (x) => b.push(Buffer.from(x)) });
  assert.equal(Buffer.concat(a).toString(), Buffer.concat(b).toString());
  assert.equal(checksumForFile(Buffer.concat(a)).value, checksumForFile(data).value);
});

test('total 未取到就拒绝创建会话', () => {
  assert.throws(() => createDownloader({}), TypeError);
});
