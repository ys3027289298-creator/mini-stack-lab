# payment

`node --test` 跑自检。

- `createOrder`：订单状态机（created/paid/refunding/refunded/failed），含 `snapshot/restore` 供事务回滚。
- `verifyCallback`：回调验签 + 订单号 + 金额核对。
- `reconcile`：本地单与渠道单的订单级对账，只报差异。
- `idempotencyKey({ orderId, periodSeq })` / `createIdempotencyStore`：
  「订单号 + 周期序号」幂等键，等价数据库唯一约束 `UNIQUE(order_id, period_seq)`，回调重试不产生第二次副作用。
- `reconcileRenewalPeriods({ charges, grants })`：续费周期数对账，
  输出 `missing_grant`（扣了款没延期，需补授）、`duplicate_period_charge`（同周期重复扣款，转退款）、`extra_grant`。

续费回调的端到端编排（原子事务、outbox、重放等值、对账补授、模型对比）见 `../renewal/`。
