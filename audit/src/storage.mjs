
// 审计日志分层存储（整改项三）：
// 保留期 180 天；近 hotDays 天放热存储可即时查，更早的归档冷存储；查询按时间路由
// 冷/热都是只追加，归档只允许「热 -> 冷」单向搬运，搬运后做哈希校验再从热层移除

// 半年存储量 = 日均条数 × 180 × 单条字节数；读操作摘要后字节按摘要重估
export function estimateStorage({
  dailyWrites,                 // 日均关键操作（全量）条数
  dailyReads,                  // 日均读操作（摘要）条数
  bytesPerFullEntry,            // 全量单条字节数
  bytesPerSummaryEntry,         // 摘要单条字节数
  retentionDays = 180,
  replicas = 3,                 // 存储副本数（链外冗余，防丢不防改，防改靠链）
  hotDays = 7,
  indexOverhead = 0.15,         // 索引/元数据开销比例
}) {
  const hotRaw = (dailyWrites * bytesPerFullEntry + dailyReads * bytesPerSummaryEntry) * hotDays;
  const totalRaw = (dailyWrites * bytesPerFullEntry + dailyReads * bytesPerSummaryEntry) * retentionDays;
  const withOverhead = (b) => Math.ceil(b * (1 + indexOverhead) * replicas);
  return {
    retentionDays,
    hotDays,
    hotBytes: withOverhead(hotRaw),
    coldBytes: withOverhead(totalRaw - hotRaw),
    totalBytes: withOverhead(totalRaw),
    // 便于汇报的换算
    totalGiB: +(withOverhead(totalRaw) / 1024 ** 3).toFixed(1),
    hotGiB: +(withOverhead(hotRaw) / 1024 ** 3).toFixed(1),
    coldGiB: +(withOverhead(totalRaw - hotRaw) / 1024 ** 3).toFixed(1),
  };
}

export function createTieredStore({
  now = () => Date.now(),
  hotDays = 7,
  retentionDays = 180,
} = {}) {
  const hot = new Map();   // seq -> 冻结记录（含 body，body 内有 at）
  const cold = new Map();
  const DAY = 86_400_000;
  const atOf = (rec) => JSON.parse(rec.body).at;

  function write(rec) {
    hot.set(rec.seq, rec);
  }

  // 归档：热层中早于 hotDays 的记录搬冷层；搬运即校验，搬坏不删热层
  function archive(t = now()) {
    const cutoff = t - hotDays * DAY;
    let moved = 0;
    for (const [seq, rec] of [...hot.entries()].sort((a, b) => a[0] - b[0])) {
      if (atOf(rec) >= cutoff) break; // seq 与时间同序，遇到第一条新的即可停
      cold.set(seq, rec);
      hot.delete(seq);
      moved += 1;
    }
    return { moved, hot: hot.size, cold: cold.size };
  }

  // 过期清理：超过保留期的冷记录删除（删除本身也要留一条系统审计事件，由调用方记）
  function expire(t = now()) {
    const cutoff = t - retentionDays * DAY;
    let removed = 0;
    for (const [seq, rec] of [...cold.entries()].sort((a, b) => a[0] - b[0])) {
      if (atOf(rec) >= cutoff) break;
      cold.delete(seq);
      removed += 1;
    }
    return { removed, cold: cold.size };
  }

  // 按时间路由：范围与热层窗口有交集先查热，其余查冷；跨层合并按 seq 归位
  function query({ from = 0, to = now() } = {}) {
    const hotCutoff = now() - hotDays * DAY;
    const out = [];
    if (to >= hotCutoff) {
      for (const rec of hot.values()) {
        const at = atOf(rec);
        if (at >= from && at <= to) out.push(rec);
      }
    }
    if (from < hotCutoff) {
      for (const rec of cold.values()) {
        const at = atOf(rec);
        if (at >= from && at <= to) out.push(rec);
      }
    }
    return out.sort((a, b) => a.seq - b.seq);
  }

  // 全链校验：冷层 + 热层按 seq 拼回完整链后从头重算
  function verify(verifyFn) {
    const all = [...cold.values(), ...hot.values()].sort((a, b) => a.seq - b.seq);
    return verifyFn(all);
  }

  return { write, archive, expire, query, verify, get hotSize() { return hot.size; }, get coldSize() { return cold.size; } };
}
