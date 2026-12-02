
// 数据导出：分批、断点续传、格式、大小上限
export function createExporter({ batchSize = 100, maxBytes = 1_000_000 } = {}) {
  const batches = [];
  let cursor = 0;
  let bytes = 0;
  return {
    // 分批拉取，每批的边界由 batchSize 定出
    async run(fetchBatch, serialize) {
      let total = 0;
      while (true) {
        const rows = await fetchBatch(cursor, batchSize);
        if (!rows.length) break;
        const chunk = serialize(rows);
        const size = Buffer.byteLength(chunk, 'utf8');
        if (bytes + size > maxBytes) return { ok: false, reason: 'too_large', batches: batches.length };
        batches.push(chunk);
        bytes += size;
        total += rows.length;
        cursor += rows.length;
        if (rows.length < batchSize) break;
      }
      return { ok: true, total, bytes, batches: batches.length };
    },
    // 断点：导出中断后从 cursor 继续，不重头
    get checkpoint() { return cursor; },
    resumeFrom(c) {
      if (!Number.isInteger(c) || c < 0) return false;
      cursor = c;
      return true;
    },
    result() { return batches.join(''); },
    reset() { batches.length = 0; cursor = 0; bytes = 0; },
  };
}

// CSV 转义：字段里有逗号、引号、换行都要包起来
export function csvCell(v) {
  const s = String(v ?? '');
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
