
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createRoom,
  createChatServer,
  createChatClient,
  createOrderingBuffer,
  createSeqAllocator,
  createPerShardSequencer,
  mergePullPush,
  reconcileOnReconnect,
  replayDisplay,
  displayOrder,
  legacyClientTimeSort,
  sortByShardLocalSeq,
  routeShard,
  measureMaxReorderSpan,
  bufferLengthForSpan,
  withinTolerance,
  shardCountForLoad,
  rankOrderStrategies,
  chooseOrdering,
  evaluateConclusions,
  THREE_CONCLUSIONS,
  ORDER_STRATEGIES,
  DEFAULT_SHARD_COUNT,
  MAX_REORDER_SPAN_MS,
  RENDER_BUFFER_MS,
} from '../src/chat.mjs';

// 可控虚拟时钟：测试里所有时间都显式推进，保证确定性。
function fakeClock(start = 0) {
  let t = start;
  return { now: () => t, set(v) { t = v; return t; }, advance(ms) { t += ms; return t; } };
}

/* ---------------- 旧版房间的既有自检（API 与行为保持兼容） ---------------- */

test('发送消息', () => {
  const r = createRoom();
  assert.equal(r.send({ from: 'a', text: 'hi', at: 1 }).id, 1);
});

test('同时间按序号稳定', () => {
  const r = createRoom();
  r.send({ from: 'a', text: 'x', at: 10 });
  r.send({ from: 'b', text: 'y', at: 10 });
  assert.deepEqual(r.sorted().map((m) => m.text), ['x', 'y']);
});

test('同人连发合并', () => {
  const r = createRoom();
  r.send({ from: 'a', text: '1', at: 0 });
  r.send({ from: 'a', text: '2', at: 1000 });
  const m = r.merge();
  assert.equal(m.length, 1);
  assert.equal(m[0].count, 2);
});

test('间隔太远不合并', () => {
  const r = createRoom();
  r.send({ from: 'a', text: '1', at: 0 });
  r.send({ from: 'a', text: '2', at: 120000 });
  assert.equal(r.merge().length, 2);
});

test('不同人不合并', () => {
  const r = createRoom();
  r.send({ from: 'a', text: '1', at: 0 });
  r.send({ from: 'b', text: '2', at: 10 });
  assert.equal(r.merge().length, 2);
});

test('撤回清空内容', () => {
  const r = createRoom();
  const m = r.send({ from: 'a', text: 'x', at: 0 });
  r.revoke(m.id);
  assert.equal(r.sorted()[0].text, '');
});

test('撤回不存在的消息', () => {
  assert.equal(createRoom().revoke(99).reason, 'not_found');
});

test('未读计数', () => {
  const r = createRoom();
  r.send({ from: 'a', text: '1', at: 0 });
  r.send({ from: 'a', text: '2', at: 1 });
  assert.equal(r.unread('b'), 2);
});

test('已读之后未读归零', () => {
  const r = createRoom();
  const m = r.send({ from: 'a', text: '1', at: 0 });
  r.markRead('b', m.id);
  assert.equal(r.unread('b'), 0);
});

test('自己发的不算未读', () => {
  const r = createRoom();
  r.send({ from: 'a', text: '1', at: 0 });
  assert.equal(r.unread('a'), 0);
});

test('撤回的不算未读', () => {
  const r = createRoom();
  const m = r.send({ from: 'a', text: '1', at: 0 });
  r.revoke(m.id);
  assert.equal(r.unread('b'), 0);
});

/* ---------------- 结论一：排序时钟源必须是服务端单一时钟 ---------------- */

test('客户端时钟差几分钟时，按服务端序号排序仍然正确', () => {
  const clock = fakeClock(1000); // 服务端时钟
  const r = createRoom({ now: clock.now });
  // a 的手机快了约 5 分钟：它先在服务端被收到（seq=1），但带的客户端时间很大
  const first = r.send({ from: 'a', text: '服务端先收到', clientAt: 5 * 60_000 + 1000 });
  clock.advance(1000); // 服务端 2000ms 时收到第二条
  // b 的手机慢：服务端后收到（seq=2），但客户端时间戳很小
  const second = r.send({ from: 'b', text: '服务端后收到', clientAt: 1000 });

  assert.equal(first.id, 1);
  assert.equal(second.id, 2);
  assert.deepEqual(r.sorted().map((m) => m.text), ['服务端先收到', '服务端后收到']);
  assert.equal(r.sorted()[0].serverAt, 1000);
  assert.equal(r.sorted()[1].serverAt, 2000);

  // 旧的客户端时间排序会把顺序排反——这正是群里投诉的现象
  assert.deepEqual(legacyClientTimeSort(r.messages()).map((m) => m.text), [
    '服务端后收到',
    '服务端先收到',
  ]);
});

test('服务端时钟回拨时序号仍单调，展示顺序不变', () => {
  const clock = fakeClock(2000);
  const alloc = createSeqAllocator({ now: clock.now });
  const a = alloc.allocate();
  clock.set(1500); // 时钟回拨
  const b = alloc.allocate();
  clock.set(1500); // 同一毫秒
  const c = alloc.allocate();
  assert.ok(b.seq > a.seq && c.seq > b.seq);
  assert.equal(b.serverAt, 1500);
  assert.deepEqual(displayOrder([c, a, b]).map((m) => m.seq), [1, 2, 3]);
});

test('同一毫秒内多条消息序号不重复', () => {
  const alloc = createSeqAllocator({ now: () => 42 });
  const seqs = [1, 2, 3, 4, 5].map(() => alloc.allocate().seq);
  assert.equal(new Set(seqs).size, 5);
  assert.deepEqual(seqs, [1, 2, 3, 4, 5]);
});

test('两成容差以基准值为分母，边界与审计争议用例正确', () => {
  assert.equal(withinTolerance(100, 100), true);
  assert.equal(withinTolerance(119, 100), true); // +19%
  assert.equal(withinTolerance(120, 100), true); // 恰好 +20%，边界算一致
  assert.equal(withinTolerance(121, 100), false); // +21%
  assert.equal(withinTolerance(80, 100), true); // 恰好 -20%
  assert.equal(withinTolerance(79, 100), false); // -21%
  // 关键回归：估算值 125 对基准 100 是 +25%，超过两成；
  // 不能用 Math.max(100,125) 当分母把它算成恰好 +20%。
  assert.equal(withinTolerance(125, 100), false);
  assert.equal(withinTolerance(120, 100, 0.2), true);
  assert.equal(withinTolerance(0, 0), true);
  assert.equal(withinTolerance(1, 0), false);
});

test('三个结论在代码中显式存在且自洽，核验通过', () => {
  assert.equal(THREE_CONCLUSIONS.length, 3);
  assert.deepEqual(THREE_CONCLUSIONS.map((c) => c.id), ['clock_source', 'shard_seq_rule', 'buffer_length']);
  const report = evaluateConclusions();
  assert.equal(report.ok, true, JSON.stringify(report.checks));
  assert.equal(DEFAULT_SHARD_COUNT, 16);
  assert.equal(RENDER_BUFFER_MS, MAX_REORDER_SPAN_MS);
});

test('跨度估算超出两成时核验报告报错（检查器有牙齿）', () => {
  const report = evaluateConclusions({ spanEstimates: [960, 1300] });
  assert.equal(report.ok, false);
  const est = report.checks.find((c) => c.id === 'span_estimates');
  assert.equal(est.estimates[0].ok, true); // 960 对 1000 偏差 4%
  assert.equal(est.estimates[1].ok, false); // 1300 偏差 30%
});

/* ---------------- 结论二：分片路由与序号整体序 ---------------- */

test('会话 id 稳定路由到同一分片，且 64 个会话均匀覆盖 16 分片', () => {
  for (let i = 0; i < 64; i++) {
    const cid = `conversation-${i}`;
    assert.equal(routeShard(cid, 16), routeShard(cid, 16));
  }
  const used = new Set(Array.from({ length: 64 }, (_, i) => routeShard(`conversation-${i}`, 16)));
  assert.equal(used.size, 16);
});

test('conversation 模式：同一会话走同一分片，序号会话内严格单调', () => {
  const clock = fakeClock(0);
  const server = createChatServer({ mode: 'conversation', shardCount: 16, now: clock.now });
  const shard = server.route('team-42');
  const msgs = [];
  for (let i = 0; i < 10; i++) {
    clock.advance(1); // 全部在不同毫秒也无妨；再测冻结时钟见下
    msgs.push(server.send({ conversationId: 'team-42', from: 'a', text: `m${i}` }));
  }
  assert.ok(msgs.every((m) => m.shard === shard));
  assert.deepEqual(msgs.map((m) => m.seq), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

  const frozen = createChatServer({ mode: 'conversation', now: () => 777 });
  const sameMs = [0, 1, 2].map((i) => frozen.send({ conversationId: 'g', from: 'a', text: `x${i}` }));
  assert.deepEqual(sameMs.map((m) => m.seq), [1, 2, 3]);
  assert.equal(new Set(sameMs.map((m) => m.serverAt)).size, 1);
});

test('global 模式：所有会话共享全局单调序号', () => {
  const server = createChatServer({ mode: 'global', now: () => 1000 });
  const a = server.send({ conversationId: 'c1', from: 'a', text: '1' });
  const b = server.send({ conversationId: 'c2', from: 'b', text: '2' });
  const c = server.send({ conversationId: 'c1', from: 'a', text: '3' });
  assert.deepEqual([a.seq, b.seq, c.seq], [1, 2, 3]);
  assert.ok(a.seq < b.seq && b.seq < c.seq);
  assert.equal(server.route('c2'), 0);
});

test('反例复现：各分片独立发号会撞号，裸 seq 跨分片排序错误', () => {
  const seq = createPerShardSequencer({ shardCount: 4, now: () => 1000 });
  const s0 = seq.next(0);
  const s1 = seq.next(1);
  assert.equal(s0.seq, 1);
  assert.equal(s1.seq, 1); // 跨分片同号：不构成整体序

  // 两条跨分片记录：分片 0 的 seq=1 其实更晚才被服务端收到（serverAt=2000），
  // 分片 1 的 seq=1 更早（serverAt=1000）。
  const records = [
    { shard: 0, seq: 1, serverAt: 2000, text: '晚收到的' },
    { shard: 1, seq: 1, serverAt: 1000, text: '早收到的' },
  ];
  // 只按裸 seq 排：同号退化为输入顺序，晚收到的排在前面——顺序反了
  assert.equal(sortByShardLocalSeq(records)[0].text, '晚收到的');
  // 服务端权威序（seq 相同时用 serverAt 兜底）纠正为早收到的在前
  assert.equal(displayOrder(records)[0].text, '早收到的');
});

test('分片数由吞吐模型推出', () => {
  assert.equal(shardCountForLoad(8000, 500), 16);
  assert.equal(shardCountForLoad(7200, 500), 15);
  assert.equal(shardCountForLoad(8800, 500), 18);
  assert.equal(shardCountForLoad(0, 500), 1);
  assert.equal(chooseOrdering().shardCount, DEFAULT_SHARD_COUNT);
});

test('选型与策略排序体现强顺序/吞吐取舍', () => {
  const pick = chooseOrdering();
  assert.equal(pick.strategy, 'conversation_shard_seq');
  assert.equal(pick.shardCount, 16);
  assert.equal(pick.bufferMs, RENDER_BUFFER_MS);
  assert.equal(pick.throughputCap, 8000); // 16 * 500

  const globalPick = chooseOrdering({ needGlobalOrder: true });
  assert.equal(globalPick.strategy, 'server_global_seq');
  assert.equal(globalPick.shardCount, 1); // 强全局序 = 单分片，吞吐受限

  const ranked = rankOrderStrategies();
  assert.equal(ranked[0].key, 'conversation_shard_seq'); // 默认权重下会话分区最优
  assert.ok(!ranked.some((s) => s.key === 'client_local_clock_sort')); // 反例不参与推荐
  const orderHeavy = rankOrderStrategies({ orderWeight: 0.9, throughputWeight: 0.1 });
  assert.equal(orderHeavy[0].key, 'server_global_seq'); // 极度看重全局顺序时选全局序

  const naive = ORDER_STRATEGIES.find((s) => s.key === 'client_local_clock_sort');
  assert.equal(naive.safe, false);
});

/* ---------------- 结论三：最大乱序跨度与缓冲长度 ---------------- */

test('measureMaxReorderSpan 量出逆序对的最大时间跨度', () => {
  const events = [
    { seq: 1, arrivedAt: 200 }, // 序号最小，却最晚到（比 seq2 晚 200）
    { seq: 2, arrivedAt: 0 },
    { seq: 3, arrivedAt: 150 },
  ];
  assert.equal(measureMaxReorderSpan(events), 200);
  assert.equal(measureMaxReorderSpan([{ seq: 1, arrivedAt: 0 }, { seq: 2, arrivedAt: 10 }]), 0);
});

test('缓冲长度等于跨度（可加余量），且能覆盖该跨度', () => {
  assert.equal(bufferLengthForSpan(200), 200);
  assert.equal(bufferLengthForSpan(200, { marginRatio: 0.2 }), 240);
  const span = measureMaxReorderSpan([
    { seq: 1, arrivedAt: 800 },
    { seq: 2, arrivedAt: 0 },
  ]);
  const bufferMs = bufferLengthForSpan(span);
  assert.equal(bufferMs, 800);
  assert.ok(RENDER_BUFFER_MS >= span || bufferMs >= span);
});

test('乱序缓冲：晚到的小序号补齐后，连续段按序投递', () => {
  const clock = fakeClock(0);
  const buf = createOrderingBuffer({ bufferMs: 200, now: clock.now });
  // seq2 先到，seq1 晚 200ms 才到（最大乱序跨度 = 200 = bufferMs）
  assert.deepEqual(buf.push(2, { seq: 2, text: '2' }).deliver, []);
  clock.advance(200);
  const r = buf.push(1, { seq: 1, text: '1' });
  assert.deepEqual(r.deliver.map((m) => m.text), ['1', '2']);
  assert.equal(buf.next, 3);
});

test('乱序缓冲：缺口超过缓冲窗仍缺失则放弃等待，不永久卡死', () => {
  const clock = fakeClock(0);
  const buf = createOrderingBuffer({ bufferMs: 100, now: clock.now });
  buf.push(2, { seq: 2, text: '2' }); // 等 seq1
  assert.equal(buf.pendingCount, 1);
  clock.advance(101);
  const out = buf.flushStale();
  assert.deepEqual(out.map((m) => m.text), ['2']);
  assert.equal(buf.pendingCount, 0);
});

/* ---------------- 拉取与推送交叉：水印去重、对齐、重放确定性 ---------------- */

test('mergePullPush：拉取与推送重叠的序号去重，按序号定序并给出最小序号', () => {
  const pull = [1, 2, 3, 4, 5].map((i) => ({ seq: i, id: i, conversationId: 'g', text: `p${i}` }));
  const push = [
    { seq: 5, id: 5, conversationId: 'g', text: 'p5' }, // 与拉取重叠
    { seq: 6, id: 6, conversationId: 'g', text: 'p6' },
  ];
  const merged = mergePullPush({ pull, push });
  assert.equal(merged.duplicates, 1);
  assert.deepEqual(merged.messages.map((m) => m.seq), [1, 2, 3, 4, 5, 6]);
  assert.equal(merged.minReceivedSeq, 1); // 已收到的最小序号
  assert.equal(merged.maxReceivedSeq, 6);
});

test('mergePullPush：两路乱序输入合并结果确定，重放两次一致', () => {
  const pull = [
    { seq: 3, id: 3, conversationId: 'g' },
    { seq: 1, id: 1, conversationId: 'g' },
  ];
  const push = [
    { seq: 2, id: 2, conversationId: 'g' },
    { seq: 1, id: 1, conversationId: 'g' }, // 重叠
    { seq: 4, id: 4, conversationId: 'g' },
  ];
  const a = mergePullPush({ pull, push });
  const b = mergePullPush({ pull: [...pull].reverse(), push: [...push].reverse() });
  assert.deepEqual(a.messages.map((m) => m.seq), [1, 2, 3, 4]);
  assert.deepEqual(b.messages.map((m) => m.seq), [1, 2, 3, 4]);
  assert.equal(a.duplicates, b.duplicates);
});

test('客户端台账：同一序号从拉取和推送各来一次只计一次，水印正确', () => {
  const client = createChatClient({ conversationId: 'g', now: () => 0 });
  const m5 = { seq: 5, id: 5, conversationId: 'g', text: '5' };
  const r1 = client.ingest(m5, 'pull');
  const r2 = client.ingest({ ...m5 }, 'push');
  const r3 = client.ingest({ seq: 6, id: 6, conversationId: 'g', text: '6' }, 'push');
  assert.equal(r1.duplicate, false);
  assert.equal(r2.duplicate, true);
  assert.equal(r3.duplicate, false);
  assert.equal(client.duplicateCount, 1);
  assert.equal(client.size, 2);
  assert.equal(client.minReceivedSeq, 5);
  assert.equal(client.maxReceivedSeq, 6);
  assert.deepEqual(client.display().map((m) => m.seq), [5, 6]);
});

test('重连编排：先拉历史再收推送（含边界重叠），最终顺序 = 服务端序', () => {
  const server = createChatServer({ mode: 'conversation', now: () => 1000 });
  for (let i = 1; i <= 6; i++) {
    server.send({ conversationId: 'g', from: i % 2 ? 'a' : 'b', text: `m${i}` });
  }
  const all = server.listMessages('g');
  const client = createChatClient({ conversationId: 'g', now: () => 0 });
  // 拉取第一页 1..5；实时推送送来第 5 条（重叠）和第 6 条（新）
  const result = reconcileOnReconnect({
    server,
    client,
    conversationId: 'g',
    afterSeq: 0,
    pullLimit: 5,
    pushMessages: [all[4], all[5]],
  });
  assert.equal(result.pullCount, 5);
  assert.equal(result.duplicates, 1);
  assert.equal(result.pushDuplicates, 1);
  assert.deepEqual(result.order, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(result.rendered, [1, 2, 3, 4, 5, 6]);
  assert.equal(result.minReceivedSeq, 1);
  assert.equal(result.maxReceivedSeq, 6);
});

test('重连带 afterSeq 游标时，缓冲锚定到 afterSeq+1，拉取与推送按同一序号轴对齐', () => {
  const server = createChatServer({ mode: 'conversation', now: () => 1 });
  for (let i = 1; i <= 5; i++) {
    server.send({ conversationId: 'g', from: 'a', text: `m${i}` });
  }
  const all = server.listMessages('g');
  const client = createChatClient({ conversationId: 'g', now: () => 0 });
  // 客户端上次已读到 seq=2：拉取只拿 3..5；推送又送来 seq5（重叠）。
  const result = reconcileOnReconnect({
    server,
    client,
    conversationId: 'g',
    afterSeq: 2,
    pushMessages: [all[4]], // seq5 与拉取末页重叠
  });
  assert.equal(result.pullCount, 3);
  assert.equal(result.duplicates, 1);
  assert.deepEqual(result.order, [3, 4, 5]);
  assert.deepEqual(result.rendered, [3, 4, 5]); // 锚定后流式投递也是连续正确的
  assert.equal(client.nextExpectedSeq, 6);
});

test('同一批消息乱序喂入，两个新客户端重放得到同样展示顺序', () => {
  const batch = Array.from({ length: 8 }, (_, i) => ({
    seq: i + 1,
    id: i + 1,
    conversationId: 'g',
    text: `m${i + 1}`,
    clientAt: 1000 + i * 37, // 发送方时钟，故意不影响排序
  }));
  const scrambled = [5, 1, 7, 2, 8, 3, 6, 4];
  const run = (order) => {
    const client = createChatClient({ conversationId: 'g', bufferMs: 200, now: () => 0 });
    for (const idx of order) client.ingest(batch[idx - 1], 'push');
    client.flush();
    return { display: client.display().map((m) => m.seq), rendered: client.renderedIds() };
  };
  const r1 = run(scrambled);
  const r2 = run(scrambled); // 同批重放两次
  const r3 = run([8, 7, 6, 5, 4, 3, 2, 1]); // 完全逆序到达
  assert.deepEqual(r1.display, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(r1.rendered, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(r2, r1); // 重放确定性
  assert.deepEqual(r3.display, r1.display);
  assert.deepEqual(r3.rendered, r1.rendered);

  const [again1, again2] = replayDisplay(batch);
  assert.deepEqual(again1, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(again1, again2);
});

test('重放同一批消息两次，mergePullPush 结果逐条一致', () => {
  const batch = [
    { seq: 2, id: 2, conversationId: 'g' },
    { seq: 1, id: 1, conversationId: 'g' },
    { seq: 3, id: 3, conversationId: 'g' },
  ];
  const run = () => mergePullPush({ pull: batch, push: [] }).messages.map((m) => m.seq);
  assert.deepEqual(run(), run());
  assert.deepEqual(run(), [1, 2, 3]);
});

/* ---------------- 已读判断反例：不能只按客户端时间 ---------------- */

test('服务端序号水位的已读不受设备时钟影响；快时钟的客户端时间水位会误标已读', () => {
  const room = createRoom();
  const m1 = room.send({ from: 'a', text: '第一条', at: 1000 });
  room.send({ from: 'a', text: '第二条', at: 2000 });

  // 反例：读者 B 的设备时钟快了几分钟，本地「现在」是 300000。
  // 按客户端时间比较，两条消息的时间戳都小于水位 → 未读被算成 0，
  // 但第二条 B 根本还没读到（服务端序号 2）。
  assert.equal(room.unreadByClientClock('b', 300_000), 0);
  // 慢时钟则反过来：把已读的也算成未读
  assert.equal(room.unreadByClientClock('b', 500), 2);

  // 正确做法：已读水位记服务端序号。B 只读到第一条 → 恰有 1 条未读。
  room.markRead('b', m1.id);
  assert.equal(room.unread('b'), 1);
  room.markReadSeq('b', 2);
  assert.equal(room.unread('b'), 0);
});

test('撤回消息在服务端排序与未读中都按墓碑处理', () => {
  const server = createChatServer({ mode: 'conversation', now: () => 1 });
  const m1 = server.send({ conversationId: 'g', from: 'a', text: 'x' });
  const room = createRoom();
  const local = room.send({ from: 'a', text: 'x', at: 0 });
  assert.equal(local.id, m1.seq); // 两个模型的序号都从 1 开始、单调
  assert.equal(room.revoke(local.id).ok, true);
  assert.equal(room.unread('b'), 0);
});
