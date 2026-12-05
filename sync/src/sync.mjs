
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

// ---------- 购物车多端同步：服务端存储为准，本地只做缓存 ----------
// 每条购物车行是一个带时间戳的信封：
//   { key, sku, spec, qty, priceCents, deleted:false, at, node }
// 删除不做物理删除，而是写一个墓碑 { key, deleted:true, at, node }。
// 合并只看最后修改时间（at），同时刻按节点 id 字典序定胜负——
// 墓碑和普通行走同一条 LWW 规则，所以「另一台设备已删除、这台还留着旧副本」
// 时，旧副本里时间更早的加购不会把删掉的行加回来。
function cloneJson(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

// 两个同 key 信封的 LWW 赢家；时间戳相同按节点 id 定序，保证没有随机分支
export function cartEnvelopeWinner(a, b) {
  if (!a) return cloneJson(b);
  if (!b) return cloneJson(a);
  if (a.at !== b.at) return cloneJson(a.at > b.at ? a : b);
  return cloneJson((a.node ?? '') >= (b.node ?? '') ? a : b);
}

// 合并两份购物车状态（key -> 信封，含墓碑），纯函数
export function mergeCartStates(local, remote) {
  const out = {};
  for (const key of new Set([...Object.keys(local ?? {}), ...Object.keys(remote ?? {})])) {
    out[key] = cartEnvelopeWinner(local?.[key], remote?.[key]);
  }
  return out;
}

// 从信封取出行的业务字段；墓碑没有可展示的行内容
function lineFromEnvelope(e) {
  if (!e || e.deleted) return null;
  return { key: e.key, sku: e.sku, spec: e.spec ?? '', qty: e.qty, priceCents: e.priceCents ?? 0 };
}

// 服务端购物车：唯一事实源。所有写入都过 LWW，旧时间戳的信封不能覆盖新状态。
export function createServerCart({ now = () => Date.now(), node = 'server' } = {}) {
  let state = {};
  let rev = 0;

  function apply(envelope) {
    if (!envelope || !envelope.key) return { ok: false, reason: 'bad_envelope' };
    const incoming = {
      ...cloneJson(envelope),
      at: Number.isFinite(envelope.at) ? envelope.at : now(),
      node: envelope.node ?? node,
    };
    const winner = cartEnvelopeWinner(state[incoming.key], incoming);
    state[incoming.key] = winner;
    rev += 1;
    return { ok: true, key: incoming.key, record: cloneJson(winner), rev };
  }

  return {
    // 新增/修改一行（快照价随行走，但结算价以结算时价目表为准）
    upsertLine(line, meta = {}) {
      return apply({
        key: line.key ?? `${line.sku}|${line.spec ?? ''}`,
        sku: line.sku,
        spec: line.spec ?? '',
        qty: line.qty,
        priceCents: line.priceCents,
        deleted: false,
        at: meta.at,
        node: meta.node,
      });
    },
    // 删除 = 写墓碑，单独标记，不物理删除
    removeLine(key, meta = {}) {
      return apply({ key, deleted: true, at: meta.at, node: meta.node });
    },
    apply,
    get(key) {
      return state[key] ? cloneJson(state[key]) : null;
    },
    // 当前有效行（墓碑过滤掉）
    lines() {
      return Object.values(state).map(lineFromEnvelope).filter(Boolean);
    },
    // 原始状态（含墓碑），给客户端合并用
    state() {
      return cloneJson(state);
    },
    snapshot() {
      return { rev, state: cloneJson(state) };
    },
    get rev() { return rev; },
  };
}

// 本地缓存购物车：先写缓存保证快与可离线，再把 mutation 推给服务端；
// 离线期间的 mutation 进 pending 队列，恢复后按序 flush。
// 同步 = 拉服务端状态做 LWW 合并（墓碑也合进来）+ 推本地积压。
export function createCachedCart({ server, node = 'client', now = () => Date.now(), online = true } = {}) {
  let cache = {};
  const pending = [];
  let isOnline = online;

  function envelopeOf(line, meta, deleted) {
    return {
      key: line.key ?? (line.sku ? `${line.sku}|${line.spec ?? ''}` : line.key),
      ...(deleted ? {} : {
        sku: line.sku,
        spec: line.spec ?? '',
        qty: line.qty,
        priceCents: line.priceCents,
      }),
      deleted,
      at: meta?.at ?? now(),
      node: meta?.node ?? node,
    };
  }

  return {
    get online() { return isOnline; },
    setOnline(v) { isOnline = !!v; },
    // 加购/改数量：本地立即生效
    addLine(line, meta = {}) {
      const env = envelopeOf(line, meta, false);
      cache[env.key] = cartEnvelopeWinner(cache[env.key], env);
      if (isOnline) server.apply(env);
      else pending.push(env);
      return { ok: true, key: env.key, at: env.at };
    },
    // 删除：本地也落墓碑，保证离线时不会把这行再显示出来
    removeLine(key, meta = {}) {
      const env = envelopeOf({ key }, meta, true);
      cache[key] = cartEnvelopeWinner(cache[key], env);
      if (isOnline) server.apply(env);
      else pending.push(env);
      return { ok: true, key, at: env.at };
    },
    // 拉取服务端状态并与本地缓存逐 key LWW 合并
    pull() {
      cache = mergeCartStates(cache, server.state());
      return this.list();
    },
    // 把离线积压的修改按产生顺序重放到服务端（每条仍过服务端 LWW）
    flush() {
      let sent = 0;
      while (pending.length) {
        const env = pending.shift();
        const r = server.apply(env);
        if (r.ok) sent += 1;
      }
      cache = mergeCartStates(cache, server.state());
      return { sent };
    },
    // 一次完整同步：先拉（收下别的设备的增删），再推本地积压，再拉一次收敛
    sync() {
      this.pull();
      if (isOnline) this.flush();
      this.pull();
      return this.list();
    },
    list() {
      return Object.values(cache).map(lineFromEnvelope).filter(Boolean);
    },
    state() {
      return cloneJson(cache);
    },
    get pendingCount() { return pending.length; },
  };
}

// 事件日志重放：同一组购物车事件（带显式 at/node）重放两次，服务端状态必须完全相同。
// 事件形如 { type:'add', key?, sku, spec?, qty, priceCents, at, node }
// 或 { type:'remove', key, at, node }。
export function replayCartEvents(events = [], { serverNode = 'server' } = {}) {
  const server = createServerCart({ node: serverNode });
  for (const ev of events) {
    if (ev.type === 'remove') {
      server.removeLine(ev.key, { at: ev.at, node: ev.node });
    } else {
      server.upsertLine(
        { key: ev.key, sku: ev.sku, spec: ev.spec ?? '', qty: ev.qty, priceCents: ev.priceCents },
        { at: ev.at, node: ev.node },
      );
    }
  }
  return { state: server.state(), lines: server.lines(), rev: server.rev };
}
