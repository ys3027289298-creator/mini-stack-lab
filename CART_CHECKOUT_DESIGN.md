# 购物车与结算不一致：三处结论的修复记录

题目里的三个问题各对应一个结论，代码分别落在 `coupon`、`checkout`、`sync` 三个模块，
`cart` 补上整数分快照价。全部金额计算只走整数分；`npm test` 564 项全过（基线 522，新增 42），
`npm run scenario` 与 `npm run sync-sim` 两个脚本退出码均为 0。

## 结论一：金额的计算单位是最小货币单位（分），比例优惠在分上算完再四舍五入

购物车累加本来就是按分的（`cart/src/cart.mjs` 的 `total()` 用 `priceCents * qty` 整数累加），
差钱出在优惠券那一侧：比例优惠在元上算，中间还按角取了整。题目给的式子直接落成
`coupon/src/coupon.mjs` 里的 `percentOffCents(priceCents, payRate)`：

```
优惠额(分) = roundHalfUp(原价(分) × 折扣率)
```

注意折扣率取优惠率：八折是支付比例 `value = 0.8`，优惠率是 `1 - 0.8 = 0.2`。

一件 39.9 元的商品：原价 3990 分，`3990 × 0.2 = 798` 分，优惠 7.98 元，应付
`3990 - 798 = 3192` 分 = 31.92 元，和题目一致。旧路径把优惠在角上取整，
`round(7.98 元 / 0.1) × 0.1 = 8.00 元 = 800 分`，应付变成 3190 分 = 31.90 元，每件少算 2 分。
`checkout/scripts/cart-flow-replay.mjs` 里把 20 件同款累加：正确总额 63840 分（638.40 元），
旧角取整口径 63800 分（638.00 元），差 40 分，正好是题目说的「几件累加差出几毛」。

取整用 `roundHalfUpCents`（四舍五入，半分进位），优惠额取整后再减，而不是把最终价取整。
`discountCents` 统一处理固定额（`offCents`，单位分）、比例（`value`/`payRate` 支付比例、
`maxOffCents` 封顶）和不超过订单金额的钳制；`bestCents` 是原有 `best` 组合枚举的分单位版本，
互斥组、不可叠加、枚举顺序都保持原语义。旧的元单位 `discount`/`best`/`allocate` 一行未改，
原有 17 个券测试和全仓 522 个基线测试不受影响；`checkout` 入口用 `normalizeCoupon`
把旧写法 `{ type:'reduce', value:30 }`（value 为元）换算成 `offCents: 3000`。

## 结论二：价格在结算时统一取当前值，购物车里的旧价只用于提示变动

购物车行在 `cart.add` 时同时存元价 `price` 和整数分快照 `priceCents`。快照回答的是
「加入时看到的价格」，不是结算依据。新模块 `checkout/src/checkout.mjs` 的 `buildCheckout`
做这件事：每行先用 `key = sku|spec` 向注入的价目表（普通对象 / Map / `(line) => 分` 函数）
取**当前价**，缺价返回 `{ ok:false, reason:'price_unavailable' }`，不拿旧价硬算；
然后在当前价小计上跑分单位券引擎，得到 `totalCents`。

旧快照没有被丢掉，它产出 `priceChanges`：每行的 `snapshotPriceCents` 对 `priceCents`，
带 `deltaCents` 和按数量算的 `lineDeltaCents`，购物车页面据此显示「该商品已从 39.9 变为 42.9」。
脚本里的例子：加购快照 3990 分、结算当前价 4290 分，八折优惠 `4290 × 0.2 = 858` 分，
结算应付 3432 分（34.32 元），变价提示里 `deltaCents: 300`。

这样「购物车总价和结算页不一致」分成两种情况，都有确定处理：价目没变时，购物车快照口径
`buildCartView`（价目表就是各行快照价，其余走同一个 `buildCheckout`）与结算口径的
`totalCents` 逐分相等，测试 `购物车快照口径与结算当前价口径在无价变时逐分一致` 锁住这个不变量；
价目变了时两页金额本来就该不同，差额由 `priceChanges` 解释，结算金额一律以当前价为准。
`checkoutFromCart(cart, { catalog, coupons })` 直接接 `createCart()` 的产物，
`createCart` 元价入车、`priceCents` 归一、结算出 3192 分的链路有测试覆盖。

## 结论三：购物车存服务端，本地只做缓存；合并按最后修改时间，删除单独打墓碑

手机加了商品、网页结算为空，是因为购物车在每台设备本地各存一份。修复把 `sync/src/sync.mjs`
里的同步原语落到购物车场景：

- `createServerCart()` 是服务端购物车（Map 存储 + 单调 `rev`），是唯一事实源；
  `upsertLine` 写入活行信封 `{ key, sku, spec, qty, priceCents, deleted:false, at, node }`，
  `removeLine` 不删 key，而是写墓碑 `{ key, deleted:true, at, node }`。
- `mergeCartStates(local, remote)` 是纯函数，逐 key 用 `cartEnvelopeWinner` 做 LWW：
  `at` 大的赢；`at` 相同按 `node` 字典序定胜负（与既有 `mergeFields` 同一约定），
  没有随机分支。墓碑和活行走同一条规则，所以删除是一个带时间的事实，不会被旧副本无视。
- `createCachedCart({ server, node, online })` 是本地缓存客户端：写操作先落本地缓存
  （加购/删除立即生效，离线也能用），在线时写穿服务端，离线时进 `pending` 队列，
  `sync()` 依次 pull（LWW 合入服务端状态，含墓碑）→ flush 积压 → 再 pull 收敛。

题目给的反例时序在测试里原样复现：手机 t=10 加 X，网页 t=20 删 X（墓碑）。
如果只在登录瞬间拿手机的旧本地购物车整份覆盖服务端（测试 `反例对照：登录瞬间用旧本地全量覆盖会把已删除商品加回来`
里的 naive 路径），服务端回到 `X 活行@10`，网页下次拉取 X 原样回来。
我们的路径下，任何旧信封推上来都过 LWW：`server.apply(旧加购@10)` 碰到墓碑@20 仍然保留删除，
测试 `服务端购物车：删除写墓碑…` 和 `离线期间另一台设备删了同一商品，恢复同步不会复活` 覆盖了
「旧设备迟到写入」和「离线恢复」两种复活路径。

另外两种同步方式用同一组事件做了确定性对照（`sync/bench/sync-modes-sim.mjs`，
事件：P 在 t=1 加 X(39.9)、t=2 加 Y(19.9)、t=12 加 Z(59.9)；W 在 t=10 删 X；W t=20 结算），
脚本实际输出：

| 方案 | 网页结算商品 | 网页结算金额 | X | 不一致窗口 | 离线 | 删除传播 |
|---|---|---|---|---|---|---|
| 本地各存一份（现状） | 空车 | 0 分 / 0.00 元 | 无此车 | 永久不同步 | 支持且最快 | 不跨端 |
| 实时推送 WebSocket | Y,Z | 7980 分 / 79.80 元 | 已删 | 约一个 RTT（脚本取 0.2s） | 需断线重连/队列 | 墓碑即时传播 |
| 结算时合并（带墓碑） | Y,Z | 7980 分 / 79.80 元 | 已删 | 最长=两次同步间隔（本例 Z 滞后 8s） | 支持 | 合并时按时间传播 |
| 结算时合并（删除无标记） | X,Y,Z | 11970 分 / 119.70 元 | 复活 | 同结算合并 | 支持 | 物理删除后 key 消失，被旧副本带回 |
| 服务端 LWW + 本地缓存（采用） | Y,Z | 7980 分 / 79.80 元 | 已删 | 写穿约一个 RTT；离线走 pending | 本地可写，恢复 flush | 墓碑随 LWW 收敛 |

取舍很直接：纯本地最快、能离线，但多端永远对不上，就是题目第一个现象；实时同步延迟最低，
但要维持长连接和重连去重（仓库 `realtime` 模块已有心跳/重连/去重原语可接）；
结算时合并请求最少、实现简单，代价是两次同步之间有陈旧窗口，而且必须带墓碑，
否则物理删除在逐 key 合并里会被另一端的旧行顶回来（对照表第 4 行，金额从 79.80 变成 119.70）。
采用方案把服务端 LWW 作为默认写路径，本地缓存保证读和离线体验，同步时机天然包含结算前 pull，
所以它同时覆盖了「实时」的收敛速度和「结算合并」的低请求量；真正接生产时，
把 `createServerCart` 的 Map 换成持久化存储、把 `server.apply` 挂到 HTTP/WS 通道即可，
合并规则和金额内核不用动。

## 确定性：同一组操作重放两次给同样的金额

金额链路没有 `Date.now()`、`Math.random()` 或浮点中间取整：价目表、券、`now` 全部注入，
`buildCheckout` 是纯函数；同步合并只依赖信封里自带的 `at` 和 `node`。
测试里 `同一组操作重放两次，金额与完整报价完全相同` 对两次 `replayCartCheckout` 做 `deepEqual`
（含全部行与券步骤），`事件日志重放两次，服务端状态与有效行完全相同` 对 `replayCartEvents`
做状态深比较；两个脚本也各自重放并打印相等结果（场景脚本第 4 节 `ALL CHECKS PASSED`）。

## 改动清单

- `coupon/src/coupon.mjs`：新增 `roundHalfUpCents`、`percentOffCents`、`discountCents`、
  `applicableCents`、`bestCents`；原有元单位 API 不变。
- `coupon/test/coupon.test.mjs`：新增 12 个测试（题目数字、取整、封顶、组合、重放）。
- `cart/src/cart.mjs`：`add` 支持 `priceCents` 快照、合并保留首次快照价；`total` 优先整数分。
- `cart/test/cart.test.mjs`：新增 4 个测试。
- `checkout/src/checkout.mjs`（新）：`yuanToCents`、`normalizeCoupon`、`createCatalog`、
  `foldCartOps`、`buildCheckout`、`buildCartView`、`checkoutFromCart`、`replayCartCheckout`。
- `checkout/test/checkout.test.mjs`（新）：15 个测试，含题目原样场景、20 件价差累积、
  涨价/降价变价提示、缺价/非法数量、券换算与组合、createCart 打通、双次重放。
- `checkout/scripts/cart-flow-replay.mjs`（新）：题目链路脚本，`npm run scenario`。
- `sync/src/sync.mjs`：新增 `cartEnvelopeWinner`、`mergeCartStates`、`createServerCart`、
  `createCachedCart`、`replayCartEvents`；原有版本向量与 `mergeFields` 不变。
- `sync/test/sync.test.mjs`：新增 11 个测试（LWW、墓碑防复活、双端收敛、离线队列、
  登录覆盖反例、事件重放）。
- `sync/bench/sync-modes-sim.mjs`（新）：三种同步方式对照模型，`npm run sync-sim`。
- `checkout/README.md`（新）、`package.json` 增加两个脚本入口、本文件。

验证：`npm test` → tests 564 / pass 564 / fail 0；`npm run scenario` 与
`npm run sync-sim` 均 `ALL CHECKS PASSED` / 退出码 0。
