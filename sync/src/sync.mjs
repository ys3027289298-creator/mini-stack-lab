
// 跨端状态一致性：版本向量、冲突检测、字段级合并
export function createVersionVector(initial = {}) {
  const vv = { ...initial };
  return {
    get: () => ({ ...vv }),
    bump(node) { vv[node] = (vv[node] ?? 0) + 1; return { ...vv }; },
    merge(other) {
      for (const k of Object.keys(other)) vv[k] = Math.max(vv[k] ?? 0, other[k]);
      return { ...vv };
    },
    compare(a, b) {
      const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
      let aFront = false, bFront = false;
      for (const k of keys) {
        const x = a[k] ?? 0, y = b[k] ?? 0;
        if (x > y) aFront = true;
        if (y > x) bFront = true;
      }
      if (aFront && bFront) return 'concurrent';
      if (aFront) return 'ahead';
      if (bFront) return 'behind';
      return 'equal';
    },
  };
}

// 冲突合并：字段级时间戳，后写覆盖；同时刻按节点 id 定序
export function mergeFields(local, remote, strategy = 'lww') {
  if (strategy === 'local') return { ...local };
  if (strategy === 'remote') return { ...remote };
  const out = {};
  for (const k of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    const a = local[k], b = remote[k];
    if (!a) { out[k] = b; continue; }
    if (!b) { out[k] = a; continue; }
    if (a.at > b.at) out[k] = a;
    else if (a.at < b.at) out[k] = b;
    else out[k] = (a.node ?? '') >= (b.node ?? '') ? a : b;
  }
  return out;
}

function clone(v) { return JSON.parse(JSON.stringify(v)); }

// 服务端记录存储：更新必须带读到的版本号，版本号不一致即拒绝并返回当前值（乐观锁 CAS）
export function createRecordStore(initial = {}) {
  const records = new Map(Object.entries(clone(initial)));
  const versions = new Map();
  for (const id of records.keys()) versions.set(id, 1);
  return {
    get(id) {
      return records.has(id)
        ? { ok: true, record: clone(records.get(id)), version: versions.get(id) }
        : { ok: false, reason: 'not_found' };
    },
    put(id, record, expectedVersion) {
      const currentVersion = versions.get(id) ?? 0;
      if (currentVersion !== expectedVersion) {
        return { ok: false, reason: 'conflict', current: clone(records.get(id)), version: currentVersion };
      }
      const nextVersion = currentVersion + 1;
      records.set(id, clone(record));
      versions.set(id, nextVersion);
      return { ok: true, record: clone(record), version: nextVersion };
    },
    versionOf(id) { return versions.get(id) ?? 0; },
  };
}

// 追加型集合字段用并集（确定性排序），避免后写覆盖丢掉另一端追加的标签
function unionField(a, b) {
  const values = [...(a?.v ?? []), ...(b?.v ?? [])];
  return { ...(a ?? b), v: [...new Set(values)].sort() };
}

function fieldWinner(a, b) {
  if (a.at > b.at) return a;
  if (a.at < b.at) return b;
  return (a.node ?? '') >= (b.node ?? '') ? a : b;
}

// 字段级合并：普通字段 LWW，unionFields 里的集合字段取并集；纯函数，同一批输入与投递顺序无关
export function mergeRecordFields(local, remote, unionFields = []) {
  const out = {};
  for (const k of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    const a = local[k], b = remote[k];
    if (!a) { out[k] = clone(b); continue; }
    if (!b) { out[k] = clone(a); continue; }
    out[k] = unionFields.includes(k) ? unionField(a, b) : fieldWinner(a, b);
  }
  return out;
}

// 整条记录级合并：时间戳 + 节点 id 定出唯一赢家，输家的改动整体保留不下来，但语义最安全
export function mergeWholeRecord(local, remote, localNode, remoteNode) {
  const lw = local._meta ?? { at: -Infinity, node: localNode ?? '' };
  const rw = remote._meta ?? { at: -Infinity, node: remoteNode ?? '' };
  const localWins =
    lw.at > rw.at || (lw.at === rw.at && (lw.node ?? '') >= (rw.node ?? ''));
  return { merged: clone(localWins ? local : remote), winner: localWins ? 'local' : 'remote' };
}

// 客户端提交：被拒则按字段合并后用新版本号重试，同一组修改重放两次结果一致
export function commitWithMerge(store, id, draft, baseVersion, { node, unionFields = [] } = {}) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const res = store.put(id, draft, baseVersion);
    if (res.ok) return { ok: true, record: res.record, version: res.version, attempts: attempt + 1 };
    if (res.reason !== 'conflict') return res;
    draft = mergeRecordFields(draft, res.current, unionFields);
    baseVersion = res.version;
  }
  return { ok: false, reason: 'retries_exhausted' };
}

// 并发修改重放：按给定顺序逐个提交合并；同序两次结果必须完全相同，乱序重放字段内容也相同
export function replayEdits(store, id, baseVersion, edits, { unionFields = [] } = {}) {
  let draft = clone(store.get(id).record);
  let version = baseVersion;
  for (const edit of edits) {
    draft = mergeRecordFields(draft, edit, unionFields);
    const res = commitWithMerge(store, id, draft, version, { unionFields });
    if (!res.ok) throw new Error(res.reason);
    draft = clone(res.record);
    version = res.version;
  }
  return { record: draft, version };
}
