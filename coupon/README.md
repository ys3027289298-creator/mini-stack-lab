# coupon

优惠券域模块：适用判定、叠加与互斥、最优组合、分摊，以及发券侧的四层防超发：
**减免合并后统一取小、互斥补活动编号、发券幂等、预算先扣后发、发放对账**。

`node --test` 跑自检（根目录 `npm test` 会跑全部模块）。

## 事故与规则（与超发复盘一一对应）

八千张券、面额二十四万，超发后追回十九万，剩余五万已被核销。起点是减免计算里
“取小”的位置：每张券各自与订单金额取小之后才把多张券合并——合并后的面额可以
超过订单金额，多减部分 = 合并面额 − 订单金额，事故单平均 30 元。

1. **合并之后统一取小一次**：`totalDiscount(coupons, amount)` 先把各券面额相加，
   最后只和订单金额取小一次；`best()` 只走这个出口。`overDeduct(coupons, amount)`
   给出取小落在合并之前时的多减量，用于扫历史单复核。
   判据：无论几张券，最终减免不超过订单金额。
2. **互斥补一层活动编号**：提交时只校验了券类别（category）；两张不同类别但
   共享 `campaignId` 的券没有校验。`conflictReason(a, b)` 按位置优先级判定
   `same_campaign` → `same_group` → `same_category`；`campaignConflicts(coupons)`
   按活动编号分组，审计时跑一遍就能看到漏掉的组合。`applicable()` 同时接受
   `order.appliedCampaigns` 与 `order.applied`（对象形式）两种入参。
3. **发券幂等**：幂等键 = 用户 + 活动（`idempotencyKey`）。同一用户两台设备并发
   领取时，“先查后写”的两个请求都会查到“未领过”；防线是 `ClaimStore` 的唯一索引
   抛 `UniqueConstraintViolation`，服务层把它翻译成 `already_claimed` 重放。
   同一键只能成功一次，做不到就是必然超发。
4. **预算先扣后发**：`ClaimStore.claim()` 固定顺序「扣预算 → 发券」，扣不到额度
   直接 `budget_exhausted`，宁可少发不能超发；发券失败（含并发唯一冲突）把额度
   还回（日志 `budget_refund`）。`budgetLeaks(events)` 扫“只有 issue、没有同键
   budget_deduct”的日志，就是事故里那十二条“发券成功但预算没扣”。
5. **发放对账**：等式 `issued = redeemed + unused + voided`（`reconcile`），
   跑一遍就能看到 800 张缺口。`thresholdFor(scale)` 按单次活动规模定阈值
   （默认 0.5%，至少 1 张）；`dailyReconcile(campaigns, { write })` 每日跑，
   写差异表（`createDiffTable`），超阈值的行进 `alerts()` 并告警。

## 主要导出

| 导出 | 作用 |
| --- | --- |
| `applicable(coupon, order)` / `discount(coupon, amount)` | 单券适用判定 / 单券减免（保留原语义） |
| `conflictReason` / `hasConflict` / `campaignConflicts` | 互斥判定（活动编号优先）与存量扫描 |
| `totalDiscount(coupons, amount)` / `overDeduct(...)` | 合并后统一取小的唯一出口 / 取小错位时的多减量 |
| `best(coupons, order, { maxDepth })` | 最优组合，返回 `off` / `ids` / `payable` |
| `allocate(off, items)` | 多券按商品金额比例分摊 |
| `idempotencyKey(userId, campaignId)` | 发券幂等键 |
| `ClaimStore` / `UniqueConstraintViolation` | 内存发放表：唯一索引 + 预算 + 发券/核销/作废/台账 |
| `budgetLeaks(events)` | 扫“发券成功但预算没扣”的日志 |
| `reconcile(counts)` / `thresholdFor(scale)` | 对账等式 / 按规模定告警阈值 |
| `createDiffTable()` / `dailyReconcile(...)` | 每日差异表与告警 |
| `CLAIM` | 券状态枚举：`issued` / `redeemed` / `voided` |

## 自检与库结构

- `test/coupon.test.mjs`：原有适用/折扣/最优/分摊用例（保持兼容）。
- `test/issuance.test.mjs`：合并后取小、活动编号互斥、幂等、预算顺序、日志审计、对账。
- `schema.sql`：同一套规则的 PostgreSQL DDL（幂等键生成列 + 唯一索引、预算
  CHECK 与条件扣减、每日差异表 + 告警阈值），与 JS 模型口径一致。
- 前端领券按钮只负责发起请求；校验、预算扣减与发券都在服务端完成。
