
// 异步导出任务：提交即返回任务 id，后台跑、前端轮询、完成后拿有时效的下载链接
// 与 export.mjs 的分批引擎配合：本模块负责任务化、持久化、去重、估算、签名
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { writeFile, readFile, readdir, rename, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

const b64url = (buf) => Buffer.from(buf).toString('base64url');

// ---- 1. 去重键：用户 + 规范化后的导出条件做哈希，同条件重放命中同一任务 ----
// 键里只放影响结果的字段；分页游标、点击时间这类易变字段不能进来，否则永远去重失败
export function canonicalize(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return '[' + v.map(canonicalize).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canonicalize(v[k])).join(',') + '}';
}

export function dedupeKey(userId, conditions) {
  return b64url(createHash('sha256').update(userId + '|' + canonicalize(conditions)).digest());
}

// ---- 2. 耗时估算：行数 × 单行处理 + 传输 + 批数 × 单批 DB 往返 + 固定开销 ----
// T(n) = c + n·r + n·b/B + ceil(n/k)·d
//   r 单行端到端处理（取数分摊+序列化+写盘），b 单行平均字节，B 出口带宽
//   k 批大小，d 单批 DB 往返延迟（按批发生、不随行数线性，漏掉它小数据量必失真）
// 实测锚点（本机，见 artifacts/calibrate.mjs）：纯 CSV 序列化 0.4µs/行，
// 含分批拉取/每批落盘/制品追加的完整任务 0.5~1µs/行；
// r 取 1µs/行贴实测，DB 成本由 d 独立刻画，不再混进 r 里
export const DEFAULT_ESTIMATE = {
  perRowMs: 0.001,
  rowBytes: 64,
  bandwidthBps: 10 * 1024 * 1024,
  fixedMs: 200,
  batchSize: 1000,
  dbMsPerBatch: 4,
};

export function estimateMs(rows, {
  perRowMs = DEFAULT_ESTIMATE.perRowMs,
  rowBytes = DEFAULT_ESTIMATE.rowBytes,
  bandwidthBps = DEFAULT_ESTIMATE.bandwidthBps,
  fixedMs = DEFAULT_ESTIMATE.fixedMs,
  batchSize = DEFAULT_ESTIMATE.batchSize,
  dbMsPerBatch = DEFAULT_ESTIMATE.dbMsPerBatch,
} = {}) {
  if (!(rows >= 0)) return NaN;
  const batches = batchSize > 0 ? Math.ceil(rows / batchSize) : 0;
  const transferMs = (rows * rowBytes) / bandwidthBps * 1000;
  return Math.round(fixedMs + rows * perRowMs + transferMs + batches * dbMsPerBatch);
}

// 同步/异步分界：可接受的同步等待时长内最多多少行。
// 估算式对 n 分段线性（每跨一个批次边界跳一次 d），逐批逼近求最大可行 n。
// 默认 L=5s：同步请求不该按页面超时（30s）设计
export function syncRowLimit({ syncLimitMs = 5_000, ...cfg } = {}) {
  const o = { ...DEFAULT_ESTIMATE, ...cfg };
  if (o.fixedMs >= syncLimitMs) return 0;
  let n = 0;
  // 大步长：在每个批次容量上试探，估算不超时就收下
  for (let batches = 1; ; batches++) {
    const candidate = batches * o.batchSize;
    if (estimateMs(candidate, o) > syncLimitMs) {
      // 落在第 batches 批内，逐行回退找边界
      let hi = candidate;
      while (hi > n && estimateMs(hi, o) > syncLimitMs) hi--;
      return hi;
    }
    n = candidate;
    if (batches > 1_000_000) return n; // 安全阀
  }
}

// ---- 3. 下载链接有效期：取「点击→实际下载」耗时的高分位，再留一档余量 ----
// 太短用户来不及，太长链接被传播；默认 p95 向上取整到 5 分钟，再夹在 [5m, 24h]
export function linkTtlMs(latenciesMs, { quantile = 0.95, margin = 1.25, minMs = 5 * 60_000, maxMs = 24 * 3600_000 } = {}) {
  const xs = [...latenciesMs].filter((x) => Number.isFinite(x) && x >= 0).sort((a, b) => a - b);
  if (!xs.length) return minMs;
  const idx = Math.min(xs.length - 1, Math.ceil(quantile * xs.length) - 1);
  return Math.min(maxMs, Math.max(minMs, Math.ceil((xs[idx] * margin) / 60_000) * 60_000));
}

// ---- 4. 签名下载链接：无状态令牌，自身带过期时间，不依赖服务端会话 ----
export function signDownloadUrl(taskId, userId, expiresAt, secret, base = '/download') {
  const payload = `${taskId}.${userId}.${expiresAt}`;
  const sig = b64url(createHmac('sha256', secret).update(payload).digest());
  return `${base}/${taskId}?u=${encodeURIComponent(userId)}&e=${expiresAt}&s=${sig}`;
}

export function verifyDownloadToken({ taskId, userId, expiresAt, sig, secret, now = Date.now() }) {
  if (!taskId || !userId || !sig) return { ok: false, reason: 'malformed' };
  if (!Number.isInteger(expiresAt) || expiresAt <= now()) return { ok: false, reason: 'expired' };
  const expect = b64url(createHmac('sha256', secret).update(`${taskId}.${userId}.${expiresAt}`).digest());
  const a = Buffer.from(sig), b = Buffer.from(expect);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'bad_signature' };
  return { ok: true };
}

// ---- 5. 任务存储：内存版 + 文件版；文件版重启后状态不丢 ----
export function createMemoryStore() {
  const map = new Map();
  return {
    async put(t) { map.set(t.id, { ...t }); return true; },
    async get(id) { const t = map.get(id); return t ? { ...t } : null; },
    async findByKey(key) { for (const t of map.values()) if (t.dedupeKey === key) return { ...t }; return null; },
    async all() { return [...map.values()].map((t) => ({ ...t })); },
  };
}

// 文件版：一个任务一个 JSON，写临时文件再 rename，保证崩溃不写坏
export function createFileStore(dir) {
  const f = (id) => path.join(dir, `task-${id}.json`);
  return {
    async init() { if (!existsSync(dir)) await mkdir(dir, { recursive: true }); },
    async put(t) {
      if (!existsSync(dir)) await mkdir(dir, { recursive: true });
      const tmp = path.join(dir, `.tmp-${process.pid}-${t.id}-${Date.now()}`);
      await writeFile(tmp, JSON.stringify(t));
      await rename(tmp, f(t.id));
      return true;
    },
    async get(id) {
      try { return JSON.parse(await readFile(f(id), 'utf8')); }
      catch { return null; }
    },
    async findByKey(key) {
      for (const t of await this.all()) if (t.dedupeKey === key) return t;
      return null;
    },
    async all() {
      if (!existsSync(dir)) return [];
      const out = [];
      for (const name of await readdir(dir)) {
        if (!name.startsWith('task-') || !name.endsWith('.json')) continue;
        try { out.push(JSON.parse(await readFile(path.join(dir, name), 'utf8'))); } catch { /* 坏文件跳过 */ }
      }
      return out;
    },
  };
}

// 重启恢复：上次没跑完的任务标 interrupted，可凭 cursor 断点续跑，而不是重头再来
export function recoverInterrupted(store, now = Date.now()) {
  return store.all().then((tasks) =>
    Promise.all(tasks.map((t) => {
      if (t.state === 'pending' || t.state === 'running') {
        t.state = 'interrupted';
        t.interruptedAt = now();
        return store.put(t).then(() => t);
      }
      return t;
    })));
}

// ---- 6. 任务执行器：复用 export.mjs 的分批拉取，按已处理行数推进进度 ----
export async function runExportTask(task, { fetchBatch, serialize, store, artifactStore, batchSize = 100, now = () => Date.now() }) {
  task.state = 'running';
  task.startedAt = task.startedAt ?? now();
  let cursor = task.cursor ?? 0;
  try {
    while (true) {
      const rows = await fetchBatch(cursor, batchSize, task.conditions);
      if (!rows.length) break;
      const chunk = serialize(rows);
      await artifactStore.append(task.id, chunk);
      cursor += rows.length;
      task.cursor = cursor;
      task.processedRows = cursor;
      task.percent = task.totalRows > 0 ? Math.min(99, Math.floor((cursor / task.totalRows) * 100)) : 0;
      await store.put(task); // 每批落盘：重启后从最近一批继续
      if (rows.length < batchSize) break;
    }
    task.state = 'done';
    task.percent = 100;
    task.finishedAt = now();
    task.bytes = await artifactStore.size(task.id);
    await store.put(task);
    return task;
  } catch (err) {
    task.state = 'failed';
    task.reason = String(err?.message ?? err);
    task.finishedAt = now();
    await store.put(task);
    return task;
  }
}

// 本地文件制品库：任务结果单独存放，和任务状态分开，便于按 TTL 清理
export function createFileArtifactStore(dir) {
  const f = (id) => path.join(dir, `export-${id}.csv`);
  return {
    async init() { if (!existsSync(dir)) await mkdir(dir, { recursive: true }); },
    async append(id, chunk) {
      if (!existsSync(dir)) await mkdir(dir, { recursive: true });
      const { createWriteStream } = await import('node:fs');
      await new Promise((res, rej) => {
        const s = createWriteStream(f(id), { flags: 'a' });
        s.end(chunk, (err) => (err ? rej(err) : res()));
      });
    },
    async size(id) {
      const { stat } = await import('node:fs/promises');
      try { return (await stat(f(id))).size; } catch { return 0; }
    },
    path: f,
  };
}

// 内存制品库，测试用
export function createMemoryArtifactStore() {
  const parts = new Map();
  return {
    async append(id, chunk) { parts.set(id, (parts.get(id) ?? '') + chunk); },
    async size(id) { return Buffer.byteLength(parts.get(id) ?? '', 'utf8'); },
    async read(id) { return parts.get(id) ?? ''; },
  };
}

let taskSeq = 0;
const newTaskId = () => `t_${Date.now().toString(36)}_${(taskSeq++).toString(36)}`;

// ---- 7. 导出任务管理器：去重 + 同步/异步分界 + 轮询视图 + 签名下载 ----
export function createExportManager({
  store = createMemoryStore(),
  artifactStore = createMemoryArtifactStore(),
  secret = 'change-me',
  perRowMs = DEFAULT_ESTIMATE.perRowMs,
  rowBytes = DEFAULT_ESTIMATE.rowBytes,
  bandwidthBps = DEFAULT_ESTIMATE.bandwidthBps,
  fixedMs = DEFAULT_ESTIMATE.fixedMs,
  batchSize = DEFAULT_ESTIMATE.batchSize,
  dbMsPerBatch = DEFAULT_ESTIMATE.dbMsPerBatch,
  syncLimitMs = 5_000,
  linkTtl = 10 * 60_000,
  now = () => Date.now(),
} = {}) {
  const estCfg = { perRowMs, rowBytes, bandwidthBps, fixedMs, batchSize, dbMsPerBatch };
  const est = (rows) => estimateMs(rows, estCfg);
  const limit = syncRowLimit({ syncLimitMs, ...estCfg });

  return {
    // 提交：同用户同条件的未完成任务直接复用；小导出走同步，大导出只入队返回 id
    async submit({ userId, conditions, totalRows, fetchBatch, serialize, batchSize = 100 }) {
      const key = dedupeKey(userId, conditions);
      const exist = await store.findByKey(key);
      if (exist && ['pending', 'running', 'done'].includes(exist.state)) {
        return { reused: true, mode: 'async', taskId: exist.id, state: exist.state, task: exist };
      }
      const task = {
        id: newTaskId(),
        userId,
        conditions,
        dedupeKey: key,
        state: 'pending',
        totalRows,
        processedRows: 0,
        cursor: 0,
        percent: 0,
        bytes: 0,
        reason: null,
        createdAt: now(),
        startedAt: null,
        finishedAt: null,
        etaMs: est(totalRows),
      };
      await store.put(task);

      const mode = totalRows <= limit ? 'sync' : 'async';
      if (mode === 'sync') {
        await runExportTask(task, { fetchBatch, serialize, store, artifactStore, batchSize, now });
        return { reused: false, mode, taskId: task.id, state: task.state, task, downloadUrl: this.downloadUrl(task) };
      }
      // 异步：不 await，后台跑；调用方拿到 id 后轮询
      runExportTask(task, { fetchBatch, serialize, store, artifactStore, batchSize, now });
      return { reused: false, mode, taskId: task.id, state: 'pending', task, etaMs: task.etaMs };
    },
    async getTask(id) { return store.get(id); },
    // 轮询视图：只暴露前端需要的字段，不泄露内部条件原文以外的东西
    async poll(id) {
      const t = await store.get(id);
      if (!t) return null;
      const view = {
        taskId: t.id, state: t.state, percent: t.percent,
        processedRows: t.processedRows, totalRows: t.totalRows,
        etaMs: t.etaMs, reason: t.reason,
      };
      if (t.state === 'done') view.downloadUrl = this.downloadUrl(t);
      return view;
    },
    // 断点续跑：重启恢复后的 interrupted 任务从 cursor 继续
    async resume(id, deps) {
      const t = await store.get(id);
      if (!t) return null;
      if (t.state !== 'interrupted') return t;
      return runExportTask(t, deps);
    },
    downloadUrl(t) {
      const expiresAt = now() + linkTtl;
      return signDownloadUrl(t.id, t.userId, expiresAt, secret);
    },
    verifyDownload(token) { return verifyDownloadToken({ ...token, secret, now }); },
    syncLimitRows: limit,
  };
}

// ---- 8. 轮询 vs 推送：按进度延迟、连接数两个指标排序选一个 ----
// 轮询：实现简单、无长连接，但延迟≈半个轮询间隔，连接数≈在线用户数（每次请求短连）
// 推送：延迟≈毫秒级，但每用户一条长连接，连接数=在线用户数常驻
export function compareFeedback({ onlineUsers, pollIntervalMs, pushLatencyMs = 200, avgRequestMs = 50 }) {
  const polling = {
    kind: 'polling',
    // 最坏情况要等一个完整间隔，平均延迟按半个间隔估
    progressLatencyMs: Math.round(pollIntervalMs / 2),
    // 同时在途请求数 = 用户数 × 单次请求占整段间隔的比例
    connections: Math.ceil(onlineUsers * (avgRequestMs / pollIntervalMs)),
  };
  const push = {
    kind: 'push',
    progressLatencyMs: pushLatencyMs,
    connections: onlineUsers, // 长连接常驻
  };
  // 两项各自归一化后等权相加，分低者优；延迟权重高一点，因为它直接决定用户体感
  const latMax = Math.max(polling.progressLatencyMs, push.progressLatencyMs);
  const connMax = Math.max(polling.connections, push.connections, 1);
  const score = (o) => 0.6 * (o.progressLatencyMs / latMax) + 0.4 * (o.connections / connMax);
  const ranked = [polling, push].map((o) => ({ ...o, score: score(o) })).sort((a, b) => a.score - b.score);
  return { ranked, choice: ranked[0].kind };
}

// ---- 9. 反例防护：导出不能无界扫全表拖慢在线业务 ----
// 强制时间窗 + 强制走只读副本；窗口超上限或命中主库直接拒绝
export function assertExportScope({ timeFrom, timeTo, maxWindowMs, useReplica }, now = Date.now()) {
  if (!Number.isFinite(timeFrom) || !Number.isFinite(timeTo) || timeFrom >= timeTo) {
    return { ok: false, reason: 'bad_time_range' };
  }
  if (timeTo - timeFrom > maxWindowMs) return { ok: false, reason: 'window_too_wide', maxWindowMs };
  if (timeTo > now()) return { ok: false, reason: 'future_range' };
  if (!useReplica) return { ok: false, reason: 'replica_required' };
  return { ok: true };
}
