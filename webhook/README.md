# webhook

出站回调：投递分类、指数退避 + 抖动重试、签名信封复用、幂等键、接收方验签去重，以及确定性可靠性仿真。

```bash
node --test                      # 全仓自检（含本模块 40 例）
node --test webhook/test/        # 只跑 webhook
npm run bench:webhook            # 事故复现/三结论仿真，产出 artifacts/*.json
```

事故复盘与三个定量结论见 `artifacts/report.md` 与 `artifacts/conclusions.json`。

## 核心约定（事故整改）

1. **退避**：`delay_k = min(base·2^k, cap)·(0.5+0.5·U)`（equal jitter）。生产标定
   `WEBHOOK_RELIABILITY.backoff = { baseMs: 12000, factor: 2, maxMs: 60000, jitter: 'equal' }`，
   基数 = 对方典型恢复耗时（题述「十几秒」锚定 12s）；`maxAttempts = 3`。
2. **签名复用**：一个事件只签名一次，`prepareWebhookMessage()` 生成冻结信封
   `{ eventId, idempotencyKey, timestamp, signature, payload }`，`deliver` 在重试循环外
   构造一次，所有尝试复用同一 `signature` 与 `timestamp`——重试时绝不重新取时间戳签名。
3. **幂等键组成**：`whk:v1:{appId}:{eventType}:{eventId}`（例
   `whk:v1:orders:order.created:evt_1000`），不含时间戳/签名/尝试次数；
   键覆盖进签名规范串，与签名一起冻结、全程复用。

## API

- `createDispatcher({ maxAttempts, timeoutMs, backoff, rng, sleep, now, secret, isBusinessSuccess })`
  —— 分发器。`classify(status)`：2xx `ok`；429/5xx `retry`；其余 4xx `drop`。
  `deliver(input, send)`：`input = { url, payload }`（旧用法，send 收到原始 payload）
  或 `{ url, event }` / `{ url, secret, eventId, ... }`（自动构造并复用签名信封）；
  `send(url, request, timeoutMs, meta)` 可返回状态码数字或 `{ status, body }`；
  `isBusinessSuccess(body)` 判定 2xx 内的业务 ACK，业务失败按可重试处理。
  `history()` 返回投递日志。默认 `backoff` 是小基数（100ms）等抖动，供单测快速运行；
  生产用 `createProductionDispatcher(options)`（12s 标定 + 真实定时器）。
- `signPayload(payload, secret, timestamp)` —— 历史签名 API（FNV-1a，行为不变）。
- `prepareWebhookMessage(event, { secret, now })` / `signEnvelope(envelope, secret)` /
  `canonicalSignString(...)` / `fnv1aHex` / `mulberry32(seed)`。
- `composeIdempotencyKey({ appId, eventType, eventId })`。
- `createWebhookReceiver({ secret, windowMs, now })` —— 对方侧参考流水线：
  验签 → 时间窗（默认 300000ms）→ 签名缓存 → 幂等键去重；`accept(envelope)` 返回
  `{ ok, reason, duplicate }`，`stats()` 查看计数。
- `backoffDelayMs(policy, attempt, rng)` —— 纯函数退避延迟。

## 仿真（`src/reliability-sim.mjs`，无网络、固定种子、虚拟时钟）

- `runPushBatch / simulatePushEvent`：事故时间线复现（旧固定间隔 vs 退避抖动）。
- `overlapAnalysis`：题述 `P≈W/I` 式子与实测三点聚窗率对照。
- `runSignatureExperiment`：复用/重签 × 幂等优先/签名键缓存 的 2×2 重复率矩阵。
- `compareArchitectures`：推-ACK 重试 vs 对方轮询拉取的延迟/重复率与权重画像排序。
- `replaySameBatchTwice`：同批重放两次的发送次数与轨迹哈希一致性。
- `sensitivitySweep`：5 种子 × 3 高峰窗稳健性；`runBusinessAckExperiment`：2xx 业务失败反例。
