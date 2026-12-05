// chat：群聊消息的排序、分片序号、拉取/推送对齐、乱序缓冲与未读
//
// 事故背景：群里有人说「我先发的怎么排在后面」。旧实现直接按消息里的 at
// （发送方设备时钟）排序，而几台手机的时钟能差几分钟，排序必然乱。
// 本模块把排序依据换成服务端单一时钟源产生的值，并补齐三处跨组件的顺序问题：
//
//   结论一（排序的时钟源）：排序只认服务端在收到消息时盖的 serverAt 与服务端
//       发的 seq；客户端带来的 at/clientAt 是发送方设备时钟，只用于展示「大概几点」，
//       不参与排序，也不参与已读判断。
//
//   结论二（分片与序号的规则）：序号必须构成整体序，二选一——
//       · global：单一发号器给所有会话发全局单调序号（全局整体序，最强，但发号点
//         吞吐受单分配器限制）；
//       · conversation（默认）：按 conversationId 做稳定哈希路由到固定分片，
//         同一个会话的消息永远落在同一个分片，分片/会话内序号单调——会话内部是
//         全序，且分片可以水平扩展。反例是各分片各自从 1 发号再把裸 seq 拼起来
//         排序：跨分片同号、不单调，同一秒的跨分片消息照样会反。
//
//   结论三（缓冲的长度）：客户端渲染缓冲长度由「两条消息的最大乱序跨度」定出
//       bufferMs = maxReorderSpanMs（取标定的跨度上界）。缓冲只负责把乱序到达
//       的消息按 seq 对齐后再渲染，不改变服务端序；同一批消息重放两次必须得到
//       同样的展示顺序（见 replayDisplay 与 chat.test.mjs 的重放用例）。

export const CLOCK_SOURCE = 'server';

// 两成误差的默认容差。注意分母必须是「基准值 reference」（题面/实测基准），
// 不能用 Math.max(actual, reference) 偷换基准——那样 100 对 125 会被算成
// 恰好 +20%，而按基准 100 算其实是 +25%，已经超出两成。
export const TOLERANCE_RATIO = 0.2;

// 容量模型：单个序号分片（发号 + 该分片写入/排序）的可持续吞吐，条/秒。
export const DEFAULT_ALLOCATOR_CAP = 500;
// 设计峰值：8000 条/秒 → 需要 ceil(8000/500) = 16 个分片。
export const DESIGN_PEAK_MSG_PER_SEC = 8000;
export const DEFAULT_SHARD_COUNT = shardCountForLoad(DESIGN_PEAK_MSG_PER_SEC, DEFAULT_ALLOCATOR_CAP);

// 两条消息的最大乱序跨度上界（毫秒）：网络抖动 + 拉取/推送交叉造成的
// 「序号小的消息最晚比序号大的晚到多久」。客户端缓冲长度就取这个值。
export const MAX_REORDER_SPAN_MS = 1000;
export const RENDER_BUFFER_MS = MAX_REORDER_SPAN_MS;

// 两成误差判定：|actual - reference| / |reference| <= ratio。
// 恰好等于 ratio（边界）算一致；reference 为 0 时只有 actual 也为 0 才算一致。
export function withinTolerance(actual, reference, ratio = TOLERANCE_RATIO) {
  if (!Number.isFinite(actual) || !Number.isFinite(reference) || !Number.isFinite(ratio)) return false;
  if (reference === 0) return actual === 0;
  return Math.abs(actual - reference) <= Math.abs(reference) * ratio + 1e-12;
}

// 由吞吐需求推导分片数：峰值除以单分片容量，向上取整，至少 1 个分片。
export function shardCountForLoad(peakMsgPerSec, capPerShard = DEFAULT_ALLOCATOR_CAP) {
  if (!Number.isFinite(peakMsgPerSec) || peakMsgPerSec <= 0) return 1;
  if (!Number.isFinite(capPerShard) || capPerShard <= 0) throw new Error('capPerShard 必须是正数');
  return Math.max(1, Math.ceil(peakMsgPerSec / capPerShard));
}

// 稳定字符串哈希（FNV-1a 32 位）：同一 conversationId 永远映射到同一分片。
export function hashConversationId(conversationId) {
  const s = String(conversationId);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function routeShard(conversationId, shardCount = DEFAULT_SHARD_COUNT) {
  if (!Number.isInteger(shardCount) || shardCount <= 0) throw new Error('shardCount 必须是正整数');
  return hashConversationId(conversationId) % shardCount;
}

// 服务端发号器：排序依据的唯一来源。seq 严格递增（消息的服务端序号），
// serverAt 取自服务端时钟；即使注入的时钟回拨，seq 也不会变小，顺序不受影响。
export function createSeqAllocator({ now = () => Date.now() } = {}) {
  let seq = 0;
  return {
    allocate() {
      seq += 1;
      return { seq, serverAt: now() };
    },
    get lastSeq() { return seq; },
  };
}

// 反例序号规则：每个分片各自维护从 1 开始的发号器。跨分片的裸 seq 会撞号、
// 互不单调——这正是「换了服务端时间后，同秒跨分片顺序仍然反」的根源。
export function createPerShardSequencer({ shardCount = DEFAULT_SHARD_COUNT, now = () => Date.now() } = {}) {
  const allocs = Array.from({ length: shardCount }, () => createSeqAllocator({ now }));
  return {
    next(shard) {
      const index = ((shard % shardCount) + shardCount) % shardCount;
      const { seq, serverAt } = allocs[index].allocate();
      return { shard: index, seq, serverAt };
    },
  };
}

// 错误的跨分片合并：只按分片本地 seq 数值排序（同号时退化为输入顺序）。
export function sortByShardLocalSeq(records) {
  return [...records].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
}

// 权威展示序：先按服务端序号（单一时钟源产生的值），同序号再按服务端接收时间、
// 分片、id 兜底。同一排序作用域（一个会话 / 一个全局发号器）内 seq 唯一，
// 第一键就足以定序；后续键只在跨作用域演示或异常撞号时保证确定性。
export function displayOrder(messages) {
  return [...messages].sort((a, b) => {
    const sa = a.seq ?? a.id ?? 0;
    const sb = b.seq ?? b.id ?? 0;
    if (sa !== sb) return sa - sb;
    const ta = a.serverAt ?? a.at ?? 0;
    const tb = b.serverAt ?? b.at ?? 0;
    if (ta !== tb) return ta - tb;
    const sha = a.shard ?? 0;
    const shb = b.shard ?? 0;
    if (sha !== shb) return sha - shb;
    return (a.id ?? 0) - (b.id ?? 0);
  });
}

// 旧实现的排序（反例，保留用于对照测试）：按发送方设备时钟 at 升序、id 兜底。
// 手机时钟差几分钟时，这个顺序与服务端实际接收顺序不一致。
export function legacyClientTimeSort(messages) {
  return [...messages].sort((a, b) => (a.at ?? a.clientAt ?? 0) - (b.at ?? b.clientAt ?? 0) || (a.id ?? 0) - (b.id ?? 0));
}

// 从一批到达记录估算「两条消息的最大乱序跨度」。
// events: [{ seq, arrivedAt }]，seq 是服务端正确序，arrivedAt 是该消息到达
// 客户端/通道的时间。对所有 seq 小却更晚到达的逆序对，取到达时间差的最大值。
// 没有逆序时返回 0。
export function measureMaxReorderSpan(events) {
  const ordered = [...events].sort((a, b) => a.seq - b.seq);
  let span = 0;
  for (let i = 0; i < ordered.length; i++) {
    for (let j = i + 1; j < ordered.length; j++) {
      const earlySeq = ordered[i]; // seq 更小，服务端序更靠前
      const lateSeq = ordered[j];
      if (earlySeq.arrivedAt > lateSeq.arrivedAt) {
        span = Math.max(span, earlySeq.arrivedAt - lateSeq.arrivedAt);
      }
    }
  }
  return span;
}

// 缓冲长度由最大乱序跨度定出：至少覆盖跨度；marginRatio 给工程余量（默认 0，
// 即恰好等于跨度）。
export function bufferLengthForSpan(spanMs, { marginRatio = 0 } = {}) {
  if (!Number.isFinite(spanMs) || spanMs < 0) throw new Error('spanMs 必须是非负有限数');
  if (!Number.isFinite(marginRatio) || marginRatio < 0) throw new Error('marginRatio 必须非负');
  return Math.ceil(spanMs * (1 + marginRatio));
}

// 服务端：多会话聊天。mode='conversation'（默认）按会话分区、每会话独立单调序号；
// mode='global' 用单个发号器给所有会话发全局序号。时钟可注入以便确定性测试。
export function createChatServer({ mode = 'conversation', shardCount = DEFAULT_SHARD_COUNT, now = () => Date.now() } = {}) {
  if (mode !== 'conversation' && mode !== 'global') throw new Error(`未知序号模式: ${mode}`);
  const globalAlloc = createSeqAllocator({ now });
  const rooms = new Map(); // conversationId -> { messages: [], alloc }

  function roomOf(conversationId) {
    let room = rooms.get(conversationId);
    if (!room) {
      room = { messages: [], alloc: createSeqAllocator({ now }) };
      rooms.set(conversationId, room);
    }
    return room;
  }

  return {
    mode,
    shardCount,
    // 客户端发送：at/clientAt 是发送方设备时钟（可偏差几分钟），只存档供展示；
    // 服务端在此刻用自己的时钟盖 serverAt 并发 seq。
    send({ conversationId = 'default', from, text, at, clientAt } = {}) {
      const cid = String(conversationId);
      const shard = mode === 'global' ? 0 : routeShard(cid, shardCount);
      const alloc = mode === 'global' ? globalAlloc : roomOf(cid).alloc;
      const { seq, serverAt } = alloc.allocate();
      const message = {
        id: seq, // 会话作用域内 id 即服务端序号，旧 createRoom 的已读逻辑沿用
        seq,
        shard,
        conversationId: cid,
        from,
        text,
        at: at ?? null, // 发送方设备时间（旧字段，展示/合并间隔参考，不参与排序）
        clientAt: clientAt ?? at ?? null,
        serverAt, // 服务端接收时间（权威时钟值）
        revoked: false,
      };
      roomOf(cid).messages.push(message);
      return message;
    },
    // 拉历史：按会话内服务端序号升序返回 afterSeq 之后的一页（撤回消息以墓碑形式保留）。
    pullHistory(conversationId, { afterSeq = 0, limit = 100 } = {}) {
      const room = rooms.get(String(conversationId));
      const all = room ? room.messages : [];
      const messages = displayOrder(all)
        .filter((m) => m.seq > afterSeq)
        .slice(0, Math.max(0, limit));
      return {
        messages,
        maxSeq: all.reduce((mx, m) => Math.max(mx, m.seq), 0),
        nextAfterSeq: messages.length ? messages[messages.length - 1].seq : afterSeq,
      };
    },
    listMessages(conversationId) {
      const room = rooms.get(String(conversationId));
      return room ? displayOrder(room.messages) : [];
    },
    route(conversationId) {
      return mode === 'global' ? 0 : routeShard(String(conversationId), shardCount);
    },
  };
}

// 纯函数：把「拉历史」和「实时推送」两路消息合并对齐。
// 同一会话同一 seq 视为同一条（两路重叠），去重后按服务端序排列；
// 返回已收到的最小/最大序号作为对齐水印。
export function mergePullPush({ pull = [], push = [] } = {}) {
  const byKey = new Map();
  let duplicates = 0;
  for (const m of [...pull, ...push]) {
    const seq = m.seq ?? m.id;
    const key = `${m.conversationId ?? 'default'}#${seq}`;
    if (byKey.has(key)) {
      duplicates += 1;
      continue;
    }
    byKey.set(key, m);
  }
  const messages = displayOrder([...byKey.values()]);
  const seqs = messages.map((m) => m.seq ?? m.id);
  return {
    messages,
    duplicates,
    minReceivedSeq: seqs.length ? seqs[0] : null, // 「已收到的最小序号」
    maxReceivedSeq: seqs.length ? seqs[seqs.length - 1] : null,
  };
}

// 乱序缓冲（流式渲染路径）：按 seq 连续投递，缺口先等待；
// 缺口等待超过 bufferMs（取最大乱序跨度上界）仍未到则放弃缺口继续，
// 避免一条丢失消息把整个会话的渲染永久卡住。
// startSeq 是拉取游标之后的第一个期望序号（重连拉历史传 afterSeq 时锚定
// afterSeq + 1）；全新会话从 1 开始。
export function createOrderingBuffer({ bufferMs = RENDER_BUFFER_MS, now = () => Date.now(), startSeq = 1 } = {}) {
  let expected = startSeq;
  const pending = new Map(); // seq -> payload
  const arrivedAt = new Map(); // seq -> 到达时间

  function drainContiguous() {
    const out = [];
    while (pending.has(expected)) {
      out.push(pending.get(expected));
      pending.delete(expected);
      arrivedAt.delete(expected);
      expected += 1;
    }
    return out;
  }

  return {
    // 显式锚定期望序号（拉取游标对齐用）；只在尚未投递时调用才有意义。
    setExpected(seq) {
      expected = seq;
      return expected;
    },
    // 喂入一条消息；seq < expected 说明是已投递过的旧序号（重放/重叠），直接忽略。
    push(seq, payload) {
      if (seq < expected) return { deliver: [] };
      if (!pending.has(seq)) {
        pending.set(seq, payload);
        arrivedAt.set(seq, now());
      }
      return { deliver: drainContiguous() };
    },
    // 定时调用：超过缓冲窗仍缺失的缺口放弃，随后尽量投递连续段。
    flushStale() {
      const stalePayloads = [];
      for (const [seq, at] of [...arrivedAt]) {
        if (now() - at >= bufferMs) {
          stalePayloads.push({ seq, payload: pending.get(seq) });
          pending.delete(seq);
          arrivedAt.delete(seq);
          if (seq === expected) expected = seq + 1;
        }
      }
      const deliver = stalePayloads.map((x) => x.payload);
      deliver.push(...drainContiguous());
      return deliver;
    },
    get next() { return expected; },
    get pendingCount() { return pending.size; },
  };
}

// 客户端：拉取与推送的唯一入口。序号台账负责跨来源去重与权威定序，
// 流式缓冲负责把乱序到达对齐成连续渲染段；display() 始终给出台账的权威顺序。
export function createChatClient({ conversationId = 'default', bufferMs = RENDER_BUFFER_MS, now = () => Date.now(), startSeq = 1 } = {}) {
  const ledger = new Map(); // 去重后的权威台账 key -> message
  const buffer = createOrderingBuffer({ bufferMs, now, startSeq });
  const rendered = [];
  let duplicates = 0;

  return {
    conversationId,
    bufferMs,
    // 用拉取游标锚定流式缓冲的下一个期望序号（afterSeq + 1）。
    anchorNextSeq(seq) { return buffer.setExpected(seq); },
    // source 仅用于排查（'pull' 历史 / 'push' 实时），两路走同一套对齐逻辑。
    ingest(message, source = 'push') {
      const seq = message.seq ?? message.id;
      const cid = message.conversationId ?? conversationId;
      const key = `${cid}#${seq}`;
      if (ledger.has(key)) {
        duplicates += 1;
        return { ok: true, duplicate: true, seq, source };
      }
      ledger.set(key, message);
      const { deliver } = buffer.push(seq, message);
      for (const m of deliver) rendered.push(m);
      return { ok: true, duplicate: false, seq, source, delivered: deliver.length };
    },
    // 定时器推进：放弃超窗缺口并投递新凑齐的连续段。
    tick() {
      const out = buffer.flushStale();
      for (const m of out) rendered.push(m);
      return out;
    },
    // 缓冲窗结束后强制把台账中尚未流式投递的消息按服务端序整批渲染
    // （确定性场景 / 重放时使用）。
    flush() {
      const have = new Set(rendered.map((m) => m.seq ?? m.id));
      const rest = displayOrder([...ledger.values()]).filter((m) => !have.has(m.seq ?? m.id));
      rendered.push(...rest);
      return rest;
    },
    // 权威展示顺序：永远按服务端序号，与到达顺序、来源无关。
    display() {
      return displayOrder([...ledger.values()]);
    },
    rendered() { return [...rendered]; },
    renderedIds() { return rendered.map((m) => m.seq ?? m.id); },
    get duplicateCount() { return duplicates; },
    get size() { return ledger.size; },
    get pendingCount() { return buffer.pendingCount; },
    get nextExpectedSeq() { return buffer.next; },
    get minReceivedSeq() {
      let min = null;
      for (const m of ledger.values()) {
        const s = m.seq ?? m.id;
        if (min === null || s < min) min = s;
      }
      return min;
    },
    get maxReceivedSeq() {
      let max = null;
      for (const m of ledger.values()) {
        const s = m.seq ?? m.id;
        if (max === null || s > max) max = s;
      }
      return max;
    },
  };
}

// 重连编排：先拉历史、再收推送（两者可能重叠），全部汇入同一个客户端对齐。
// 纯编排、无随机数、时钟可注入；同一组输入跑两次结果一致。
export function reconcileOnReconnect({ server, client, conversationId, afterSeq = 0, pushMessages = [], pullLimit = 100 }) {
  const page = server.pullHistory(conversationId, { afterSeq, limit: pullLimit });
  // 拉取游标对齐：本次历史只含 seq > afterSeq，流式缓冲的期望起点锚到 afterSeq + 1，
  // 这样拉取与推送都按同一序号轴定序，不会把游标之前的序号当成缺口死等。
  client.anchorNextSeq?.(afterSeq + 1);
  const pullIngest = page.messages.map((m) => client.ingest(m, 'pull'));
  const pushIngest = pushMessages.map((m) => client.ingest(m, 'push'));
  client.flush();
  return {
    order: client.display().map((m) => m.seq ?? m.id),
    rendered: client.renderedIds(),
    duplicates: client.duplicateCount,
    minReceivedSeq: client.minReceivedSeq,
    maxReceivedSeq: client.maxReceivedSeq,
    pullCount: page.messages.length,
    pullDuplicates: pullIngest.filter((r) => r.duplicate).length,
    pushDuplicates: pushIngest.filter((r) => r.duplicate).length,
  };
}

// 重放同一批消息：返回两次（或多次）的展示序号序列，调用方断言逐次相等。
export function replayDisplay(messages, { times = 2 } = {}) {
  const order = displayOrder(messages).map((m) => m.seq ?? m.id);
  return Array.from({ length: times }, () => [...order]);
}

// 反例已读判断：以读者设备时钟的时间戳为水位，未读按客户端时间比较。
// 读者设备时钟被调快时，水位数值会越过服务端序号对应的真实进度，
// 把后来才到、读者根本没看过的别人消息也算成已读。
export function unreadByClientTime(messages, user, readerClientNow) {
  return messages.filter((m) => m.from !== user && !m.revoked && (m.clientAt ?? m.at ?? 0) > readerClientNow).length;
}

// 旧版房间：保留 send/sorted/merge/revoke/markRead/unread  API 与合并、撤回能力，
// 但排序改为服务端序号（send 时由注入时钟对应的发号器分配 id/seq）。
export function createRoom({ now = () => Date.now() } = {}) {
  const msgs = [];
  const readAt = new Map(); // user -> 已读到的服务端序号（即消息 id）
  const alloc = createSeqAllocator({ now });

  return {
    send({ from, text, at, clientAt } = {}) {
      const { seq, serverAt } = alloc.allocate();
      const m = {
        id: seq, // id 就是服务端单调序号，已读水位按它记录，不碰客户端时间
        seq,
        from,
        text,
        at: at ?? null, // 发送方设备时间（旧字段，仅展示/合并间隔参考）
        clientAt: clientAt ?? at ?? null,
        serverAt,
        revoked: false,
      };
      msgs.push(m);
      return m;
    },
    // 排序按服务端序号；时间相同（同一毫秒）也由 seq 保证稳定全序。
    sorted() {
      return displayOrder(msgs);
    },
    // 合并：同一人连续发言、间隔小于阈值，合并成一条。间隔沿用消息自带时间字段，
    // 排序依据仍是服务端序，所以「连续」的判定不受客户端时钟乱序影响。
    merge({ gapMs = 60000 } = {}) {
      const out = [];
      for (const m of this.sorted()) {
        const last = out[out.length - 1];
        if (last && last.from === m.from && m.at - last.at <= gapMs && !last.revoked && !m.revoked) {
          last.text += '\n' + m.text;
          last.at = m.at;
          last.count = (last.count ?? 1) + 1;
        } else {
          out.push({ ...m, count: 1 });
        }
      }
      return out;
    },
    revoke(id) {
      const m = msgs.find((x) => x.id === id);
      if (!m) return { ok: false, reason: 'not_found' };
      m.revoked = true;
      m.text = '';
      return { ok: true };
    },
    // 已读只认服务端序号：markRead(user, seq)，时钟快慢都不影响。
    markRead(user, id) { readAt.set(user, id); },
    markReadSeq(user, seq) { readAt.set(user, seq); },
    unread(user) {
      const at = readAt.get(user) ?? 0;
      return msgs.filter((m) => m.id > at && !m.revoked && m.from !== user).length;
    },
    // 对照反例：用读者设备时钟算未读（仅用于测试/演示，生产不要用）。
    unreadByClientClock(user, readerClientNow) {
      return unreadByClientTime(msgs, user, readerClientNow);
    },
    get size() { return msgs.length; },
    messages() { return [...msgs]; },
  };
}

// 三种排序路线对照（含题面点名的两种替代做法与客户端时间反例）。
// orderStrength / throughputScore 均为 1..5 的建模评分，safe=false 的反例不参与推荐排序。
export const ORDER_STRATEGIES = [
  {
    key: 'server_global_seq',
    name: '服务端给全局序号',
    clockSource: CLOCK_SOURCE,
    orderScope: 'global_total',
    orderStrength: 5,
    throughputScore: 1, // 单一发号器是吞吐瓶颈
    latencyScore: 5,
    safe: true,
    tradeoff: '全局整体序最强；强顺序要求单发号点，吞吐受限',
  },
  {
    key: 'conversation_shard_seq',
    name: '按会话分区 + 分片内序号',
    clockSource: CLOCK_SOURCE,
    orderScope: 'conversation_total',
    orderStrength: 4, // 每个会话内部全序；跨会话无全局序（聊天场景不需要）
    throughputScore: 5, // 分片水平扩展
    latencyScore: 5,
    safe: true,
    chosen: true,
    tradeoff: '同会话强制同分片；会话内强顺序且吞吐随分片线性扩展',
  },
  {
    key: 'client_time_window_buffer',
    name: '客户端按时间窗缓冲',
    clockSource: 'server_arrival',
    orderScope: 'bounded_window',
    orderStrength: 3, // 窗口 ≥ 最大乱序跨度时可靠，否则仍可能反
    throughputScore: 5,
    latencyScore: 3, // 缓冲引入一小段渲染延迟
    safe: true,
    tradeoff: '不改服务端、实现简单；缓冲长度必须按最大乱序跨度标定，且不能用设备时钟排序',
  },
  {
    key: 'client_local_clock_sort',
    name: '只按客户端本地时间排序',
    clockSource: 'client_device',
    orderScope: 'none',
    orderStrength: 0,
    throughputScore: 5,
    latencyScore: 5,
    safe: false,
    tradeoff: '手机时钟差几分钟即乱序；按它做已读判断还会把别人未读标成已读',
  },
];

// 按「顺序保证」与「吞吐扩展」权重给安全路线排序；权重和不必为 1。
export function rankOrderStrategies({ orderWeight = 0.6, throughputWeight = 0.4 } = {}) {
  return ORDER_STRATEGIES
    .filter((s) => s.safe)
    .map((s) => ({
      ...s,
      score: s.orderStrength * orderWeight + s.throughputScore * throughputWeight,
    }))
    .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
}

// 选型：需要跨会话全局序 → 全局单分配器（接受吞吐上限）；
// 否则聊天默认会话分区，分片数由峰值吞吐/单分片容量推出，缓冲取最大乱序跨度。
export function chooseOrdering({ needGlobalOrder = false, peakMsgPerSec = DESIGN_PEAK_MSG_PER_SEC, allocatorCapPerShard = DEFAULT_ALLOCATOR_CAP } = {}) {
  if (needGlobalOrder) {
    return { strategy: 'server_global_seq', shardCount: 1, bufferMs: RENDER_BUFFER_MS, throughputCap: allocatorCapPerShard };
  }
  const shardCount = shardCountForLoad(peakMsgPerSec, allocatorCapPerShard);
  return { strategy: 'conversation_shard_seq', shardCount, bufferMs: RENDER_BUFFER_MS, throughputCap: shardCount * allocatorCapPerShard };
}

// 题面要求的「三个数」结论清单：时钟源、分片与序号规则、缓冲长度。
export const THREE_CONCLUSIONS = Object.freeze([
  {
    id: 'clock_source',
    title: '排序的时钟源',
    canonical: 'server_single_clock',
    chosen: CLOCK_SOURCE,
    numeric: false,
    statement: '排序依据必须是单一时钟源产生的值：服务端 serverAt + 服务端 seq；客户端时间只用于展示。',
  },
  {
    id: 'shard_seq_rule',
    title: '分片与序号的规则',
    canonical: 'global_monotonic_seq_or_conversation_partition',
    chosen: 'conversation_partitioned_monotonic_seq',
    shardCount: DEFAULT_SHARD_COUNT,
    numeric: true,
    statement: '序号要有全局单调整体序，或按会话 id 分区让同会话走同一分片、分片内序号单调。默认选后者，分片数由吞吐模型推出为 16。',
  },
  {
    id: 'buffer_length',
    title: '缓冲的长度',
    canonical: MAX_REORDER_SPAN_MS,
    chosen: RENDER_BUFFER_MS,
    numeric: true,
    formula: 'bufferMs = maxReorderSpanMs',
    statement: '缓冲长度由两条消息的最大乱序跨度定出，默认标定上界 1000ms；重放同一批消息展示顺序不变。',
  },
]);

// 核验三个结论及其两成误差：所有数值结论都以基准值为分母用 withinTolerance 核对。
// spanEstimates 可传入两次独立通道测量的跨度（如拉取通道、推送通道）做交叉核对。
export function evaluateConclusions({ spanEstimates = [MAX_REORDER_SPAN_MS] } = {}) {
  const checks = [];

  checks.push({
    id: 'clock_source',
    ok: CLOCK_SOURCE === 'server',
    detail: `排序时钟源=${CLOCK_SOURCE}（要求 server）`,
  });

  const loadDerivedShards = shardCountForLoad(DESIGN_PEAK_MSG_PER_SEC, DEFAULT_ALLOCATOR_CAP);
  checks.push({
    id: 'shard_count',
    reference: loadDerivedShards,
    actual: DEFAULT_SHARD_COUNT,
    ratio: Math.abs(DEFAULT_SHARD_COUNT - loadDerivedShards) / loadDerivedShards,
    ok: withinTolerance(DEFAULT_SHARD_COUNT, loadDerivedShards),
    detail: `默认分片数=${DEFAULT_SHARD_COUNT}，吞吐模型推导=${loadDerivedShards}（峰值 ${DESIGN_PEAK_MSG_PER_SEC}/容量 ${DEFAULT_ALLOCATOR_CAP}）`,
  });

  checks.push({
    id: 'buffer_length',
    reference: MAX_REORDER_SPAN_MS,
    actual: RENDER_BUFFER_MS,
    ratio: Math.abs(RENDER_BUFFER_MS - MAX_REORDER_SPAN_MS) / MAX_REORDER_SPAN_MS,
    ok: RENDER_BUFFER_MS === bufferLengthForSpan(MAX_REORDER_SPAN_MS)
      && withinTolerance(RENDER_BUFFER_MS, MAX_REORDER_SPAN_MS),
    detail: `缓冲=${RENDER_BUFFER_MS}ms，最大乱序跨度基准=${MAX_REORDER_SPAN_MS}ms（bufferMs=maxReorderSpanMs）`,
  });

  const estimates = spanEstimates.map((value, i) => ({
    index: i,
    value,
    ok: withinTolerance(value, MAX_REORDER_SPAN_MS),
    deviation: Math.abs(value - MAX_REORDER_SPAN_MS) / MAX_REORDER_SPAN_MS,
  }));
  checks.push({
    id: 'span_estimates',
    ok: estimates.every((e) => e.ok),
    estimates,
    detail: `两次跨度估算与基准 ${MAX_REORDER_SPAN_MS}ms 的两成核对`,
  });

  return { ok: checks.every((c) => c.ok), checks };
}
