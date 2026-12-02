# subscribe

`node --test` 跑自检。

- `nextPeriod(start, cycle)` / `periodEndForSeq(start, cycle, seq)`：
  按日历周期推进；后者返回第 `seq` 个周期的确定性到期时间，不依赖处理时刻。
- `createSubscription`：周期计费、宽限期（默认 `GRACE_PERIOD_MS = CHANNEL_REDEBIT_WINDOW_MS = 3 天`，
  时长由支付渠道补扣窗口定出）、续费、失效、退款折算。
- `grant({ orderId, periodSeq })`：按「订单号 + 周期序号」幂等授予权益，
  同一键重复 / 整批重放 / 乱序处理都得到同一个 `periodEnd`；含 `grants()` 与 `snapshot/restore`。

续费回调编排、对账周期（24h）与两种续费模型对比见 `../renewal/`。
