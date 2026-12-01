// schema 演进：双写顺序、兼容读、存量回填分段、旧字段删除时机
const HOUR = 3600_000;

export const WRITE_ORDER = { OLD_FIRST: 'old-first', NEW_FIRST: 'new-first' };

// 双写：新版本同时写新旧两个字段。两次写的间隔就是不一致窗口。
// 默认先写旧字段：第二次写（新字段）失败时，兼容读仍能回退到旧字段拿到新值；
// 反过来说，先写新字段时第二次写（旧字段）失败，回滚后的老版本读不到这次写入。
export async function dualWrite(row, { writeOld, writeNew, order = WRITE_ORDER.OLD_FIRST } = {}) {
  if (order === WRITE_ORDER.NEW_FIRST) {
    await writeNew(row);
    await writeOld(row);
  } else {
    await writeOld(row);
    await writeNew(row);
  }
  return { order };
}

// 兼容读：优先新字段，为空回退旧字段。
// 回退到旧字段时，若该旧值写于迁移开始之后（oldAt >= since），说明是一次
// 只落了旧字段的新写入，需要标记待修复（回填的修复趟据此补齐新字段）。
export function readCompat(record, { since = null } = {}) {
  if (record?.new != null) return { value: record.new, from: 'new', needsRepair: false };
  if (record?.old != null) {
    const wroteAfterSince = since != null && record.oldAt != null && record.oldAt >= since;
    return { value: record.old, from: 'old', needsRepair: wroteAfterSince };
  }
  return { value: null, from: 'none', needsRepair: false };
}

// 分段大小：单段耗时要小于可接受的锁等待，否则会阻塞在线写入。
export function segmentSize({ lockWaitMs, perRowMs, max = Infinity }) {
  if (!(perRowMs > 0) || !(lockWaitMs > 0)) return 1;
  return Math.max(1, Math.min(max, Math.floor(lockWaitMs / perRowMs)));
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// 按主键区间分段，或对没有单调主键的表按创建时间分段。
// 段边界是半开区间：首段的 from 为 null（向下无界），末段的 to 为 null（向上无界），
// 因此任意顺序执行都不会漏行，晚到的写入也落在末段而不是段的缝隙里。
export function createSegmentPlanner({ key = 'id', by = 'key', size = 100, timeKey = 'at' } = {}) {
  const n = Math.max(1, Math.floor(size));
  const isTime = by === 'time';
  const loc = (row) => (isTime ? [row[timeKey], row[key]] : row[key]);
  const cmpLoc = isTime
    ? (a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1])
    : cmp;

  const plan = (rows = []) => {
    if (!rows.length) return [];
    const units = [];
    const seen = new Set();
    for (const r of rows) {
      const l = loc(r);
      const k = JSON.stringify(l);
      if (!seen.has(k)) { seen.add(k); units.push(l); }
    }
    units.sort(cmpLoc);
    const segments = [];
    for (let i = 0; i < units.length; i += n) {
      segments.push({ from: i === 0 ? null : units[i], to: units[i + n] ?? null });
    }
    return segments;
  };

  const contains = (seg, row) => {
    const v = loc(row);
    return (seg.from === null || cmpLoc(v, seg.from) >= 0)
      && (seg.to === null || cmpLoc(v, seg.to) < 0);
  };

  return { key, by, size: n, plan, contains, rowsOf: (seg, rows) => rows.filter((r) => contains(seg, r)) };
}

// 回填：每段一个事务，撞上在线写入就重试该段（整段回滚后重来），不做段内续传。
// 段与段互不重叠，所以执行顺序不影响最终结果，重复回填结果一致。
export async function backfill({ planner, rows, plan, applySegment, retries = 2 }) {
  const segments = plan ?? planner.plan(rows);
  const applied = [];
  const failed = [];
  let attempts = 0;
  for (const seg of segments) {
    const segRows = planner.rowsOf(seg, rows);
    let ok = false;
    let lastErr = null;
    for (let attempt = 0; attempt <= retries && !ok; attempt++) {
      attempts++;
      try {
        const res = await applySegment(segRows, seg);
        if (res?.conflict) throw Object.assign(new Error('conflict'), { retryable: true });
        ok = true;
      } catch (err) {
        lastErr = err;
        if (!err?.retryable) break; // 数据错误不重试，记下失败段继续
      }
    }
    if (ok) applied.push(seg);
    else failed.push({ seg, reason: lastErr?.message ?? 'unknown' });
  }
  return { ok: failed.length === 0, applied, failed, attempts };
}

// 旧字段删除时机：回滚窗口结束之前必须保持可读，之后才能删。
export function retentionWindow({ since, rollbackHours = 24 }) {
  return { since, until: since + rollbackHours * HOUR, rollbackHours };
}

export function canDropOld({ since, rollbackHours = 24, now = Date.now() }) {
  return now >= since + rollbackHours * HOUR;
}
