# quotation/migration

报价单迁移：折扣「金额 / 百分比」双类型模型、历史数据转换、分组核对、先写后删 + 快照。

`node --test` 跑自检（在仓库根目录或本目录均可）。

## 事故复盘

迁移后两边行数一致，金额合计差 1,847.32 元。根因：

- 老表折扣记**金额**，新表记**百分比**，迁移脚本把金额字段按百分比解析；
- 行数一样、合计不同 → 按报价单号分组比，42 张单子对不上，差异全部落在有折扣的行；
- 金额和百分比在数据模型上是两种东西，不能共用一个字段。

## 模块划分

- `src/discount-model.mjs` — 折扣双类型
  - `makeDiscount(type, value)` / `discountAmount(cents, disc)`：拆成「类型 + 值」，取值时按类型解释；
  - `amountToPercent(amount, gross)`：历史数据转换，公式 `金额 / 原价`，四舍五入到小数点后四位，少一位累加回来差几分；
  - `reconcile(oldRows, newRows)`：按单号分组求差，差的绝对值超过 1 分（金额最小精度）才标出；
  - `parseAmountAsPercent(row)`：复现当时的误读 bug。
- `src/migrate.mjs` — 两条迁移路，各算一次
  - `migrateWriteFirst`：**先写新表 → 核对通过 → 留快照 → 再删旧表**，中途失败旧表原样保留、新表回滚；
  - `migrateDeleteFirst`：先删后插，顺利时更快，但插入前失败就两头空（仅作对照）；
  - `snapshotRetention`：快照保留期由财务结账周期定，当月一个月、跨月两个月；
  - `migrationReport`：导出迁移报告。
- `src/reconcile-api.mjs` — 服务端核对接口与前端对比页视图模型。

## 约定

- 金额一律按**分（整数）**运算，百分比是无量纲数；
- 历史数据的折扣类型全部视为金额；
- 核对阈值由金额精度定出：容差 0.01 元 = 1 分。
