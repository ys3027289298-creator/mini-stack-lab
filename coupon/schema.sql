
-- 优惠券发券生产库结构（PostgreSQL）。
-- coupon/src/coupon.mjs 的 ClaimStore / reconcile / dailyReconcile 是同一套规则的
-- 可执行内存模型与自检；本文件把“互斥活动键、发券幂等唯一键、预算先扣后发、
-- 每日对账差异表与告警阈值”落到数据库 DDL。两者口径必须保持一致。
--
-- 事故背景：八千张券、面额二十四万，追回十九万，剩余五万已核销。
-- 根因是减免“取小”的位置在合并之前；下面四层是配套的防超发结构。

-- 活动：预算在活动上，扣减与发券必须同事务
CREATE TABLE coupon_campaigns (
  campaign_id    TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  total_budget_cents BIGINT NOT NULL CHECK (total_budget_cents >= 0),
  used_budget_cents  BIGINT NOT NULL DEFAULT 0
                     CHECK (used_budget_cents >= 0),
  -- 预算不能被扣成负数；扣减语句必须带这条约束的 WHERE 条件
  CONSTRAINT chk_budget_not_over
    CHECK (used_budget_cents <= total_budget_cents),
  active         BOOLEAN NOT NULL DEFAULT TRUE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 券模板：互斥键由“类别 + 活动编号”共同定出。
-- 事故里提交时只校验了 category，跨类别同 campaign_id 的组合漏掉了；
-- 判定互斥时必须两个键都看（见 coupon.mjs 的 conflictReason）。
CREATE TABLE coupon_templates (
  id             BIGSERIAL PRIMARY KEY,
  campaign_id    TEXT NOT NULL REFERENCES coupon_campaigns (campaign_id),
  category       TEXT NOT NULL,       -- full_reduce / percent / ...
  face_value_cents BIGINT NOT NULL CHECK (face_value_cents > 0),
  min_amount_cents BIGINT NOT NULL DEFAULT 0,  -- 门槛：只看订单金额
  stackable      BOOLEAN NOT NULL DEFAULT TRUE,
  expires_at     TIMESTAMPTZ
);

-- 互斥键：同一活动编号跨类别也只允许用一个（业务口径）
CREATE INDEX idx_coupon_templates_campaign_category
  ON coupon_templates (campaign_id, category);

-- 领取记录：幂等键 = 用户 + 活动。
-- 服务端“先查后写”在两台设备并发下两个请求都会查到“未领过”，
-- 唯一索引是并行窗口的唯一兜底；应用层查询只用于友好提示。
CREATE TABLE coupon_claims (
  id             BIGSERIAL PRIMARY KEY,
  user_id        TEXT NOT NULL,
  campaign_id    TEXT NOT NULL REFERENCES coupon_campaigns (campaign_id),
  template_id    BIGINT NOT NULL REFERENCES coupon_templates (id),
  value_cents    BIGINT NOT NULL CHECK (value_cents > 0),
  idempotency_key TEXT GENERATED ALWAYS AS (user_id || ':' || campaign_id) STORED,
  status         TEXT NOT NULL DEFAULT 'issued'
                   CHECK (status IN ('issued', 'redeemed', 'voided')),
  void_reason    TEXT,
  claimed_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  redeemed_at    TIMESTAMPTZ,
  voided_at      TIMESTAMPTZ,
  CONSTRAINT chk_redeem_state
    CHECK (status <> 'redeemed' OR redeemed_at IS NOT NULL),
  CONSTRAINT chk_void_state
    CHECK (status <> 'voided' OR void_reason IS NOT NULL)
);

-- 同一个用户在同一活动只能成功一次：唯一索引落在幂等键上
CREATE UNIQUE INDEX uq_coupon_claim_idempotency
  ON coupon_claims (idempotency_key);

-- 预算扣减与发券同事务：先扣后发，扣不到就不发。
-- 用单条 UPDATE 的条件扣减拿到行锁，避免“先 SELECT 剩余再发券”的竞态；
-- 0 行受影响即预算不足，回滚整个事务。
--   UPDATE coupon_campaigns
--      SET used_budget_cents = used_budget_cents + $value
--    WHERE campaign_id = $campaign
--      AND used_budget_cents + $value <= total_budget_cents;
-- 然后 INSERT INTO coupon_claims ...；两步同一事务，失败一起回滚。
-- 事故里“发券成功但预算没扣”的 12 条日志，就是这两步跨了事务。

-- 每日对账差异表：定时任务每天写一张。
-- 等式：issued = redeemed + unused + voided，diff 即缺口。
CREATE TABLE coupon_reconciliation_diffs (
  id             BIGSERIAL PRIMARY KEY,
  day            DATE NOT NULL,
  campaign_id    TEXT NOT NULL,
  scale          BIGINT NOT NULL,        -- 单次活动规模，用于定阈值
  issued         BIGINT NOT NULL,
  redeemed       BIGINT NOT NULL,
  unused         BIGINT NOT NULL,
  voided         BIGINT NOT NULL,
  diff           BIGINT NOT NULL,        -- issued - (redeemed + unused + voided)
  threshold      BIGINT NOT NULL,
  alert          BOOLEAN NOT NULL DEFAULT FALSE,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (day, campaign_id)
);

CREATE INDEX idx_coupon_recon_alerts
  ON coupon_reconciliation_diffs (alert, day) WHERE alert;

-- 阈值由单次活动规模定出，写入行上，告警判定可追溯到当时的阈值：
-- threshold = max(1, ceil(scale * ratio)), ratio 默认 0.005。
-- 差异超过阈值的行由定时任务推告警；未超过的只入表不打扰。
