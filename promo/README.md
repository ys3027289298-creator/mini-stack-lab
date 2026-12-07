# promo

促销域模块：门槛、叠加、互斥、最优组合。

`node --test` 跑自检（根目录 `npm test` 跑全部模块）。

优惠券超发复盘后同步过来的两条口径：

- **互斥不只看 kind**：`conflictReason(a, b)` 先比 `campaignId`（同活动跨类别互斥），
  再比 `kind`；`stack()` 同时维护两套 seen 集合。事故里漏掉的正是“不同类别、
  同一活动编号”的促销组合。
- **减免先合并、后取小一次**：`combineAmount(promos, amount)` 把面额相加后再与
  订单金额取小；`best()` 只调用它。取小落在每张促销上会把超出订单金额的部分也减掉，
  事故单平均多减 30 元。

## 自检

- `test/promo.test.mjs`：原有门槛/叠加/最优用例。
- `test/campaign.test.mjs`：活动编号互斥与 kind 互斥的重叠判定。
