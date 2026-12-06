// 文件下载：分片流式读取、结束判断、断点续传、完整性校验、自适应分片、文件名编码
import { createHash } from 'node:crypto';

// ---------- 校验算法 ----------

const CRC32C_POLY = 0x82f63b78;
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ CRC32C_POLY : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

// 小文件用强的 sha256，大文件用快的 crc32c：完整性校验不能成为大文件的瓶颈
export const STRONG_LIMIT = 4 * 1024 * 1024;

export function selectChecksum(size, { strongLimit = STRONG_LIMIT } = {}) {
  return size <= strongLimit ? 'sha256' : 'crc32c';
}

export function createHasher(algorithm) {
  if (algorithm === 'sha256') {
    const h = createHash('sha256');
    return {
      algorithm,
      update(data) { h.update(data); return this; },
      hex() { return h.digest('hex'); },
    };
  }
  if (algorithm === 'crc32c') {
    let crc = 0xffffffff;
    return {
      algorithm,
      update(data) {
        const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
        for (let i = 0; i < buf.length; i++) {
          crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
        }
        return this;
      },
      hex() { return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0'); },
    };
  }
  throw new TypeError(`不支持的校验算法: ${algorithm}`);
}

// 一次性算完，用于客户端下载后的自检
export function checksumOf(data, size = data.length, opts = {}) {
  const algorithm = selectChecksum(size, opts);
  return { algorithm, value: createHasher(algorithm).update(data).hex() };
}

// 客户端拿服务端响应头里的校验值核对：长度和内容两项都要对
export function verifyDownload(data, { algorithm, expected, total } = {}) {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  const actual = createHasher(algorithm).update(buf).hex();
  const lengthOk = total == null || buf.length === total;
  const checksumOk = expected != null && actual === expected;
  return { ok: lengthOk && checksumOk, lengthOk, checksumOk, algorithm, actual, expected, bytes: buf.length };
}

// ---------- 文件名 ----------

// RFC 5987：filename* 带 UTF-8 百分号编码，避免中文被浏览器存成乱码；
// filename 留 ASCII 回退，给不认 filename* 的老客户端。
export function contentDisposition(name, { fallback = 'download' } = {}) {
  const raw = String(name ?? '').replace(/[\r\n]/g, '');
  const safe = raw.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_').trim() || fallback;
  const encoded = encodeURIComponent(raw || fallback)
    .replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${safe}"; filename*=UTF-8''${encoded}`;
}

// ---------- 断点续传边界 ----------

// offset 是客户端声称已下载的字节数。offset >= total 不是“已完成”，而是越界，
// 必须拒绝（416），否则服务端会发出 0 字节，客户端把它当成完整文件合并。
export function checkResume(offset, total) {
  if (!Number.isInteger(offset) || offset < 0) {
    return { ok: false, status: 400, reason: 'bad_offset', offset, total, sent: 0 };
  }
  if (offset >= total) {
    return { ok: false, status: 416, reason: 'range_not_satisfiable', offset, total, sent: 0 };
  }
  return {
    ok: true,
    status: offset > 0 ? 206 : 200,
    from: offset,
    length: total - offset,
    total,
  };
}

// ---------- 自适应分片 ----------

function clampChunk(n, min, max) {
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function successRate(recent = []) {
  if (!recent.length) return 1;
  let ok = 0;
  for (const r of recent) if (r && (r.ok === undefined ? true : r.ok)) ok++;
  return ok / recent.length;
}

// 看最近几次请求的成功率：网络好就放大分片（少发请求），失败多就缩小（重传便宜）
export function nextChunkSize(current, recent = [], {
  min = 16 * 1024,
  max = 8 * 1024 * 1024,
  window = 8,
  growAt = 0.9,
  shrinkAt = 0.6,
} = {}) {
  const list = [...recent].slice(-window);
  const rate = successRate(list);
  let next = current;
  if (list.length) {
    if (rate >= growAt) next = current * 2;
    else if (rate < shrinkAt) next = current / 2;
  }
  return clampChunk(next, min, max);
}

// ---------- 流式读取与结束判断 ----------

// total 必须一开始就从对象存储元数据取到，不能靠分片大小估算。
// 循环只看实际读到的字节：sent === total - from 才结束，最后一片不足整片也准确。
export async function streamDownload({
  total,
  read,
  send,
  chunkSize = 64 * 1024,
  from = 0,
  resume = false,
} = {}) {
  if (!Number.isInteger(total) || total < 0) {
    return { ok: false, status: 400, reason: 'bad_total', sent: 0, total };
  }
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    return { ok: false, status: 400, reason: 'bad_chunk_size', sent: 0, total };
  }
  if (resume || from > 0) {
    const check = checkResume(from, total);
    if (!check.ok) return { ...check, total };
  }

  let sent = 0;
  const remaining = total - from;
  while (sent < remaining) {
    const want = Math.min(chunkSize, remaining - sent);
    const got = await read(from + sent, want);
    if (!got || got.length === 0) {
      return { ok: false, status: 500, reason: 'short_read', sent, from, total };
    }
    // 实际长度可能小于 want（例如最后一片），按实际字节推进，不按 want 估算
    const bytes = got.length > want ? got.subarray(0, want) : got;
    await send(bytes);
    sent += bytes.length;
  }
  return { ok: true, status: from > 0 ? 206 : 200, sent, from, total };
}

// ---------- 两种模式的取舍 ----------

// 边读边发：内存 O(分片)，结束/续传/校验都要自己处理；
// 整块读出：内存 O(文件)，逻辑简单，但大文件会撑不住。
export function compareTransferModes(total, chunkSize = 64 * 1024, { memoryBudget = 64 * 1024 * 1024 } = {}) {
  const streaming = {
    mode: 'streaming',
    memoryBytes: Math.min(total, chunkSize),
    complexity: 4,
    notes: '内存与分片同阶；需处理结束判断、续传边界、流式校验',
  };
  const buffered = {
    mode: 'buffered',
    memoryBytes: total,
    complexity: 2,
    notes: '整块读出后一次发送；逻辑简单，但内存随文件线性增长',
  };
  // 只有文件小到一片就能装下时，整块读出的内存劣势才消失，此时选更简单的；
  // 其余情况内存是数量级的差距，流式优先。
  const chosen = total <= chunkSize ? 'buffered' : 'streaming';
  return {
    streaming,
    buffered,
    chosen,
    memoryBudget,
    bufferedFitsBudget: total <= memoryBudget,
    reason: chosen === 'streaming'
      ? '分片以上的文件整块读会随大小线性占内存，流式内存有上界'
      : '单分片即可装下，两种模式内存相同，整块读出实现更简单',
  };
}

// ---------- 下载会话 ----------

export function createDownloader({
  total,
  name = 'download',
  checksum,
  algorithm = checksum ? selectChecksum(total) : undefined,
  chunkSize = 64 * 1024,
  minChunk = 16 * 1024,
  maxChunk = 8 * 1024 * 1024,
  window = 8,
} = {}) {
  if (!Number.isInteger(total) || total < 0) {
    throw new TypeError('total 必须在开始时就已知，不能边读边猜');
  }
  let chunk = clampChunk(chunkSize, minChunk, maxChunk);
  const recent = [];

  const api = {
    get total() { return total; },
    get chunkSize() { return chunk; },
    get algorithm() { return algorithm; },
    get recent() { return [...recent]; },

    headers(from = 0) {
      const h = {
        'Content-Length': String(Math.max(0, total - from)),
        'Content-Type': 'application/octet-stream',
        'Accept-Ranges': 'bytes',
        'Content-Disposition': contentDisposition(name),
      };
      if (from > 0) h['Content-Range'] = `bytes ${from}-${total - 1}/${total}`;
      if (checksum) h['X-Content-Checksum'] = `${algorithm}:${checksum}`;
      return h;
    },

    // 自适应依据：每次请求成功后记录，滑动窗口内的成功率决定下一次分片大小
    record(ok) {
      recent.push(ok && (ok.ok === undefined ? true : ok.ok));
      if (recent.length > window) recent.shift();
      chunk = nextChunkSize(chunk, recent, { min: minChunk, max: maxChunk, window });
      return chunk;
    },

    // from 为 null 表示完整下载；给了 from 就是续传，越界先拒绝，不进入读取循环
    async serve({ read, send, from = null } = {}) {
      if (from != null) {
        const check = checkResume(from, total);
        if (!check.ok) return { ...check, sent: 0, total, headers: {} };
      }
      const start = from ?? 0;
      const result = await streamDownload({
        total, read, send, chunkSize: chunk, from: start, resume: from != null,
      });
      if (!result.ok) {
        if (result.reason !== 'range_not_satisfiable' && result.reason !== 'bad_offset') {
          api.record(false);
        }
        return result;
      }
      api.record(true);
      return { ...result, headers: api.headers(start) };
    },

    // 客户端下载完成后用响应头里的算法与校验值自检
    verify(data) {
      if (!checksum) return { ok: false, reason: 'no_checksum', bytes: data.length };
      return verifyDownload(data, { algorithm, expected: checksum, total });
    },
  };
  return api;
}

// 文件内容校验值：同一个文件两次算出同样的值，作为响应头提前给出
export function checksumForFile(data, opts = {}) {
  const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  const selected = checksumOf(buf, buf.length, opts);
  return { ...selected, total: buf.length };
}
