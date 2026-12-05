# coupon

优惠券：适用判定、叠加规则、最优组合、互斥，以及核销状态机
（下单锁定 → 支付置已用 / 超时释放、退款按发放场景退回）。

`node --test` 跑自检（含 `test/coupon-redemption.test.mjs`）。
`node coupon/scripts/replay-check.mjs` 输出事故复现、并发重放与三个结论的证据，并重写
`../artifacts/coupon-policy.json`。

## 事故

满减券规则是「每人限用一张」。旧实现把「校验」和「核销」拆成了两步：

- 下单时只调 `applicable`（只读判定，不写状态）；
- 支付回调里才把券标记成已用。

于是校验通过之后、回调到达之前，同一张券仍显示可用。用户用同一张券下两单，
两单都通过校验、都进了支付，回调各标记一次 → **同一张券核销两次**。
写成状态式子就是：券只有 `available → redeemed` 两条边，中间没有占位状态，
校验和扣减不是同一个原子动作。

## 三个结论

| # | 结论 | 取值 | 依据 |
| --- | --- | --- | --- |
| 1 | **锁定的时机** | 下单即锁：`available --lock--> locked`，与订单创建同一事务 | 校验通过立刻占住；锁定后其它请求查不到可用券。反例（只在支付时校验）并发下同一张券可通过多次 |
| 2 | **锁的超时时长** | **1 800 000 ms = 30 分钟**（= 订单支付超时） | 与 `order.checkTimeout` 的 `timeoutMs` 同一个数：支付超时之后订单就关闭，锁与订单同一时刻到期。两成区间 24~36 分钟 |
| 3 | **退款时的处理** | 按券的发放场景：**活动券不退**（保持已核销）、**补偿券退回**（回到可用，可再用） | 活动券退款退回会被「下单-退款」循环套取下一单优惠；补偿券是事故/售后补偿，退款应保留用户权益 |

`COUPON_POLICY` / `LOCK_POLICY` / `REFUND_POLICY` 是这三个结论的代码形态，测试逐条断言。

## 状态机

```
                 lock(下单)                 confirm(支付回调)
  available ────────────────▶ locked ────────────────────────▶ redeemed
      ▲                         │                                 │
      │      release(关单/超时)  │                                 │ refund(补偿券)
      └─────────────────────────┘                                 │
      ◀───────────────────────────────────────────────────────────┘
                          （活动券 refund 保持 redeemed）
```

- 锁带 `expiresAt = 订单 createdAt + 支付超时`；`lockExpired` / `sweepExpired` 只对「已到期且订单已关闭」的锁释放，
  不会把支付回调途中的锁放掉。
- 锁只属于那一单：别的单 `confirm` / `release` 返回 `other_order`。
- `applicable` 先看状态：非 `available` 直接 `not_available`，这是「锁定后再校验就查不到可用券」的落点。

## 为什么是下单锁定，不是支付时原子扣减

三种做法按「超发风险、体验代价」两项排序（`LOCK_POLICY.rankBy`，`scripts/replay-check.mjs` 精确计数）：

| 做法 | 超发（K=4 并发下的超量） | 体验代价（白填信息人数） | 需要过期释放 |
| --- | --- | --- | --- |
| **下单锁定** | **0** | **0**（在下单页就被拦，还没填支付信息） | 是 |
| 支付时原子扣减 | 0 | K−1（付到一半因券失败被拒） | 否 |
| 只在支付时校验（反例） | **K−1** | 0 | 否 |

超发风险优先比较（0 者优先），再比体验：下单锁定胜出。它的代价是未支付期间券被占着，
由锁超时释放兜底——这就是结论 2 必须和订单支付超时对齐的原因。

## 重放确定性

同一串并发下单跑两遍（`scripts/replay-check.mjs` 的 `runFixedBatch`，两份全新状态）：

- 8 个并发请求同一张券，每遍都只有 1 单成功、其余 7 单 `not_available`；
- 每遍核销次数都是 1，接受/拒绝的订单集合与券的最终状态逐字相同。
- 结果不依赖处理时刻，只依赖输入与券状态。

## 文件

- `src/coupon.mjs`：原有判定/折扣/组合/分摊，新增 `createRedemption`（核销状态机）、
  `lockTtlForPaymentTimeout`、`REFUND_POLICY` / `refundPolicyFor`。
- `src/checkout.mjs`：券与订单的编排（下单锁定、支付核销、关单释放、超时清扫、退款），
  `LOCK_POLICY` / `COUPON_POLICY` 与两成容差工具。
- `test/coupon-redemption.test.mjs`：23 个用例覆盖三个结论、状态机边、幂等与并发重放。
- `scripts/replay-check.mjs`：可复现证据，退出码非 0 即有不变量被破坏。
- 依赖的原语：`../order/src/order.mjs` 的 `createOrder` / `DEFAULT_PAYMENT_TIMEOUT_MS` / `checkTimeout`
  （超时关单这次一并修正：`created → closed` 是会落历史的真实流转，原始实现两个分支都返回 `closed:false`）。
