
// 迁移编排：先写后删（留快照）与先删后插两条路，各算一次
//
// 表用最小的内存接口模拟：{ rows, insert(row), deleteById(id), find(id) }。
// 真实环境把这几个方法换成数据库调用即可，编排逻辑不变。

import { convertRow, reconcile, netLine, DISCOUNT_TYPES } from './discount-model.mjs';

// 内存表：模拟新旧两张表
export function createTable(name) {
  const rows = [];
  return {
    name,
    rows,
    insert(row) { rows.push({ ...row }); return row.id; },
    find(id) { return rows.find((r) => r.id === id) ?? null; },
    deleteById(id) {
      const i = rows.findIndex((r) => r.id === id);
      if (i < 0) return false;
      rows.splice(i, 1);
      return true;
    },
    get count() { return rows.length; },
  };
}

// 快照保留期由财务结账周期定出：当月迁移留一个月，跨月要留两个月
export function snapshotRetention({ migratedAt, now = Date.now(), monthMs = 30 * 86400000 } = {}) {
  const at = Number(migratedAt) || 0;
  const startMonth = new Date(at).getUTCMonth();
  const nowMonth = new Date(now).getUTCMonth();
  const months = nowMonth === startMonth ? 1 : 2; // 跨月留两个月
  const expireAt = at + months * monthMs;
  return { months, expireAt, expired: now > expireAt };
}

// 旧表口径：净值 = 原价 − 折扣金额（旧行没有 discount 字段，只有 discountAmount）
function oldNet(row) {
  const gross = Math.round(Number(row.qty ?? 0) * Math.round(Number(row.price ?? 0) * 100));
  return gross - Math.max(0, Math.round(Number(row.discountAmount ?? 0)));
}

// 把一批旧行转换成新行（金额折扣 → 百分比折扣）
export function buildNewRows(oldRows, opts) {
  return oldRows.map((r) => {
    const converted = convertRow(r, opts);
    const net = netLine({ qty: r.qty, price: r.price, discount: converted.discount }).net;
    return { id: r.id, quoteId: r.quoteId, qty: r.qty, price: r.price, discount: converted.discount, net };
  });
}

// 路 A：先写后删。先写新表，核对通过再删旧表，删之前留快照。
// 中途失败时旧表原样还在，不会两头空
export async function migrateWriteFirst(oldTable, newTable, { convertOpts, toleranceCents = 1, now = Date.now } = {}) {
  const oldRows = oldTable.rows.map((r) => ({ ...r }));
  const oldWithNet = oldRows.map((r) => ({ ...r, net: oldNet(r) }));
  const at = now();
  // 1. 删旧表之前先留快照
  const snapshot = { takenAt: at, rows: oldRows, retention: snapshotRetention({ migratedAt: at, now: at }) };
  try {
    // 2. 先写新表
    const newRows = buildNewRows(oldRows, convertOpts);
    for (const r of newRows) newTable.insert(r);
    // 3. 核对通过才删旧表
    const check = reconcile(oldWithNet, newRows, { toleranceCents });
    if (!check.ok) {
      // 回滚新表写入，旧表未动
      for (const r of newRows) newTable.deleteById(r.id);
      return { ok: false, stage: 'reconcile', check, snapshot, deleted: 0 };
    }
    let deleted = 0;
    for (const r of oldRows) if (oldTable.deleteById(r.id)) deleted += 1;
    return { ok: true, stage: 'done', check, snapshot, deleted };
  } catch (err) {
    // 出错：旧表没动过，靠快照也能重放
    return { ok: false, stage: 'exception', error: String(err), snapshot, deleted: 0 };
  }
}

// 路 B：先删后插。快但中途失败就两头空——只用来对照风险，不作默认
export async function migrateDeleteFirst(oldTable, newTable, { convertOpts, failAfterDelete = false } = {}) {
  const oldRows = oldTable.rows.map((r) => ({ ...r }));
  let deleted = 0;
  for (const r of oldRows) if (oldTable.deleteById(r.id)) deleted += 1;
  if (failAfterDelete) {
    // 删除成功、插入前失败：旧表已空，新表还没数据
    return { ok: false, stage: 'insert', deleted, inserted: 0, oldLeft: oldTable.count, newCount: newTable.count };
  }
  let inserted = 0;
  try {
    const newRows = buildNewRows(oldRows, convertOpts);
    for (const r of newRows) { newTable.insert(r); inserted += 1; }
    return { ok: true, stage: 'done', deleted, inserted, oldLeft: oldTable.count, newCount: newTable.count };
  } catch (err) {
    return { ok: false, stage: 'exception', error: String(err), deleted, inserted, oldLeft: oldTable.count };
  }
}

// 迁移报告：导出给前端对比页和报表文件
export function migrationReport(result, { strategy } = {}) {
  const lines = [];
  lines.push(`strategy=${strategy}`);
  lines.push(`ok=${result.ok}`);
  lines.push(`stage=${result.stage}`);
  if (result.check) {
    lines.push(`quotes=${result.check.quoteCount}`);
    lines.push(`oldTotal=${result.check.oldTotal}`);
    lines.push(`newTotal=${result.check.newTotal}`);
    lines.push(`mismatches=${result.check.mismatches.length}`);
    for (const m of result.check.mismatches) {
      lines.push(`  mismatch quote=${m.quoteId} before=${m.before} after=${m.after} diff=${m.diff}`);
    }
  }
  if (result.snapshot) {
    lines.push(`snapshotRows=${result.snapshot.rows.length}`);
    lines.push(`snapshotExpireAt=${result.snapshot.retention.expireAt}`);
  }
  return lines.join('\n');
}

export { DISCOUNT_TYPES };
