# chat

群聊消息的服务端权威排序：单一时钟源排序、分片/序号整体序、拉取与推送对齐、乱序缓冲、序号水位未读。

`node --test` 跑自检（本模块 36 个用例，全仓 546 个用例全部通过）。

## 问题与做法

旧实现 `sorted()` 直接按消息里的 `at`（发送方设备时钟）排序。几台手机的时钟差几分钟，
「我先发的怎么排在后面」就必然出现；同一秒内各分片各自发号时，跨分片的裸序号不单调，
顺序还会再反一次；重连时先拉历史再收推送，两个来源重叠也会乱序。

修复后的三条主线，对应题面的「三个数」：

1. **排序的时钟源 = 服务端（`CLOCK_SOURCE = 'server'`）。**
   排序键是服务端在收到消息时盖的 `serverAt` 与服务端发的 `seq`——二者都由服务端
   单一时钟/发号组件产生，写成式子就是 `orderKey(m) = m.seq`（同序号再比 `serverAt`）。
   客户端带来的 `at/clientAt` 是发送方设备时钟，只用于展示「大概几点」，
   不参与排序，也不参与已读判断。

2. **分片与序号的规则 = 全局单调序号，或按会话 id 分区。**
   - `createChatServer({ mode: 'global' })`：单发号器给所有会话发全局单调 `seq`，
     全局整体序最强，但发号点吞吐受单分配器限制（`chooseOrdering({ needGlobalOrder: true })`
     只给 1 个分片、容量 `allocatorCapPerShard`）。
   - `mode: 'conversation'`（默认）：`routeShard(conversationId, 16)` 用 FNV-1a 稳定哈希
     把同一会话固定到同一分片，每个会话有独立单调序号；会话内是全序，分片可水平扩展。
     默认 16 个分片由吞吐模型推出：`ceil(8000 条/秒 / 500 条每秒每分片) = 16`
     （`shardCountForLoad`）。
   - 反例 `createPerShardSequencer` + `sortByShardLocalSeq` 复现了各分片从 1 各自发号、
     跨分片撞号且不单调的错误。

3. **缓冲的长度 = 两条消息的最大乱序跨度（`bufferMs = maxReorderSpanMs`）。**
   `measureMaxReorderSpan(arrivals)` 从到达记录量出逆序对的最大时间跨度，
   `bufferLengthForSpan(span)` 定出缓冲长度；默认标定上界 `MAX_REORDER_SPAN_MS = 1000`，
   `RENDER_BUFFER_MS = 1000`。`createOrderingBuffer` 按 seq 连续投递、缺口等待
   一个缓冲窗后放弃（避免丢消息卡死渲染）；`createChatClient` 把拉取/推送两路汇入
   同一台账，按 seq 去重并以 `minReceivedSeq/maxReceivedSeq` 水印对齐。

**两成误差的核对**用 `withinTolerance(actual, reference)`，分母是基准值 `reference`
（不是 `Math.max`），边界恰好 ±20% 算一致；`evaluateConclusions()` 汇总三个结论
并逐项核验（含两次跨度估算对基准的核对）。注意 `withinTolerance(125, 100) === false`
（按基准 100 算是 +25%），防止把容差边界改写成通过。

**确定性**：排序是纯函数，不依赖到达顺序与随机数；`replayDisplay` 与重放用例验证
同一批消息（含乱序/逆序到达、拉推重叠）重放两次得到完全相同的展示序号。

**取舍与反例**：强顺序要单分片、吞吐受限；会话分区把强顺序收敛到会话内换水平扩展。
对照路线见 `ORDER_STRATEGIES` / `rankOrderStrategies`（服务端全局序、客户端时间窗缓冲、
客户端本地时钟排序反例）。反例已读 `unreadByClientTime`：时钟快的设备用本地时间水位
会把别人后来的未读标成已读；正确的 `createRoom.markRead(user, seq)` 只记服务端序号。

## 主要 API

- `createRoom({ now })`：旧房间 API（send/sorted/merge/revoke/markRead/unread），排序已改为服务端序号。
- `createChatServer({ mode, shardCount, now })`：多会话服务端，`send` / `pullHistory` / `listMessages` / `route`。
- `createChatClient({ conversationId, bufferMs, now })`：`ingest(msg, 'pull'|'push')` / `tick` / `flush` / `display` / `renderedIds` 与水印计数。
- `mergePullPush({ pull, push })`、`reconcileOnReconnect({ server, client, ... })`、`replayDisplay(messages)`。
- `createOrderingBuffer({ bufferMs, now })`、`displayOrder`、`legacyClientTimeSort`。
- `routeShard`、`shardCountForLoad`、`measureMaxReorderSpan`、`bufferLengthForSpan`、`withinTolerance`、`evaluateConclusions`、`chooseOrdering`、`rankOrderStrategies`。
