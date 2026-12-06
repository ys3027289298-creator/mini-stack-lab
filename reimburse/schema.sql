-- 报销域生产库结构（PostgreSQL）。
-- reimburse/src/reimburse.mjs 的 ClaimStore / QUOTA_RULE_TABLE 是同一套规则的
-- 可执行内存模型与自检；本文件把“发票号唯一约束、作废分型占用口径、版本化额度
-- 规则表、人工解锁审计、自批约束”落到数据库 DDL。两者口径必须保持一致。

-- 报销单
CREATE TABLE reimbursement_claims (
  id                 BIGSERIAL PRIMARY KEY,
  claim_no           TEXT NOT NULL UNIQUE,
  receipt_no         TEXT,                         -- 发票号：一张发票的唯一标识
  amount_cents       BIGINT NOT NULL CHECK (amount_cents >= 0),
  category           TEXT NOT NULL,
  bill_date          DATE NOT NULL,                -- 单据日期（服务端校验 YYYY-MM-DD）
  invoice_date       DATE,                         -- 发票日期（财务口径的额度归属依据）
  submitted_at       TIMESTAMPTZ NOT NULL DEFAULT now(), -- 提交时间（旧口径的归属依据）
  status             TEXT NOT NULL DEFAULT 'active'
                       CHECK (status IN ('active', 'voided')),
  void_reason        TEXT,                         -- 作废原因码：entry_error / duplicate_suspect / other
  voided_by          TEXT,
  voided_at          TIMESTAMPTZ,
  manually_unlocked  BOOLEAN NOT NULL DEFAULT FALSE,
  unlocked_at        TIMESTAMPTZ,
  unlocked_by        TEXT,
  -- 额度口径快照：提交时按当时生效的规则版本盖戳；规则以后变更也不改本行
  quota_year         INT,
  quota_basis        TEXT CHECK (quota_basis IN ('invoiceDate', 'submitDate')),
  rule_version       TEXT,
  submitter_id       TEXT NOT NULL,
  approver_id        TEXT,
  -- 自批禁止：单据上的提交人与审批人标识不得相同；多审批链由 approval 模块的
  -- checkChainSelfApproval / ensureSuperiorApprover 在应用层保证至少有一名上级
  CONSTRAINT chk_no_self_approval
    CHECK (approver_id IS NULL OR submitter_id <> approver_id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 发票号占用键，与 reimburse.mjs 的 occupancyKey() 同口径：
--   active 记录                 -> receipt_no（占用）
--   voided + entry_error        -> NULL（填错作废，发票号已释放，可同票重报）
--   voided + 其他原因且未解锁    -> receipt_no（锁定，须人工解锁）
--   已人工解锁                   -> NULL（释放）
-- 应用层写入前会用 normalizeVoidReason 把中文/别名归一为规范原因码，
-- 所以这里只需识别规范码；任何非 entry_error 的原因一律从严锁定。
ALTER TABLE reimbursement_claims
  ADD COLUMN invoice_occupancy_key TEXT
  GENERATED ALWAYS AS (
    CASE
      WHEN receipt_no IS NULL THEN NULL
      WHEN status = 'active' THEN receipt_no
      WHEN status = 'voided'
           AND manually_unlocked = FALSE
           AND COALESCE(void_reason, 'other') <> 'entry_error' THEN receipt_no
      ELSE NULL
    END
  ) STORED;

-- 真正的并行兜底：唯一约束落在数据库索引上。
-- 唯一索引对多个 NULL 不冲突，因此被释放的发票号（占用键为 NULL）可以重新插入；
-- 同一发票只要还有一条未释放记录，第二个并发事务就会收到 unique_violation，
-- 不需要、也不能只靠应用层“先 SELECT 再 INSERT”。
CREATE UNIQUE INDEX uq_reimbursement_invoice_occupancy
  ON reimbursement_claims (invoice_occupancy_key);

-- 若不使用生成列，active 场景的等价部分唯一索引为：
-- CREATE UNIQUE INDEX uq_reimbursement_invoice_active
--   ON reimbursement_claims (receipt_no) WHERE status = 'active';
-- 锁定作废（duplicate_suspect / other 未解锁）的占用由上面的生成列索引覆盖。

-- 版本化额度口径规则表：口径是表里的数据，不写死在代码默认值里。
-- 口径变更 = 追加新版本 + 生效时间；历史单据用 rule_version 快照追溯，不被新口径改写。
CREATE TABLE quota_rule_versions (
  version        TEXT PRIMARY KEY,                 -- quota-basis-v1 / v2 / ...
  basis          TEXT NOT NULL CHECK (basis IN ('invoiceDate', 'submitDate')),
  effective_from TIMESTAMPTZ NOT NULL,
  changed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  changed_by     TEXT NOT NULL,
  note           TEXT
);

INSERT INTO quota_rule_versions (version, basis, effective_from, changed_at, changed_by, note) VALUES
  ('quota-basis-v1', 'submitDate', '2000-01-01T00:00:00Z', '2000-01-01T00:00:00Z', 'system',
   '旧口径：年度额度按提交时间所在年度归集'),
  ('quota-basis-v2', 'invoiceDate', '2026-01-01T00:00:00Z', '2025-12-20T00:00:00Z', 'finance',
   '财务要求：跨期发票的年度额度按发票日期所在年度归集');

-- 人工解锁审计：非填错原因的作废必须经人工解锁，留痕可查
CREATE TABLE invoice_unlock_audits (
  id           BIGSERIAL PRIMARY KEY,
  receipt_no   TEXT NOT NULL,
  claim_id     BIGINT REFERENCES reimbursement_claims (id),
  unlocked_by  TEXT NOT NULL,
  reason       TEXT NOT NULL,
  unlocked_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 年度额度预算（按单据快照的 quota_year 归集已用额度）
CREATE TABLE year_quota_budgets (
  year         INT PRIMARY KEY,
  budget_cents BIGINT NOT NULL DEFAULT 0
);
