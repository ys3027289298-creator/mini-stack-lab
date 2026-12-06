# reimburse

报销域模块：额度/票据/日期/类别校验、多币种汇总、发票拆分，以及年底审计整改的
**发票号唯一性、作废分型、并发唯一约束、跨期额度口径、自批拦截接入**。

`node --test` 跑自检（根目录 `npm test` 会跑全部模块）。

## 业务规则（与审计问题一一对应）

1. **发票号是唯一标识**：同一张发票在系统里只能对应一条**仍占用发票号**的报销记录。
   - `duplicate(items, candidate)`：判重布尔值；无 `status` 的旧数据按有效处理。
   - `checkInvoiceNo(items, candidate)`：带原因的判重，返回 `duplicate_invoice` /
     `invoice_locked_pending_unlock` / `ok`。
2. **作废按原因分型**（原因字段 `voidReason`，策略见 `VOID_REASON_POLICY`）：
   - `entry_error`（填错，含中文“金额填错/录入错误”等别名，经 `normalizeVoidReason` 归一）：
     发票号自动释放，改对后可同票重报（`voidClaim` 返回 `released: true`）。
   - `duplicate_suspect`（疑似恶意重复）/ `other`（其他原因）/ 任何未知原因：
     发票号锁定，仍判重拦截，必须 `unlockInvoice` / `ClaimStore.unlock` 人工解锁并留审计字段。
3. **并行靠数据库唯一约束，不靠应用层查**：`ClaimStore` 是内存版报销表，带
   `receiptNo` 占用唯一索引（`occupancyKey` 即“哪些记录进唯一索引”的口径）。
   `insert` 命中冲突抛 `UniqueConstraintViolation`（`code: 'UNIQUE_CONSTRAINT_VIOLATION'`）；
   `submitClaim` 捕获后返回 `{ ok:false, stage:'constraint', reason:'duplicate_invoice' }`。
   应用层 `findOccupant` 查重只用于友好提示，并发 TOCTOU 窗口由唯一索引兜底
   （见 `test/invoice-guard.test.mjs` 的并行竞态测试与“三票两批次 18000”复盘测试）。
   前端按钮防重复点击只防手抖，服务端约束才防并行。
4. **跨期额度口径写进规则表、可追溯、不改历史**：
   - `QUOTA_RULE_TABLE` 是版本化规则表（数据，不是代码默认值）：v1 按 `submitDate`
     （提交时间年度），v2 起按 `invoiceDate`（发票日期年度，财务口径，2026-01-01 生效）。
   - `resolveRuleAt(table, at)` 取某时刻生效版本；`quotaAllocation` 在 `submitClaim`
     时把 `quotaYear / quotaBasis / ruleVersion` 快照盖到单据上。
   - `appendRuleVersion` 只追加新版本、不改旧版本（版本号重复报错）；
     `auditQuotaBasis` 用当前口径重算并报告差异，纯函数不改单据。
   - `yearQuotaUsage` / `checkYearQuota` 按快照年度归集分并校验年度预算；
     已作废单据默认不占额度（`includeVoided` 可查全量）。
5. **自批禁止**：`submitClaim` 的 `ctx.submitterId/approverId`（或单据上的同名字段）
   不同才放行；相同返回 `{ stage:'approval', reason:'self_approval' }`。
   链路上的“拉上级”由 `approval` 模块的 `ensureSuperiorApprover` 负责。

## 主要导出

| 导出 | 作用 |
| --- | --- |
| `validate(item, policy)` | 金额/类别限额、票据齐全、大额发票号、日期格式 |
| `total(items, { rate })` | 按分累加 + 多币种换算 |
| `split(amountCents, projects)` | 按项目拆分，余数给最后一笔 |
| `duplicate(items, candidate)` / `checkInvoiceNo(...)` | 发票号判重（感知作废分型） |
| `findDuplicateInvoiceGroups(records)` | 审计/月末对账：批量扫描存量单据中的重复发票组 |
| `VOID_REASON` / `VOID_REASON_POLICY` / `normalizeVoidReason(reason)` | 作废原因码、策略表、中文/别名归一 |
| `voidClaim(record, { reason, by, at })` / `unlockInvoice(record, ...)` | 作废分型 / 人工解锁 |
| `isInvoiceOccupied(record)` / `occupancyKey(record)` | 占用口径 / 唯一索引键 |
| `ClaimStore` / `UniqueConstraintViolation` | 表带唯一索引的存储层（并行兜底） |
| `submitClaim(store, input, policy, ctx)` | 提交编排：校验→自批→口径快照→查重→约束落库 |
| `QUOTA_BASIS` / `DEFAULT_QUOTA_RULE_TABLE` | 额度口径枚举与版本化规则表 |
| `resolveRuleAt` / `quotaYearOf` / `quotaAllocation` | 规则版本解析与额度年计算 |
| `appendRuleVersion` / `auditQuotaBasis` | 规则变更追加 / 口径差异审计（不改历史） |
| `yearQuotaUsage` / `checkYearQuota` | 年度额度台账与预算校验 |

## 自检

- `test/reimburse.test.mjs`：原有基础校验/汇总/拆分/判重用例（保持兼容）。
- `test/invoice-guard.test.mjs`：作废分型、人工解锁、唯一约束、并行竞态、审计复盘。
- `test/quota-rules.test.mjs`：规则表版本化、跨期口径、历史快照不可改写、年度预算。
- `schema.sql`：同一套规则的 PostgreSQL DDL（发票占用生成列 + 唯一索引、
  `quota_rule_versions` 规则表、解锁审计、自批 CHECK），与 JS 模型口径一致。
