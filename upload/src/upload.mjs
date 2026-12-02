
// 前端上传：分片、并发、暂停恢复、进度
export function createUploader({ chunkSize = 1024, concurrency = 2 } = {}) {
  let sent = 0;
  let failed = 0;
  const done = new Set();
  return {
    chunks(total) {
      const out = [];
      for (let i = 0; i < total; i += chunkSize) out.push({ index: out.length, from: i, to: Math.min(total, i + chunkSize) });
      return out;
    },
    // 并发上传：同时最多 concurrency 个，失败的不阻塞其他
    async run(total, send) {
      const list = this.chunks(total);
      let cursor = 0;
      const worker = async () => {
        while (cursor < list.length) {
          const c = list[cursor++];
          try { await send(c); done.add(c.index); sent++; }
          catch { failed++; }
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, list.length) }, worker));
      return { ok: failed === 0, sent, failed, total: list.length };
    },
    // 恢复：只知道哪些片成功了，跳过它们
    resume(list, send) {
      const pending = list.filter((c) => !done.has(c.index));
      return { pending: pending.length, send };
    },
    progress() { return { sent, failed, done: done.size }; },
  };
}

// 进度百分比：失败的不算完成，否则进度条会撒谎
export function percent(doneCount, failedCount, total) {
  if (total <= 0) return 0;
  const ok = Math.max(0, doneCount || 0);
  return Math.min(100, Math.round((ok / total) * 100));
}
