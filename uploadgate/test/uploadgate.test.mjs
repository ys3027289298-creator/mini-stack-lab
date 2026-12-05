
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, readdirSync, readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUploader } from '../../upload/src/upload.mjs';
import {
  KiB, MiB, MAX_FILE_BYTES, BUFFER_BYTES, MAX_CONCURRENCY, CHUNK_SIZE_BYTES,
  POLICY_SOURCE_ID, createUploadPolicy, uploadDesignNumbers, peakMemoryBytes,
  tempReserveBytes, bytesToSizeDirective, formatBytes, renderGatewayConfig,
  renderAppConfig, auditLimits, locateRejection, checkTempCapacity, readFreeBytes,
  createTempLedger, createBufferedSink, bufferChunks, sha256Bytes,
  createContentStore, createUploadGate, createUploadServer,
  createChunkUploadSession, compareUploadModes, gatewayTradeoff,
} from '../src/uploadgate.mjs';

// 确定性伪随机内容：同一 seed 永远得到同一字节串，用来验证“同一份文件两次结果相同”。
function patternBytes(length, seed = 20261206) {
  const buf = Buffer.alloc(length);
  let x = seed >>> 0;
  for (let i = 0; i < length; i += 1) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    buf[i] = (x >>> 16) & 0xff;
  }
  return buf;
}

function makeRoot() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'uploadgate-test-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function walkFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

function countParts(dir) {
  if (!existsSync(dir)) return 0;
  return walkFiles(dir).filter((f) => f.endsWith('.part')).length;
}

// ---------- 三个结论与公式 ----------

test('三个结论的默认值就是题面口径的整档数', () => {
  assert.equal(MAX_FILE_BYTES, 100 * MiB);
  assert.equal(MAX_FILE_BYTES, 104857600);
  assert.equal(BUFFER_BYTES, 64 * KiB);
  assert.equal(BUFFER_BYTES, 65536);
  assert.equal(MAX_CONCURRENCY, 4);
  const n = uploadDesignNumbers();
  assert.equal(n.alignedLimitBytes, 104857600, '结论一：两处上限一致值 100 MiB');
  assert.equal(n.bufferBytes, 65536, '结论二：缓冲区 64 KiB');
  assert.equal(n.tempReserveBytes, 4 * 104857600, '结论三：临时预留 = 4 × 100 MiB');
  assert.equal(n.tempReserveBytes, 419430400);
  assert.equal(n.peakStreamingMemoryBytes, 4 * 65536, '新模型峰值内存 256 KiB');
});

test('两个式子随参数变化且不随文件大小失控', () => {
  assert.equal(peakMemoryBytes({ concurrency: 4, bufferBytes: 64 * KiB }), 262144);
  assert.equal(tempReserveBytes({ concurrency: 4, maxFileBytes: 100 * MiB }), 419430400);
  assert.equal(peakMemoryBytes({ concurrency: 8, bufferBytes: 4 * KiB }), 32768);
});

test('策略参数非法时直接报错，不带着坏配置上线', () => {
  assert.throws(() => createUploadPolicy({ maxFileBytes: 0 }), /maxFileBytes/);
  assert.throws(() => createUploadPolicy({ bufferBytes: -1 }), /bufferBytes/);
  assert.throws(() => createUploadPolicy({ concurrency: 1.5 }), /concurrency/);
  assert.throws(() => createUploadPolicy({ tempDir: '/a', dataDir: '/a' }), /不能是同一个目录/);
});

test('体积指令与可读格式', () => {
  assert.equal(bytesToSizeDirective(100 * MiB), '100m');
  assert.equal(bytesToSizeDirective(64 * KiB), '64k');
  assert.equal(bytesToSizeDirective(1024 * MiB), '1g');
  assert.equal(formatBytes(419430400), '400 MiB');
  assert.equal(formatBytes(262144), '256 KiB');
  assert.throws(() => bytesToSizeDirective(0));
});

// ---------- 同一配置源 + 两处上限取小 ----------

test('网关与应用配置由同一策略源渲染，数值与来源完全一致', () => {
  const policy = createUploadPolicy();
  const gw = renderGatewayConfig(policy);
  const app = renderAppConfig(policy);
  assert.equal(gw.sourceId, POLICY_SOURCE_ID);
  assert.equal(app.sourceId, POLICY_SOURCE_ID);
  assert.equal(gw.maxBytes, app.maxBytes, MAX_FILE_BYTES);
  assert.match(gw.directive, /client_max_body_size 100m;/);
  assert.match(gw.snippet, /upload-policy@v1/);
  assert.equal(app.config.upload.maxFileBytes, MAX_FILE_BYTES);
  // 改业务规模只改一处，两处渲染同时跟着变
  const bigger = createUploadPolicy({ maxFileBytes: 200 * MiB });
  assert.equal(renderGatewayConfig(bigger).directive, 'client_max_body_size 200m;');
  assert.equal(renderAppConfig(bigger).maxBytes, 200 * MiB);
});

test('两处一致且同源：审计通过，生效值就是一致值', () => {
  const r = auditLimits({
    gatewayMaxBytes: MAX_FILE_BYTES, appMaxBytes: MAX_FILE_BYTES,
    gatewaySourceId: POLICY_SOURCE_ID, appSourceId: POLICY_SOURCE_ID,
  });
  assert.equal(r.ok, true);
  assert.equal(r.sameSource, true);
  assert.equal(r.effectiveMaxBytes, MAX_FILE_BYTES);
  assert.equal(r.bindingLayer, 'equal');
  assert.deepEqual(r.driftReasons, []);
});

test('网关默认上限更小且来源分叉：以网关小值为准，报漂移', () => {
  // 事故形态：网关保留默认体上限（这里用 1 MiB 代表“默认值远小于业务文件”），
  // 应用已按业务配到 100 MiB；请求在网关被 413，应用没有日志。
  const r = auditLimits({
    gatewayMaxBytes: 1 * MiB, appMaxBytes: MAX_FILE_BYTES,
    gatewaySourceId: 'gateway-default', appSourceId: POLICY_SOURCE_ID,
  });
  assert.equal(r.ok, false);
  assert.equal(r.sameSource, false);
  assert.equal(r.effectiveMaxBytes, 1 * MiB);
  assert.equal(r.bindingLayer, 'gateway');
  assert.ok(r.driftReasons.includes('limit-mismatch'));
  assert.ok(r.driftReasons.includes('source-mismatch'));
  assert.match(r.userFacing, /网关/);
});

test('应用侧配小了同样以小的为准（应用绑定）', () => {
  const r = auditLimits({
    gatewayMaxBytes: MAX_FILE_BYTES, appMaxBytes: 10 * MiB,
    gatewaySourceId: POLICY_SOURCE_ID, appSourceId: 'app-local-override',
  });
  assert.equal(r.effectiveMaxBytes, 10 * MiB);
  assert.equal(r.bindingLayer, 'app');
});

test('数值相等但来源不同也算不一致', () => {
  const r = auditLimits({
    gatewayMaxBytes: MAX_FILE_BYTES, appMaxBytes: MAX_FILE_BYTES,
    gatewaySourceId: 'manual-nginx', appSourceId: POLICY_SOURCE_ID,
  });
  assert.equal(r.ok, false);
  assert.deepEqual(r.driftReasons, ['source-mismatch']);
});

test('事故定位区分网关拦截与应用校验', () => {
  const gw = locateRejection({ statusCode: 413, reachedApp: false });
  assert.equal(gw.layer, 'gateway');
  assert.equal(gw.code, 'gateway_body_too_large');
  const app = locateRejection({ statusCode: 413, reachedApp: true, reason: 'file_too_large' });
  assert.equal(app.layer, 'app');
  const disk = locateRejection({ reason: 'temp_space_insufficient' });
  assert.equal(disk.layer, 'storage');
});

// ---------- 临时空间预留 ----------

test('容量预检按 并发×单文件 判，刚好够与差一点都要分清', () => {
  const policy = createUploadPolicy();
  const exact = checkTempCapacity({ freeBytes: policy.tempReserveBytes, policy });
  assert.equal(exact.ok, true);
  assert.equal(exact.requiredBytes, 419430400);
  const short = checkTempCapacity({ freeBytes: policy.tempReserveBytes - 1, policy });
  assert.equal(short.ok, false);
  assert.equal(short.shortfallBytes, 1);
  const plenty = checkTempCapacity({ freeBytes: 500 * MiB, policy });
  assert.equal(plenty.ok, true);
  assert.throws(() => checkTempCapacity({ freeBytes: -1, policy }));
});

test('能读到真实分区可用字节（statfs）', async () => {
  const free = await readFreeBytes(os.tmpdir());
  assert.ok(Number.isInteger(free) && free > 0);
});

test('预留台账：容量内放行，超容量提前拒绝且不占额度，释放后可再用', () => {
  const ledger = createTempLedger({ capacityBytes: 100, maxFileBytes: 40 });
  assert.deepEqual(ledger.acquire('a', 40), { ok: true, id: 'a', reservedBytes: 40 });
  assert.equal(ledger.acquire('b', 70).ok, false);
  assert.equal(ledger.reservedBytes, 40, '被拒绝的预留不能记账');
  assert.equal(ledger.release('a'), true);
  assert.equal(ledger.reservedBytes, 0);
  assert.equal(ledger.acquire('c', 100).ok, true);
  assert.equal(ledger.release('never'), false);
  assert.throws(() => createTempLedger({ capacityBytes: -1 }));
});

// ---------- 缓冲写入的内存上界 ----------

test('BufferedSink 攒批不超过 bufferBytes，重组后字节一致', async () => {
  const input = patternBytes(200 * KiB, 11);
  const received = [];
  const sink = createBufferedSink({
    bufferBytes: 64 * KiB,
    write: async (batch) => { received.push(Buffer.from(batch)); },
  });
  // 故意用大小不一的块喂入，包括比缓冲大的块
  const cuts = [1, 100, 65535, 70000, 7, 4096, 99999];
  let offset = 0;
  for (const cut of cuts) {
    const piece = input.subarray(offset, Math.min(input.length, offset + cut));
    if (piece.length) await sink.push(piece);
    offset += piece.length;
  }
  const closed = await sink.close();
  const assembled = Buffer.concat(received);
  assert.equal(assembled.length, input.length);
  assert.ok(assembled.equals(input));
  for (const batch of received) assert.ok(batch.length <= 64 * KiB);
  assert.ok(sink.peakPendingBytes <= 64 * KiB);
  assert.equal(closed.flushedBytes, input.length);
});

// ---------- 真实文件系统端到端：流式上传 + 同文件两次同结果 ----------

test('同一份文件上传两次：摘要/键/路径完全相同，数据目录只有一份内容', async () => {
  const root = makeRoot();
  const tempDir = path.join(root, 'tmp');
  const dataDir = path.join(root, 'data');
  const content = patternBytes(300 * KiB, 7);
  const expectedDigest = await sha256Bytes(content);

  const gate = createUploadGate({
    tempFreeBytes: 64 * MiB,
    policy: { tempDir, dataDir, maxFileBytes: 8 * MiB, bufferBytes: 4 * KiB, concurrency: 2, chunkSizeBytes: 64 * KiB },
  });

  const r1 = await gate.upload(bufferChunks(content, 4096), { declaredBytes: content.length, filename: 'report.bin' });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(r1.digest, expectedDigest);
  assert.equal(r1.bytes, content.length);
  assert.equal(r1.deduped, false);
  assert.ok(existsSync(r1.result.path));
  assert.equal(readFileSync(r1.result.path).equals(content), true);
  assert.equal(countParts(tempDir), 0, '成功后临时 .part 必须清掉');

  // 第二次上传同一份内容（新的上传 id、重新流式读一遍）
  const r2 = await gate.upload(bufferChunks(content, 7777), { declaredBytes: content.length });
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(r2.digest, r1.digest);
  assert.equal(r2.result.key, r1.result.key);
  assert.equal(r2.result.path, r1.result.path);
  assert.equal(r2.result.size, r1.result.size);
  assert.deepEqual(r2.result, r1.result, '同一份文件两次的存储结果必须相同');
  assert.equal(r2.deduped, true, '第二次应命中内容去重');
  assert.equal(countParts(tempDir), 0);

  // 数据目录按 aa/<digest> 内容寻址，只有一个对象
  const stored = walkFiles(dataDir);
  assert.equal(stored.length, 1);
  assert.ok(stored[0].endsWith(expectedDigest));
  assert.equal(gate.store.records().length, 1);

  // 换一个内容 => 不同结果、第二个对象
  const other = patternBytes(123 * KiB, 8);
  const r3 = await gate.upload(bufferChunks(other, 4096), { declaredBytes: other.length });
  assert.equal(r3.ok, true);
  assert.notEqual(r3.digest, expectedDigest);
  assert.equal(walkFiles(dataDir).length, 2);
});

test('跨 gate 实例（模拟重启后）同内容仍解析到同一个内容对象', async () => {
  const root = makeRoot();
  const dataDir = path.join(root, 'data');
  const content = patternBytes(50 * KiB, 9);
  const g1 = createUploadGate({ tempFreeBytes: 16 * MiB, policy: { tempDir: path.join(root, 't1'), dataDir } });
  const r1 = await g1.upload(content, { declaredBytes: content.length });
  assert.equal(r1.ok, true);
  const g2 = createUploadGate({ tempFreeBytes: 16 * MiB, policy: { tempDir: path.join(root, 't2'), dataDir } });
  const r2 = await g2.upload(content, { declaredBytes: content.length });
  assert.equal(r2.ok, true);
  assert.equal(r2.result.path, r1.result.path);
  assert.equal(r2.deduped, true);
});

test('声明长度超限：读体之前就拒绝，不写临时文件', async () => {
  const root = makeRoot();
  const gate = createUploadGate({
    tempFreeBytes: 1024 * MiB,
    policy: { tempDir: path.join(root, 'tmp'), dataDir: path.join(root, 'data'), maxFileBytes: 1 * MiB },
  });
  const r = await gate.upload(bufferChunks(patternBytes(10), 10), { declaredBytes: 2 * MiB });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'file_too_large');
  assert.equal(r.limit, 1 * MiB);
  assert.equal(r.over, 1 * MiB);
  assert.equal(existsSync(path.join(root, 'tmp')), false, '入口拒绝时不该创建临时目录');
});

test('流式过程中超限：立即中止并删除半成品，不留 .part', async () => {
  const root = makeRoot();
  const tempDir = path.join(root, 'tmp');
  const gate = createUploadGate({
    tempFreeBytes: 1024 * MiB,
    policy: { tempDir, dataDir: path.join(root, 'data'), maxFileBytes: 128 * KiB, bufferBytes: 4 * KiB },
  });
  const body = patternBytes(400 * KiB, 3); // 远超 128 KiB
  const progress = [];
  // 不传 declaredBytes：模拟没有 Content-Length（如分块请求），靠流式计数在途中拦住
  const r = await gate.upload(bufferChunks(body, 8192), {
    onProgress: (p) => progress.push(p.bytes),
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'file_too_large');
  assert.equal(r.bytes, 128 * KiB + 8192, '在跨过上限的那个块结束时中止，最多多收一个块');
  assert.equal(countParts(tempDir), 0, '写到一半超限的临时文件必须清理');
  assert.ok(progress.length > 0);
  assert.ok(progress.at(-1) <= 128 * KiB + 8192);
});

test('临时空间不足：台账在写文件之前拒绝（提前拒绝，而不是写到一半失败）', async () => {
  const root = makeRoot();
  const gate = createUploadGate({
    tempFreeBytes: 1024, // 分区只剩 1 KiB
    policy: { tempDir: path.join(root, 'tmp'), dataDir: path.join(root, 'data'), maxFileBytes: 8 * MiB },
  });
  const r = await gate.upload(bufferChunks(patternBytes(10 * KiB), 4), { declaredBytes: 10 * KiB });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'temp_space_insufficient');
  assert.equal(countParts(path.join(root, 'tmp')), 0);
});

test('边界大小恰好等于上限允许，多一字节拒绝', async () => {
  const root = makeRoot();
  const limit = 64 * KiB;
  const gate = createUploadGate({
    tempFreeBytes: 64 * MiB,
    policy: { tempDir: path.join(root, 'tmp'), dataDir: path.join(root, 'data'), maxFileBytes: limit, bufferBytes: 4 * KiB },
  });
  const exact = patternBytes(limit, 5);
  const r1 = await gate.upload(bufferChunks(exact, 4096), { declaredBytes: limit });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  const oneMore = patternBytes(limit + 1, 6);
  const r2 = await gate.upload(bufferChunks(oneMore, 4096), { declaredBytes: limit + 1 });
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'file_too_large');
});

test('进度回调按字节推进', async () => {
  const root = makeRoot();
  const gate = createUploadGate({
    tempFreeBytes: 64 * MiB,
    policy: { tempDir: path.join(root, 'tmp'), dataDir: path.join(root, 'data'), bufferBytes: 4096 },
  });
  const body = patternBytes(20 * KiB, 12);
  const ticks = [];
  const r = await gate.upload(body, { declaredBytes: body.length, onProgress: (p) => ticks.push(p.bytes) });
  assert.equal(r.ok, true);
  assert.ok(ticks.length >= 1);
  assert.equal(ticks.at(-1), body.length);
});

// ---------- 分片上传 + 续传 + 与整文件同结果 ----------

test('分片会话：缺片可补齐续传，拼装结果与整文件哈希一致且同键', async () => {
  const root = makeRoot();
  const dataDir = path.join(root, 'data');
  const store = createContentStore({ dataDir });
  const content = patternBytes(300 * KiB, 21);
  const chunkSize = 64 * KiB;
  const expected = await sha256Bytes(content);

  // 用仓库自带的前端切片器产生区间，验证客户端分片与服务端拼装的区间口径一致
  const client = createUploader({ chunkSize, concurrency: 2 });
  const slices = client.chunks(content.length);
  assert.equal(slices.length, Math.ceil(content.length / chunkSize));

  const session = createChunkUploadSession({
    totalBytes: content.length, chunkSizeBytes: chunkSize, store,
    stagingDir: path.join(root, 'chunks'),
  });
  // 先收 0、1，故意漏掉 2（模拟失败），再收剩余 —— 这就是续传
  for (const c of slices.slice(0, 2)) {
    const r = await session.receiveChunk(c.index, content.subarray(c.from, c.to));
    assert.equal(r.ok, true);
  }
  assert.deepEqual(session.missingIndexes(), [2, 3, 4]);
  for (const c of slices.slice(2)) {
    const r = await session.receiveChunk(c.index, content.subarray(c.from, c.to));
    assert.equal(r.ok, true);
  }
  assert.deepEqual(session.missingIndexes(), []);
  // 分片确实落到暂存文件，而不是全堆在会话内存里
  assert.equal(readdirSync(session.stagingDir).length, slices.length);

  const done = await session.complete({ expectedDigest: expected, tempDir: path.join(root, 'assembly') });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(done.digest, expected);
  assert.equal(done.result.key, `uploads/${expected.slice(0, 2)}/${expected}`);
  assert.equal(existsSync(session.stagingDir), false, '拼装成功后暂存分片清理掉');

  // 同一份内容走整文件网关，落到同一个内容键
  const gate = createUploadGate({ tempFreeBytes: 64 * MiB, store,
    policy: { tempDir: path.join(root, 'gate-tmp'), dataDir, chunkSizeBytes: chunkSize } });
  const whole = await gate.upload(bufferChunks(content, 8192), { declaredBytes: content.length });
  assert.equal(whole.ok, true);
  assert.equal(whole.result.key, done.result.key);
  assert.equal(whole.deduped, true);
});

test('分片错误路径：坏索引、长度不符、摘要不符、未齐就完成', async () => {
  const root = makeRoot();
  const session = createChunkUploadSession({
    totalBytes: 1000, chunkSizeBytes: 300, stagingDir: path.join(root, 'staging'),
  });
  assert.equal(session.chunkCount, 4); // 300/300/300/100
  const badIndex = await session.receiveChunk(4, Buffer.alloc(100));
  assert.equal(badIndex.ok, false);
  assert.equal(badIndex.reason, 'bad_chunk_index');
  const badLen = await session.receiveChunk(0, Buffer.alloc(299));
  assert.equal(badLen.ok, false);
  assert.equal(badLen.reason, 'bad_chunk_length');
  const good = await session.receiveChunk(0, Buffer.alloc(300));
  assert.equal(good.ok, true);
  const badDigest = await session.receiveChunk(1, Buffer.alloc(300), { digest: 'a'.repeat(64) });
  assert.equal(badDigest.ok, false);
  assert.equal(badDigest.reason, 'chunk_digest_mismatch');
  const incomplete = await session.complete();
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.reason, 'chunks_missing');
  assert.deepEqual(incomplete.missing, [1, 2, 3]);
  assert.throws(() => createChunkUploadSession({ totalBytes: 0 }));
});

test('分片重复完成同内容得到同一结果', async () => {
  const root = makeRoot();
  const store = createContentStore({ dataDir: path.join(root, 'data') });
  const content = patternBytes(80 * KiB, 31);
  const chunkSize = 32 * KiB;
  const mk = async (name) => {
    const s = createChunkUploadSession({
      totalBytes: content.length, chunkSizeBytes: chunkSize, store,
      stagingDir: path.join(root, `staging-${name}`),
    });
    for (const r of s.ranges()) {
      const rr = await s.receiveChunk(r.index, content.subarray(r.from, r.to));
      assert.equal(rr.ok, true);
    }
    return s;
  };
  const a = await (await mk('a')).complete({ tempDir: path.join(root, 'a') });
  const b = await (await mk('b')).complete({ tempDir: path.join(root, 'b') });
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.equal(b.result.key, a.result.key);
  assert.equal(b.deduped, true);
});

test('并发槽位受限：超出 concurrency 的上传入口即拒，槽位释放后恢复', async () => {
  const root = makeRoot();
  const gate = createUploadGate({
    tempFreeBytes: 1024 * MiB,
    policy: { tempDir: path.join(root, 'tmp'), dataDir: path.join(root, 'data'), concurrency: 2, bufferBytes: 4 * KiB },
  });
  let releaseBlocker;
  const blocker = new Promise((resolve) => { releaseBlocker = resolve; });
  const slowSource = () => (async function* () {
    yield Buffer.alloc(1024, 1);
    await blocker; // 第一个块已处理，第二个块挂起，占着槽位
    yield Buffer.alloc(1024, 2);
  })();

  const p1 = gate.upload(slowSource(), { declaredBytes: 2048 });
  const p2 = gate.upload(slowSource(), { declaredBytes: 2048 });
  await new Promise((resolve) => setTimeout(resolve, 80)); // 等前两个进入并挂起
  assert.equal(gate.activeUploads(), 2);

  const p3 = await gate.upload(slowSource(), { declaredBytes: 2048 });
  assert.equal(p3.ok, false);
  assert.equal(p3.reason, 'concurrency-limit');
  assert.equal(p3.concurrency, 2);
  assert.equal(gate.activeUploads(), 2, '被拒的请求不能占槽');

  releaseBlocker();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(r2.ok, true, JSON.stringify(r2));
  assert.equal(gate.activeUploads(), 0, '结束后槽位归还');

  const after = await gate.upload(bufferChunks(Buffer.alloc(4096, 7), 1024), { declaredBytes: 4096 });
  assert.equal(after.ok, true, '槽位释放后新上传正常');
});

// ---------- 整文件 vs 分片：两项指标排序 ----------

test('两种上传方式各算峰值内存与重传量，分片按两项都赢', () => {
  const cmp = compareUploadModes();
  const whole = cmp.rows.find((r) => r.mode === 'whole-file');
  const chunked = cmp.rows.find((r) => r.mode === 'chunked');
  assert.equal(whole.peakMemoryBytes, MAX_CONCURRENCY * MAX_FILE_BYTES, '整文件旧模型峰值 = 并发×文件大小 = 400 MiB');
  assert.equal(whole.peakMemoryBytes, 419430400);
  assert.equal(whole.retransmitBytesOnFailure, MAX_FILE_BYTES);
  assert.equal(chunked.peakMemoryBytes, MAX_CONCURRENCY * CHUNK_SIZE_BYTES, '分片峰值 = 并发×单片 = 20 MiB');
  assert.equal(chunked.peakMemoryBytes, 20971520);
  assert.equal(chunked.retransmitBytesOnFailure, CHUNK_SIZE_BYTES, '失败只重传 5 MiB 一片');
  assert.equal(chunked.chunkCount, 20);
  assert.equal(cmp.recommended, 'chunked');
  assert.equal(chunked.rank, 1);
  assert.equal(whole.rank, 2);
  assert.equal(cmp.memoryReductionFactor, 20);
  assert.equal(cmp.retransmitReductionFactor, 20);
  // 分片服务端再用固定缓冲流式写，内存地板只有 256 KiB
  assert.equal(cmp.streamingMemoryFloorBytes, 262144);
});

test('对比函数参数非法报错，自定义规模也能排序', () => {
  assert.throws(() => compareUploadModes({ fileBytes: 0 }));
  const cmp = compareUploadModes({ fileBytes: 10 * MiB, chunkSizeBytes: 1 * MiB, concurrency: 2, bufferBytes: 16 * KiB });
  assert.equal(cmp.recommended, 'chunked');
  const whole = cmp.rows.find((r) => r.mode === 'whole-file');
  const chunked = cmp.rows.find((r) => r.mode === 'chunked');
  assert.equal(whole.peakMemoryBytes, 20 * MiB);
  assert.equal(chunked.peakMemoryBytes, 2 * MiB);
});

test('网关上限取舍量化', () => {
  const t = gatewayTradeoff();
  assert.equal(t.maxFileBytes, MAX_FILE_BYTES);
  assert.equal(t.exposureInReferenceUnits, 100);
  assert.equal(t.oversizedFallback, 'chunked-upload');
  assert.throws(() => gatewayTradeoff({ maxFileBytes: -1 }));
});

// ---------- HTTP 端到端：服务真的能起、能收、两次同结果 ----------

test('HTTP 服务：POST /upload 两次同文件同结果，未知路径 404', async () => {
  const root = makeRoot();
  const server = createUploadServer({
    tempFreeBytes: 64 * MiB,
    policy: { tempDir: path.join(root, 'tmp'), dataDir: path.join(root, 'data'), bufferBytes: 8 * KiB },
  });
  const port = await server.listen();
  try {
    const content = patternBytes(128 * KiB, 41);
    const post = (body) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/upload', method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'x-filename': 'a.bin' } }, (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(raw || '{}') }));
      });
      req.on('error', reject);
      req.end(body);
    });
    const r1 = await post(content);
    assert.equal(r1.status, 200, JSON.stringify(r1.json));
    assert.equal(r1.json.ok, true);
    const r2 = await post(content);
    assert.equal(r2.status, 200);
    assert.equal(r2.json.digest, r1.json.digest);
    assert.equal(r2.json.result.key, r1.json.result.key);
    assert.equal(r2.json.deduped, true);

    const get = await new Promise((resolve) => {
      http.get({ host: '127.0.0.1', port, path: '/nope' }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
    });
    assert.equal(get, 404);
  } finally {
    await server.close();
  }
});

test('HTTP 服务：超过应用上限返回 413', async () => {
  const root = makeRoot();
  const server = createUploadServer({
    tempFreeBytes: 1024 * MiB,
    policy: { tempDir: path.join(root, 'tmp'), dataDir: path.join(root, 'data'), maxFileBytes: 64 * KiB, bufferBytes: 4 * KiB },
  });
  const port = await server.listen();
  try {
    const body = patternBytes(200 * KiB, 51);
    const result = await new Promise((resolve) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/upload', method: 'POST',
        headers: { 'content-type': 'application/octet-stream' } }, (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(raw || '{}') }));
      });
      req.on('error', (err) => resolve({ status: 0, error: err.code }));
      req.end(body);
    });
    assert.equal(result.status, 413, JSON.stringify(result));
    assert.equal(result.json.reason, 'file_too_large');
  } finally {
    await server.close();
  }
});

// ---------- 内容存储在不同 fs 实现下的跨设备回退 ----------

test('内容存储：rename 遇 EXDEV 时复制兜底', async () => {
  const calls = [];
  const fakeFs = {
    async mkdir() {},
    async access() { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    async rename() { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); },
    async copyFile() { calls.push('copy'); },
    async rm() { calls.push('rm'); },
  };
  const store = createContentStore({ dataDir: '/data/store', fsImpl: fakeFs });
  const rec = await store.commit({ digest: 'a'.repeat(64), size: 10, tempPath: '/tmp/x.part' });
  assert.equal(rec.key, `uploads/${'aa'}/${'a'.repeat(64)}`);
  assert.deepEqual(calls, ['copy', 'rm']);
});
