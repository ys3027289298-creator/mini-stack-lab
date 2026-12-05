
// uploadgate：服务端上传准入与流式落盘
//
// 这条链路对应一次真实事故的四段修复：
// 1. 网关请求体上限与应用大小校验必须来自同一个配置源，允许的最大文件取两处较小值；
// 2. 应用不能把整个请求体读进内存，按固定缓冲区边收边写，峰值内存 = 并发数 × 缓冲区大小；
// 3. 临时目录与数据目录分开，临时分区按 并发数 × 单文件上限 预留空间，不够在写之前拒绝；
// 4. 落盘按内容哈希寻址，同一份文件上传两次得到同一个存储结果（去重、可校验）。
//
// 只依赖 Node 内置模块，clone 后 `node --test uploadgate/` 即可跑。

import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';

export const KiB = 1024;
export const MiB = 1024 * KiB;

// ===== 三个结论的默认取值（改业务规模只改这一处，网关与应用都从它渲染）=====

// 两处上限的一致值：业务允许的最大单文件。事故边界是“超过一百兆必然失败”，
// 所以对齐值取 100 MiB（= 104857600 字节，nginx 指令 100m 也是这个口径）。
export const MAX_FILE_BYTES = 100 * MiB;

// 缓冲区大小：每条上传流的固定工作缓冲，与 Node 文件流默认 highWaterMark 同档。
export const BUFFER_BYTES = 64 * KiB;

// 并发上传槽位：题面“并发几个就把内存吃满”，取保守的 4。
export const MAX_CONCURRENCY = 4;

// 超大文件的分片兜底：单片 5 MiB（对象存储 multipart 的常见下限档）。
export const CHUNK_SIZE_BYTES = 5 * MiB;

// 配置源标识：网关配置与应用配置都声明来自这同一个源，一致性判据就看它。
export const POLICY_SOURCE_ID = 'upload-policy@v1';

const DEFAULT_ROOT = path.join(os.tmpdir(), 'mini-stack-upload');

// 生产部署应把 tempDir 与 dataDir 指到不同分区的挂载点（例如 /data/upload-tmp 与 /data/uploads），
// 代码里的默认值只保证本机自检与探针可直接跑。
export function createUploadPolicy(overrides = {}) {
  const policy = {
    sourceId: POLICY_SOURCE_ID,
    maxFileBytes: MAX_FILE_BYTES,
    bufferBytes: BUFFER_BYTES,
    concurrency: MAX_CONCURRENCY,
    chunkSizeBytes: CHUNK_SIZE_BYTES,
    tempDir: path.join(DEFAULT_ROOT, 'tmp'),
    dataDir: path.join(DEFAULT_ROOT, 'data'),
    ...overrides,
  };
  for (const key of ['maxFileBytes', 'bufferBytes', 'concurrency', 'chunkSizeBytes']) {
    if (!Number.isInteger(policy[key]) || policy[key] <= 0) {
      throw new RangeError(`policy.${key} 必须是正整数，收到 ${String(policy[key])}`);
    }
  }
  if (typeof policy.tempDir !== 'string' || !policy.tempDir) throw new RangeError('policy.tempDir 不能为空');
  if (typeof policy.dataDir !== 'string' || !policy.dataDir) throw new RangeError('policy.dataDir 不能为空');
  if (policy.tempDir === policy.dataDir) {
    throw new RangeError('临时目录与数据目录不能是同一个目录：临时文件要先落临时分区，定稿后再进数据目录');
  }
  // 两个式子直接挂在策略上，报告里的三个数都能从这里算出来
  policy.peakMemoryBytes = peakMemoryBytes(policy);
  policy.tempReserveBytes = tempReserveBytes(policy);
  return Object.freeze(policy);
}

// 峰值内存 = 并发数 × 缓冲区大小。只随并发和缓冲增长，不随文件大小增长。
export function peakMemoryBytes({ concurrency, bufferBytes }) {
  return concurrency * bufferBytes;
}

// 临时空间预留 = 并发数 × 单文件大小。
export function tempReserveBytes({ concurrency, maxFileBytes }) {
  return concurrency * maxFileBytes;
}

// 三个结论的只读快照，下游探针/报告直接读它，保证“答案里的数”和“代码里的数”是同一批常量。
export function uploadDesignNumbers(overrides = {}) {
  const p = createUploadPolicy(overrides);
  return Object.freeze({
    alignedLimitBytes: p.maxFileBytes,        // 结论一：两处上限的一致值
    bufferBytes: p.bufferBytes,               // 结论二：缓冲区大小
    concurrency: p.concurrency,
    tempReserveBytes: p.tempReserveBytes,     // 结论三：临时空间预留
    peakStreamingMemoryBytes: p.peakMemoryBytes,
    chunkSizeBytes: p.chunkSizeBytes,
  });
}

// 字节数转网关体积指令：104857600 -> '100m'，65536 -> '64k'，非整档退回字节数。
export function bytesToSizeDirective(bytes) {
  if (!Number.isInteger(bytes) || bytes <= 0) throw new RangeError('bytes 必须是正整数');
  if (bytes % (1024 * 1024 * 1024) === 0) return `${bytes / (1024 * 1024 * 1024)}g`;
  if (bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)}m`;
  if (bytes % 1024 === 0) return `${bytes / 1024}k`;
  return `${bytes}b`;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return String(bytes);
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${Number.isInteger(value) ? value : value.toFixed(2)} ${units[unit]}`;
}

// ===== 两处上限：同一配置源渲染 + 部署漂移审计 =====

// 网关侧配置从策略源渲染（nginx 风格；其他网关同理，关键是 maxBytes 来自同一个 policy）。
export function renderGatewayConfig(policyLike) {
  const p = createUploadPolicy(policyLike);
  const directive = `client_max_body_size ${bytesToSizeDirective(p.maxFileBytes)};`;
  return {
    layer: 'gateway',
    sourceId: p.sourceId,
    maxBytes: p.maxFileBytes,
    directive,
    snippet: `# 由配置源 ${p.sourceId} 渲染，改上限只改策略源，不要在网关手改\n${directive}\n`,
  };
}

// 应用侧配置从同一个策略源渲染：应用层校验用的就是 maxFileBytes。
export function renderAppConfig(policyLike) {
  const p = createUploadPolicy(policyLike);
  return {
    layer: 'app',
    sourceId: p.sourceId,
    maxBytes: p.maxFileBytes,
    bufferBytes: p.bufferBytes,
    concurrency: p.concurrency,
    tempDir: p.tempDir,
    dataDir: p.dataDir,
    config: {
      upload: {
        maxFileBytes: p.maxFileBytes,
        bufferBytes: p.bufferBytes,
        concurrency: p.concurrency,
        tempDir: p.tempDir,
        dataDir: p.dataDir,
      },
    },
  };
}

// 审计线上实际生效的两处限制。
// 一致性判据：两处声明来自同一个配置源且数值相等；无论是否一致，允许的最大文件
// 都等于两处配置的较小值——不一致时以小的为准，避免用户撞到一个说不清来源的 413。
export function auditLimits({ gatewayMaxBytes, appMaxBytes, gatewaySourceId, appSourceId } = {}) {
  const gw = Number(gatewayMaxBytes);
  const app = Number(appMaxBytes);
  if (!Number.isInteger(gw) || gw <= 0) throw new RangeError('gatewayMaxBytes 必须是正整数');
  if (!Number.isInteger(app) || app <= 0) throw new RangeError('appMaxBytes 必须是正整数');
  const sameSource = gatewaySourceId != null && gatewaySourceId === appSourceId;
  const effectiveMaxBytes = Math.min(gw, app);
  const binding = gw < app ? 'gateway' : app < gw ? 'app' : 'equal';
  const driftReasons = [];
  if (gw !== app) driftReasons.push('limit-mismatch');
  if (!sameSource) driftReasons.push('source-mismatch');
  return {
    ok: driftReasons.length === 0,
    sameSource,
    gatewayMaxBytes: gw,
    appMaxBytes: app,
    effectiveMaxBytes,
    bindingLayer: binding,
    driftReasons,
    // 不一致时的用户体验后果：较小那层先拒绝，错误往往是网关默认 413，应用没有日志
    userFacing: driftReasons.length
      ? `实际允许 ${formatBytes(effectiveMaxBytes)}（由${binding === 'equal' ? '两处相同' : binding === 'gateway' ? '网关' : '应用'}的较小值决定）`
      : `两处同源一致，允许 ${formatBytes(effectiveMaxBytes)}`,
  };
}

// 事故定位：413 且请求没到应用 => 拦在前置网关；应用收到后拒绝 => 应用层校验。
export function locateRejection({ statusCode, reachedApp = false, reason } = {}) {
  if (reason === 'temp_space_insufficient' || statusCode === 507) {
    return { layer: 'storage', code: 'temp_space_insufficient', reachedApp,
      advice: '临时分区空间不足：按 并发×单文件上限 预留，或把临时目录迁到独立分区' };
  }
  if (reason === 'file_too_large' || (statusCode === 413 && reachedApp)) {
    return { layer: 'app', code: 'app_file_too_large', reachedApp: true,
      advice: '应用层大小校验拒绝：核对应用 maxFileBytes 与配置源是否一致' };
  }
  if (statusCode === 413 || reason === 'gateway_body_too_large') {
    return { layer: 'gateway', code: 'gateway_body_too_large', reachedApp: false,
      advice: '请求被网关默认体上限拦下、应用无日志：按业务最大文件调网关，并与应用对齐同一配置源' };
  }
  return { layer: 'unknown', code: reason ?? `status_${statusCode ?? '?'}`, reachedApp,
    advice: '按状态码与应用访问日志确认拦截层' };
}

// ===== 临时空间：部署前预检 + 在途预留台账 =====

// 部署/扩容时的容量判据：临时分区可用空间必须至少装得下 并发数 × 单文件上限。
export function checkTempCapacity({ freeBytes, policy } = {}) {
  const p = createUploadPolicy(policy ?? {});
  const free = Number(freeBytes);
  if (!Number.isFinite(free) || free < 0) throw new RangeError('freeBytes 必须是非负数字');
  const requiredBytes = p.tempReserveBytes;
  const ok = free >= requiredBytes;
  return {
    ok,
    requiredBytes,
    freeBytes: free,
    shortfallBytes: Math.max(0, requiredBytes - free),
    human: { required: formatBytes(requiredBytes), free: formatBytes(free) },
  };
}

// 读某个挂载点所在分区的可用字节（优先用普通用户可分配的 bavail）。
export async function readFreeBytes(dir, fsImpl = fsp) {
  const stat = await fsImpl.statfs(dir);
  const availableBlocks = Number(stat.bavail ?? stat.bfree ?? 0);
  return availableBlocks * Number(stat.bsize ?? 1);
}

// 在途预留台账：每个上传开始前占一个槽位的空间，结束（成功/失败）后释放。
// 容量通常传临时分区当前可用字节；配合 checkTempCapacity 的整池预留，双重保证不会写到一半 ENOSPC。
export function createTempLedger({ capacityBytes, maxFileBytes = MAX_FILE_BYTES } = {}) {
  if (!Number.isInteger(capacityBytes) || capacityBytes < 0) {
    throw new RangeError('capacityBytes 必须是非负整数');
  }
  const active = new Map();
  let reservedBytes = 0;
  return {
    get reservedBytes() { return reservedBytes; },
    activeCount() { return active.size; },
    acquire(id, bytes = maxFileBytes) {
      const need = Number(bytes);
      if (!Number.isInteger(need) || need <= 0) throw new RangeError('预留字节数必须是正整数');
      if (active.has(id)) return { ok: false, reason: 'duplicate-upload-id', id };
      if (reservedBytes + need > capacityBytes) {
        return { ok: false, reason: 'temp_space_insufficient', id,
          requestedBytes: need, reservedBytes, capacityBytes,
          shortfallBytes: reservedBytes + need - capacityBytes };
      }
      active.set(id, need);
      reservedBytes += need;
      return { ok: true, id, reservedBytes };
    },
    release(id) {
      const need = active.get(id);
      if (need === undefined) return false;
      active.delete(id);
      reservedBytes -= need;
      return true;
    },
  };
}

// ===== 流式写入缓冲：驻留内存有硬上界 =====

// 把任意字节块攒成不超过 bufferBytes 的批再交给 sink.write。
// 暴露 peakPendingBytes 供测试/观测证明内存不随文件大小增长。
export function createBufferedSink({ write, bufferBytes = BUFFER_BYTES } = {}) {
  if (typeof write !== 'function') throw new TypeError('write 必须是函数');
  if (!Number.isInteger(bufferBytes) || bufferBytes <= 0) throw new RangeError('bufferBytes 必须是正整数');
  let pending = Buffer.alloc(0);
  let peakPendingBytes = 0;
  let flushedBytes = 0;
  let writeCount = 0;

  function account() {
    if (pending.length > peakPendingBytes) peakPendingBytes = pending.length;
  }
  async function flush() {
    if (pending.length === 0) return;
    const batch = pending;
    pending = Buffer.alloc(0);
    await write(batch);
    flushedBytes += batch.length;
    writeCount += 1;
  }
  async function push(chunk) {
    let buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    while (buf.length > 0) {
      const room = bufferBytes - pending.length;
      if (buf.length >= room) {
        pending = Buffer.concat([pending, buf.subarray(0, room)]);
        account();
        await flush();
        buf = buf.subarray(room);
      } else {
        pending = Buffer.concat([pending, buf]);
        account();
        buf = Buffer.alloc(0);
      }
    }
  }
  async function close() {
    await flush();
    return { flushedBytes, writeCount, peakPendingBytes };
  }
  return { push, flush, close, get pendingBytes() { return pending.length; }, get peakPendingBytes() { return peakPendingBytes; }, get flushedBytes() { return flushedBytes; }, get writeCount() { return writeCount; } };
}

// 把 Buffer / Uint8Array / Node Readable / 异步字节迭代器统一成异步 Buffer 块流。
export async function* toChunkSource(input) {
  if (input == null) throw new TypeError('上传内容不能为空');
  if (Buffer.isBuffer(input) || input instanceof Uint8Array) {
    yield Buffer.isBuffer(input) ? input : Buffer.from(input);
    return;
  }
  if (typeof input[Symbol.asyncIterator] === 'function') {
    for await (const chunk of input) {
      yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    }
    return;
  }
  if (typeof input[Symbol.iterator] === 'function') {
    for (const chunk of input) yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    return;
  }
  if (typeof input === 'string') { yield Buffer.from(input, 'utf8'); return; }
  throw new TypeError('不支持的上传内容类型');
}

// 把一个大 Buffer 按 chunkSize 切成块流（测试与探针用）。
export async function* bufferChunks(buffer, chunkSize = BUFFER_BYTES) {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  for (let offset = 0; offset < buf.length; offset += chunkSize) {
    yield buf.subarray(offset, Math.min(buf.length, offset + chunkSize));
  }
}

export async function sha256Bytes(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

// ===== 内容寻址存储：同一份内容 => 同一个 key/路径/结果 =====

export function createContentStore({ dataDir, fsImpl = fsp } = {}) {
  if (!dataDir) throw new RangeError('dataDir 不能为空');
  const index = new Map(); // digest -> record

  function keyFor(digest) { return `uploads/${digest.slice(0, 2)}/${digest}`; }
  function pathFor(digest) { return path.join(dataDir, digest.slice(0, 2), digest); }

  async function promote(tempPath, finalPath) {
    try {
      await fsImpl.rename(tempPath, finalPath);
    } catch (err) {
      // 临时目录与数据目录在不同分区时 rename 报 EXDEV：退化为复制后删临时文件
      if (err?.code !== 'EXDEV') throw err;
      await fsImpl.copyFile(tempPath, finalPath);
      await fsImpl.rm(tempPath, { force: true });
    }
  }

  // 定稿一个已流式写完、哈希已算好的临时文件。
  async function commit({ digest, size, tempPath }) {
    if (!/^[0-9a-f]{64}$/.test(digest)) throw new RangeError('digest 必须是 sha256 hex');
    const finalPath = pathFor(digest);
    await fsImpl.mkdir(path.dirname(finalPath), { recursive: true });
    let existed = false;
    try {
      await fsImpl.access(finalPath);
      existed = true;
    } catch { /* 不存在是正常路径 */ }
    if (existed) {
      // 同一份文件第二次上传：目标对象已在，丢掉这次的临时副本，结果指向同一对象
      if (tempPath) await fsImpl.rm(tempPath, { force: true }).catch(() => {});
    } else {
      await promote(tempPath, finalPath);
    }
    const record = { digest, size, key: keyFor(digest), path: finalPath, deduped: existed || index.has(digest) };
    index.set(digest, record);
    return record;
  }

  return {
    keyFor, pathFor, commit,
    has: (digest) => index.has(digest),
    get: (digest) => index.get(digest) ?? null,
    records: () => [...index.values()],
  };
}

// ===== 上传网关：把准入、预留、流式、哈希、定稿串成一条链路 =====

export function createUploadGate(options = {}) {
  const policy = createUploadPolicy(options.policy ?? {});
  const fsImpl = options.fs ?? fsp;
  const store = options.store ?? createContentStore({ dataDir: policy.dataDir, fsImpl });
  // 临时分区可用字节；生产可传 readFreeBytes(tempDir) 的结果，测试可传固定值。
  // 不传则台账不按容量拦截（部署前仍应跑 checkTempCapacity）。
  const capacityBytes = Number.isInteger(options.tempFreeBytes)
    ? options.tempFreeBytes
    : (Number.isInteger(options.tempCapacityBytes) ? options.tempCapacityBytes : Number.MAX_SAFE_INTEGER);
  const ledger = options.ledger ?? createTempLedger({ capacityBytes, maxFileBytes: policy.maxFileBytes });
  let uploadSeq = 0;
  let activeUploads = 0;

  // 部署前容量预检（用真实 statfs 或注入的 freeBytes）。
  async function preflightTemp({ freeBytes } = {}) {
    const free = freeBytes ?? (await readFreeBytes(policy.tempDir, fsImpl).catch(() => null));
    if (free == null) return { ok: true, skipped: true, reason: 'free-space-unavailable', requiredBytes: policy.tempReserveBytes };
    return checkTempCapacity({ freeBytes: free, policy });
  }

  // 并发槽位：在途上传不超过 policy.concurrency，于是各流缓冲之和才有上界
  // 并发数 × bufferBytes；超槽位在入口直接拒绝，不占文件句柄与磁盘。
  async function upload(input, opts = {}) {
    if (activeUploads >= policy.concurrency) {
      return { ok: false, reason: 'concurrency-limit', concurrency: policy.concurrency, active: activeUploads };
    }
    activeUploads += 1;
    try {
      return await uploadOnce(input, opts);
    } finally {
      activeUploads -= 1;
    }
  }

  // input：Buffer / Readable / 异步块流。declaredBytes 是 Content-Length，用于读体之前先拦。
  async function uploadOnce(input, opts = {}) {
    const limit = opts.limitBytes ?? policy.maxFileBytes;
    const declaredBytes = opts.declaredBytes == null ? null : Number(opts.declaredBytes);
    if (declaredBytes != null && (!Number.isInteger(declaredBytes) || declaredBytes < 0)) {
      return { ok: false, reason: 'bad_declared_length' };
    }
    // 应用层校验：和网关同一个值（policy.maxFileBytes），两处一致时这里是第二道防线。
    if (declaredBytes != null && declaredBytes > limit) {
      return { ok: false, reason: 'file_too_large', layer: 'app', bytes: declaredBytes, size: declaredBytes, limit, over: declaredBytes - limit };
    }

    const uploadId = opts.uploadId ?? `up-${process.pid}-${(uploadSeq += 1)}-${crypto.randomBytes(6).toString('hex')}`;
    const reserved = ledger.acquire(uploadId, declaredBytes ?? limit);
    if (!reserved.ok) return { ok: false, ...reserved, layer: 'storage' };

    const tempDir = opts.tempDir ?? policy.tempDir;
    const tempPath = opts.tempPath ?? path.join(tempDir, `${uploadId}.part`);
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    let fileHandle = null;
    let sink = null;
    try {
      await fsImpl.mkdir(tempDir, { recursive: true });
      fileHandle = await fsImpl.open(tempPath, 'wx'); // 独占创建，并发上传互不串文件
      let position = 0;
      sink = createBufferedSink({
        bufferBytes: policy.bufferBytes,
        write: async (batch) => {
          const written = await fileHandle.write(batch, 0, batch.length, position);
          position += written.bytesWritten ?? batch.length;
        },
      });

      let tooLarge = null;
      for await (const chunk of toChunkSource(input)) {
        bytes += chunk.length;
        hash.update(chunk);
        if (bytes > limit) {
          tooLarge = { reason: 'file_too_large', layer: 'app', bytes, limit, over: bytes - limit };
          break; // 立即停止读体，不再写
        }
        await sink.push(chunk);
        opts.onProgress?.({ bytes, limit, ratio: Math.min(1, bytes / limit) });
      }

      if (tooLarge) {
        await sink.close().catch(() => {});
        await fileHandle.close().catch(() => {});
        fileHandle = null;
        await fsImpl.rm(tempPath, { force: true }).catch(() => {});
        ledger.release(uploadId);
        return { ok: false, ...tooLarge, uploadId };
      }

      const flushed = await sink.close();
      await fileHandle.close();
      fileHandle = null;

      const digest = hash.digest('hex');
      const record = await store.commit({ digest, size: bytes, tempPath });
      ledger.release(uploadId);
      return {
        ok: true,
        uploadId,
        filename: opts.filename ?? 'upload.bin',
        bytes,
        digest,
        deduped: record.deduped,
        result: { digest, size: bytes, key: record.key, path: record.path },
        bufferBytes: policy.bufferBytes,
        peakPendingBytes: flushed.peakPendingBytes,
        peakMemoryEstimateBytes: policy.peakMemoryBytes,
      };
    } catch (err) {
      if (fileHandle) await fileHandle.close().catch(() => {});
      await fsImpl.rm(tempPath, { force: true }).catch(() => {});
      ledger.release(uploadId);
      return { ok: false, reason: 'stream_error', uploadId, error: err?.message ?? String(err) };
    }
  }

  return {
    policy,
    store,
    ledger,
    upload,
    activeUploads: () => activeUploads,
    preflightTemp,
    renderGateway: () => renderGatewayConfig(policy),
    renderApp: () => renderAppConfig(policy),
    auditDeployed: (actual) => auditLimits(actual),
    designNumbers: () => uploadDesignNumbers(policy),
    compareModes: (overrides) => compareUploadModes({
      fileBytes: policy.maxFileBytes,
      bufferBytes: policy.bufferBytes,
      concurrency: policy.concurrency,
      chunkSizeBytes: policy.chunkSizeBytes,
      ...overrides,
    }),
    createChunkSession: (sessionOpts = {}) => createChunkUploadSession({ ...sessionOpts, policy, fsImpl, store }),
  };
}

// 把上传网关包成一个最小 HTTP 服务：前置网关负责它前面的那层 body 上限，
// 这个进程内的应用校验是第二道、且与网关同源同值。
export function createUploadServer(options = {}) {
  const gate = createUploadGate(options);
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/upload') {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, reason: 'not_found' }));
      return;
    }
    const lengthHeader = req.headers['content-length'];
    const declaredBytes = lengthHeader != null && /^\d+$/.test(String(lengthHeader)) ? Number(lengthHeader) : null;
    gate.upload(req, { declaredBytes, filename: req.headers['x-filename'] ?? 'upload.bin' }).then((result) => {
      const status = result.ok ? 200
        : result.reason === 'file_too_large' ? 413
        : result.reason === 'temp_space_insufficient' ? 507
        : result.reason === 'concurrency-limit' ? 503
        : 400;
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
      // 超限且没读完请求体时，等响应发出后再销毁连接，避免客户端继续灌数据
      if (!result.ok && result.reason === 'file_too_large') res.on('finish', () => req.destroy());
    }).catch((err) => {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, reason: 'server_error', error: err?.message ?? String(err) }));
    });
  });
  return {
    server,
    gate,
    async listen(port = 0, host = '127.0.0.1') {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, resolve);
      });
      return server.address().port;
    },
    close() { return new Promise((resolve) => server.close(() => resolve())); },
  };
}

// ===== 分片上传：可续传、失败只重传一片、拼装后走同一个内容寻址存储 =====

export function createChunkUploadSession(options = {}) {
  const policy = createUploadPolicy(options.policy ?? {});
  const fsImpl = options.fs ?? fsp;
  const store = options.store ?? createContentStore({ dataDir: policy.dataDir, fsImpl });
  const totalBytes = Number(options.totalBytes);
  if (!Number.isInteger(totalBytes) || totalBytes <= 0) throw new RangeError('totalBytes 必须是正整数');
  const chunkSizeBytes = Number(options.chunkSizeBytes ?? policy.chunkSizeBytes);
  if (!Number.isInteger(chunkSizeBytes) || chunkSizeBytes <= 0) throw new RangeError('chunkSizeBytes 必须是正整数');
  const chunkCount = Math.ceil(totalBytes / chunkSizeBytes);
  const sessionId = options.sessionId ?? `chunk-${crypto.randomBytes(6).toString('hex')}`;
  // 分片落到暂存目录而不是堆在内存：会话常驻的只有每片元数据，拼装时一次读一片。
  const stagingDir = options.stagingDir ?? path.join(policy.tempDir, 'chunks', sessionId);
  const parts = new Map(); // index -> { length, digest, file }

  function rangeOf(index) {
    const from = index * chunkSizeBytes;
    return { index, from, to: Math.min(totalBytes, from + chunkSizeBytes), length: Math.min(chunkSizeBytes, totalBytes - from) };
  }
  function ranges() { return Array.from({ length: chunkCount }, (_, i) => rangeOf(i)); }
  function partFile(index) { return path.join(stagingDir, `${index}.part`); }
  function missingIndexes() { return ranges().filter((r) => !parts.has(r.index)).map((r) => r.index); }

  // 收一片：校验序号与长度、算片摘要，落暂存文件。重复收同一片按覆盖处理（重试安全）。
  async function receiveChunk(index, data, { digest } = {}) {
    if (!Number.isInteger(index) || index < 0 || index >= chunkCount) {
      return { ok: false, reason: 'bad_chunk_index', index, chunkCount };
    }
    const expected = rangeOf(index);
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    if (buf.length !== expected.length) {
      return { ok: false, reason: 'bad_chunk_length', index, expectedLength: expected.length, actualLength: buf.length };
    }
    const actualDigest = crypto.createHash('sha256').update(buf).digest('hex');
    if (digest != null && digest !== actualDigest) {
      return { ok: false, reason: 'chunk_digest_mismatch', index, expectedDigest: digest, actualDigest };
    }
    await fsImpl.mkdir(stagingDir, { recursive: true });
    await fsImpl.writeFile(partFile(index), buf);
    parts.set(index, { length: buf.length, digest: actualDigest, file: partFile(index) });
    return { ok: true, index, received: parts.size, missing: missingIndexes() };
  }

  // 收齐后按序号从暂存目录逐片读出、顺序拼装到临时文件，边拼边算整文件哈希，再定稿进内容存储。
  async function complete({ expectedDigest = null, tempDir = policy.tempDir, cleanupStaging = true } = {}) {
    const missing = missingIndexes();
    if (missing.length) return { ok: false, reason: 'chunks_missing', missing, received: parts.size, chunkCount };
    await fsImpl.mkdir(tempDir, { recursive: true });
    const tempPath = path.join(tempDir, `chunk-assembly-${crypto.randomBytes(6).toString('hex')}.part`);
    const hash = crypto.createHash('sha256');
    let fileHandle = null;
    try {
      fileHandle = await fsImpl.open(tempPath, 'wx');
      let position = 0;
      let size = 0;
      for (const r of ranges()) {
        const chunk = await fsImpl.readFile(partFile(r.index)); // 一次只驻留一个片
        hash.update(chunk);
        size += chunk.length;
        const written = await fileHandle.write(chunk, 0, chunk.length, position);
        position += written.bytesWritten ?? chunk.length;
      }
      await fileHandle.close();
      fileHandle = null;
      const digest = hash.digest('hex');
      if (expectedDigest != null && expectedDigest !== digest) {
        await fsImpl.rm(tempPath, { force: true }).catch(() => {});
        return { ok: false, reason: 'digest_mismatch', expectedDigest, actualDigest: digest };
      }
      const record = await store.commit({ digest, size, tempPath });
      if (cleanupStaging) await fsImpl.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      return { ok: true, mode: 'chunked', sessionId, chunkCount, digest, size, deduped: record.deduped,
        result: { digest, size, key: record.key, path: record.path } };
    } catch (err) {
      if (fileHandle) await fileHandle.close().catch(() => {});
      await fsImpl.rm(tempPath, { force: true }).catch(() => {});
      return { ok: false, reason: 'assembly_error', error: err?.message ?? String(err) };
    }
  }

  return { sessionId, stagingDir, chunkCount, chunkSizeBytes, totalBytes, ranges, rangeOf,
    receiveChunk, complete, missingIndexes, has: (i) => parts.has(i), receivedCount: () => parts.size };
}

// ===== 整文件 vs 分片：各算一次峰值内存与失败重传量，按这两项排序 =====

export function compareUploadModes(options = {}) {
  const fileBytes = Number(options.fileBytes ?? MAX_FILE_BYTES);
  const bufferBytes = Number(options.bufferBytes ?? BUFFER_BYTES);
  const concurrency = Number(options.concurrency ?? MAX_CONCURRENCY);
  const chunkSizeBytes = Number(options.chunkSizeBytes ?? CHUNK_SIZE_BYTES);
  for (const [key, value] of [['fileBytes', fileBytes], ['bufferBytes', bufferBytes], ['concurrency', concurrency], ['chunkSizeBytes', chunkSizeBytes]]) {
    if (!Number.isInteger(value) || value <= 0) throw new RangeError(`compareUploadModes: ${key} 必须是正整数`);
  }
  const chunkCount = Math.ceil(fileBytes / chunkSizeBytes);

  const rows = [
    {
      mode: 'whole-file',
      label: '整文件上传',
      resumable: false,
      chunkCount: 1,
      // 旧实现把整个请求体读进内存：每个并发连接驻留整个文件
      peakMemoryBytes: concurrency * fileBytes,
      // 任何一次失败都要重传整个文件
      retransmitBytesOnFailure: fileBytes,
      note: '实现简单，但内存随文件大小线性增长，失败重传全部',
    },
    {
      mode: 'chunked',
      label: '分片上传',
      resumable: true,
      chunkCount,
      // 分片模式每个在途分片只驻留一个片；服务端再用固定缓冲流式落盘时实际上界更低
      peakMemoryBytes: concurrency * chunkSizeBytes,
      streamingFloorBytes: peakMemoryBytes({ concurrency, bufferBytes }),
      // 失败只重传当前这一片
      retransmitBytesOnFailure: chunkSizeBytes,
      note: '复杂一些，但内存按片有界、可续传、失败只重传一片',
    },
  ];
  rows.sort((a, b) => a.peakMemoryBytes - b.peakMemoryBytes || a.retransmitBytesOnFailure - b.retransmitBytesOnFailure);
  rows.forEach((row, index) => { row.rank = index + 1; });
  const whole = rows.find((r) => r.mode === 'whole-file');
  const chunked = rows.find((r) => r.mode === 'chunked');
  return {
    rows,
    recommended: rows[0].mode,
    memoryReductionFactor: whole.peakMemoryBytes / chunked.peakMemoryBytes,
    retransmitReductionFactor: whole.retransmitBytesOnFailure / chunked.retransmitBytesOnFailure,
    // 若分片服务端也走固定缓冲流式写入，峰值内存进一步降到 并发×缓冲区
    streamingMemoryFloorBytes: chunked.streamingFloorBytes,
  };
}

// 网关上限的取舍量化：上限越大，单请求允许的体越大、网关暴露面（缓冲/带宽/滥用面）线性越大。
export function gatewayTradeoff({ maxFileBytes = MAX_FILE_BYTES, referenceBytes = MiB } = {}) {
  const limit = Number(maxFileBytes);
  if (!Number.isInteger(limit) || limit <= 0) throw new RangeError('maxFileBytes 必须是正整数');
  return {
    maxFileBytes: limit,
    exposureInReferenceUnits: limit / referenceBytes,
    alignedWithApp: true,
    oversizedFallback: 'chunked-upload',
    decision: '上限按业务允许的最大文件设定并与应用同源；更大的文件用分片上传兜底，而不是继续调大网关',
  };
}
