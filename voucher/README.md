# voucher

代金券域模块：核销、叠加、门槛、过期、临期提示。

`node --test` 跑自检（根目录 `npm test` 跑全部模块）。

优惠券超发复盘后同步过来的两条口径：

- **互斥补活动编号**：`conflictReason(a, b)` 在 `same_kind` 之外先判 `same_campaign`；
  `stack()` 同时按 kind 与 campaignId 去重。两张不同种类但同活动编号的券不能叠加。
- **叠加合并后只取小一次**：`stack()` 先筛可用券、按面额从大到小取（同类/同活动只留一张），
  把选中券面额相加后再与订单金额取小一次，返回 `discount` / `payable` / `face`。
  取小若落在每张券上，合并后的面额不再受订单金额约束，是超发的根因，事故单平均多减 30 元。

## 自检

- `test/voucher.test.mjs`：原有可用性/抵扣/叠加/临期用例（兼容原有导出）。
- `test/campaign.test.mjs`：活动编号互斥与合并后取小。
