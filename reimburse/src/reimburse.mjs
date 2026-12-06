
// 报销：额度校验、票据齐全、多币种、按类别限额
//
// 年底审计整改（同一发票号在两个批次各报一次，合计一万八）后的五条规则：
// 1. 发票号是发票的唯一标识，判重落在发票号上：同一张票在系统里只能对应一条
//    仍占用发票号的报销记录（duplicate / checkInvoiceNo）。
// 2. 作废按“作废原因字段”区分类型：entry_error（填错，如金额填错）释放发票号，
//    改后可重报；其他原因（疑似恶意重复等）锁定发票号，必须人工解锁
//    （voidClaim / unlockInvoice / VOID_REASON_POLICY）。
// 3. 应用层“先查后插”在并行提交下有 TOCTOU 窗口，真正的防线是存储层唯一约束
//    （ClaimStore 的唯一索引 + UniqueConstraintViolation），服务层把约束冲突翻译成
//    duplicate_invoice；前端防重复点击只防手抖，不防并行。
// 4. 跨期票据允许在下一年报，但年度额度按发票日期还是提交时间归集，口径写在
//    版本化规则表 QUOTA_RULE_TABLE 里，不写死在代码默认值中；变更只追加新版本，
//    单据提交时快照 ruleVersion/quotaYear，历史单据不被新口径改写。
// 5. 审批人自批禁止：提交人与审批人标识相同即拦截，审批链只有他一人时也要拉
//    直属上级进来（见 approval 模块的 checkSelfApproval / ensureSuperiorApprover，
//    submitClaim 在 approval 上下文中接入该校验）。

import { checkSelfApproval } from '../../approval/src/approval.mjs';

export function validate(item, policy) {
  const errors = [];
  const limit = (policy.categoryLimit ?? {})[item.category];
  if (limit !== undefined && item.amount > limit) {
    errors.push({ field: "amount", reason: "over_category_limit", limit });
  }
  if (!item.receipt) errors.push({ field: "receipt", reason: "missing" });
  // 超过一定金额必须有发票号，没号不能报
  const needNo = policy.receiptNumberAbove ?? 200;
  if (item.amount >= needNo && !item.receiptNo) {
    errors.push({ field: "receiptNo", reason: "required_above", threshold: needNo });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(item.date ?? ""))) {
    errors.push({ field: "date", reason: "bad_format" });
  }
  return { ok: errors.length === 0, errors };
}

// 汇总：只算通过校验的项，币种不同先记账再换算
export function total(items, { rate = {} } = {}) {
  let cents = 0;
  for (const it of items) {
    const r = rate[it.currency ?? "CNY"] ?? 1;
    cents += Math.round(it.amount * 100 * r);
  }
  return { cents, amount: cents / 100 };
}

// 拆分：一张发票摊到多个项目，余数给最后一笔
export function split(amountCents, projects) {
  const n = projects.length;
  if (n === 0) return [];
  const each = Math.floor(amountCents / n);
  const out = new Array(n).fill(each);
  out[n - 1] = amountCents - each * (n - 1);
  return out;
}

/* ---------------- 发票号唯一性与作废口径 ---------------- */

// 稳定的作废原因码；中文标签只用于展示，判定一律走原因码
export const VOID_REASON = Object.freeze({
  ENTRY_ERROR: "entry_error", // 录入错误（金额/日期填错）：释放发票号，允许改后重报
  DUPLICATE_SUSPECT: "duplicate_suspect", // 疑似恶意重复：锁定，需人工解锁
  OTHER: "other", // 其他原因：锁定，需人工解锁
});

// 只有“填错”类作废自动释放发票号；未知原因从严按锁定处理
const AUTO_RELEASE_REASONS = new Set([VOID_REASON.ENTRY_ERROR]);

// 把调用方传入的中文或别名归一到稳定原因码
export function normalizeVoidReason(reason) {
  if (reason == null) return null;
  const r = String(reason).trim();
  const alias = {
    entry_error: VOID_REASON.ENTRY_ERROR,
    input_error: VOID_REASON.ENTRY_ERROR,
    amount_error: VOID_REASON.ENTRY_ERROR,
    wrong_entry: VOID_REASON.ENTRY_ERROR,
    typo: VOID_REASON.ENTRY_ERROR,
    填错: VOID_REASON.ENTRY_ERROR,
    填错重报: VOID_REASON.ENTRY_ERROR,
    录入错误: VOID_REASON.ENTRY_ERROR,
    金额填错: VOID_REASON.ENTRY_ERROR,
    金额错误: VOID_REASON.ENTRY_ERROR,
    duplicate: VOID_REASON.DUPLICATE_SUSPECT,
    duplicate_suspect: VOID_REASON.DUPLICATE_SUSPECT,
    suspected_duplicate: VOID_REASON.DUPLICATE_SUSPECT,
    重复: VOID_REASON.DUPLICATE_SUSPECT,
    疑似重复: VOID_REASON.DUPLICATE_SUSPECT,
    恶意重复: VOID_REASON.DUPLICATE_SUSPECT,
    other: VOID_REASON.OTHER,
    其他: VOID_REASON.OTHER,
  };
  if (alias[r]) return alias[r];
  return AUTO_RELEASE_REASONS.has(r) ? r : VOID_REASON.OTHER;
}

// 作废原因策略表：是否释放发票号、是否需要人工解锁
export const VOID_REASON_POLICY = Object.freeze({
  [VOID_REASON.ENTRY_ERROR]: {
    label: "填错（录入错误），发票号释放，允许修改后重新提交",
    autoRelease: true,
    requiresManualUnlock: false,
  },
  [VOID_REASON.DUPLICATE_SUSPECT]: {
    label: "疑似重复，发票号锁定，须人工解锁",
    autoRelease: false,
    requiresManualUnlock: true,
  },
  [VOID_REASON.OTHER]: {
    label: "其他原因，发票号锁定，须人工解锁",
    autoRelease: false,
    requiresManualUnlock: true,
  },
});

// 一条记录当前是否仍占用发票号（即唯一索引的占用口径）。
// 没有 status 字段的旧数据按 active 处理，保持与早期判重行为兼容。
export function isInvoiceOccupied(record) {
  if (!record || !record.receiptNo) return false;
  const status = record.status ?? "active";
  if (status === "active") return true;
  if (status !== "voided") return true; // 未知状态从严视为占用
  if (record.manuallyUnlocked === true || record.unlockedAt) return false;
  return !AUTO_RELEASE_REASONS.has(normalizeVoidReason(record.voidReason));
}

// 重复：同一张发票号且对方仍占用 → 不能再报；
// 因“填错”作废而释放的发票号不算重复，允许改后重报。
export function duplicate(items, candidate) {
  const no = candidate?.receiptNo;
  if (!no) return false;
  return (items ?? []).some((i) => i.receiptNo === no && isInvoiceOccupied(i));
}

// 带原因的判重：返回具体拦截原因，供服务端/前端区分提示
export function checkInvoiceNo(items, candidate) {
  const no = candidate?.receiptNo;
  if (!no) return { ok: true };
  const hit = (items ?? []).find((i) => i.receiptNo === no);
  if (!hit) return { ok: true };
  if (!isInvoiceOccupied(hit)) {
    return { ok: true, released: true, voidReason: hit.voidReason ?? null };
  }
  if ((hit.status ?? "active") === "voided") {
    return {
      ok: false,
      reason: "invoice_locked_pending_unlock",
      existingId: hit.id ?? null,
      voidReason: hit.voidReason ?? null,
    };
  }
  return { ok: false, reason: "duplicate_invoice", existingId: hit.id ?? null };
}

// 作废一条报销记录：由原因决定发票号是释放还是锁定待解锁
export function voidClaim(record, input = {}) {
  if (!record) return { ok: false, reason: "record_not_found" };
  if ((record.status ?? "active") === "voided") {
    return { ok: false, reason: "already_voided", record };
  }
  const reason = normalizeVoidReason(input.reason ?? record.voidReason);
  if (!reason) return { ok: false, reason: "void_reason_required" };
  const policy = VOID_REASON_POLICY[reason];
  const at = input.at ?? new Date().toISOString();
  const voided = {
    ...record,
    status: "voided",
    voidReason: reason,
    voidReasonLabel: policy.label,
    voidedBy: input.by ?? "unknown",
    voidedAt: at,
    invoiceNoReleased: policy.autoRelease,
    manuallyUnlocked: false,
  };
  return {
    ok: true,
    record: voided,
    released: policy.autoRelease,
    requiresManualUnlock: policy.requiresManualUnlock,
  };
}

// 事后核对（年底审计/月末对账）：在一批存量单据里按发票号分组，
// 找出仍有两条及以上“占用中”记录的发票。这是发现存量重复的侦探控制；
// 实时拦截靠 submitClaim + ClaimStore 唯一约束，不必等到月末人工核对。
export function findDuplicateInvoiceGroups(records) {
  const groups = new Map();
  for (const r of records ?? []) {
    if (!r?.receiptNo) continue;
    if (!groups.has(r.receiptNo)) groups.set(r.receiptNo, []);
    groups.get(r.receiptNo).push(r);
  }
  const out = [];
  for (const [receiptNo, rs] of groups) {
    const occupying = rs.filter(isInvoiceOccupied);
    if (occupying.length > 1) {
      out.push({
        receiptNo,
        count: occupying.length,
        recordIds: occupying.map((r) => r.id ?? null),
        records: occupying,
      });
    }
  }
  return out;
}

// 人工解锁：对锁定的发票号放行，解锁动作留审计字段
export function unlockInvoice(record, input = {}) {
  if (!record || !record.receiptNo) return { ok: false, reason: "record_not_found" };
  if ((record.status ?? "active") !== "voided") {
    return { ok: false, reason: "not_voided" };
  }
  if (record.manuallyUnlocked === true || record.unlockedAt) {
    return { ok: false, reason: "already_unlocked", record };
  }
  const at = input.at ?? new Date().toISOString();
  const unlocked = {
    ...record,
    manuallyUnlocked: true,
    unlockedAt: at,
    unlockedBy: input.by ?? "unknown",
    unlockReason: input.reason ?? "manual_review_passed",
  };
  return { ok: true, record: unlocked, released: true };
}

/* ---------------- 存储层唯一约束（并行兜底） ---------------- */

// 对应数据库唯一约束冲突（如 ER_DUP_ENTRY / SQLITE_CONSTRAINT_UNIQUE）
export class UniqueConstraintViolation extends Error {
  constructor({ field = "receiptNo", receiptNo = null, existingId = null } = {}) {
    super(`unique constraint violation on ${field}${receiptNo ? ` (${receiptNo})` : ""}`);
    this.name = "UniqueConstraintViolation";
    this.code = "UNIQUE_CONSTRAINT_VIOLATION";
    this.constraint = `uq_claim_${field}_occupancy`;
    this.field = field;
    this.receiptNo = receiptNo;
    this.existingId = existingId;
  }
}

// 唯一索引键：只有仍占用发票号的记录进索引（等价于带 WHERE 条件的部分唯一索引）
export function occupancyKey(record) {
  return isInvoiceOccupied(record) && record.receiptNo ? `receiptNo:${record.receiptNo}` : null;
}

// 内存版“报销表 + 发票号唯一索引”。insert 的索引检查与写入在同一同步临界区完成，
// 等价于数据库唯一约束的原子性：并发的两个事务即使都先查到“不存在”，
// 落库时也只有一条能进索引，另一条收到 UniqueConstraintViolation。
export class ClaimStore {
  constructor() {
    this.rows = [];
    this._index = new Map(); // occupancyKey -> row id
    this._seq = 0;
  }

  insert(record) {
    const { id: givenId, ...rest } = record ?? {};
    const row = { ...rest, id: givenId ?? `claim_${++this._seq}` };
    const key = occupancyKey(row);
    if (key) {
      const existingId = this._index.get(key);
      if (existingId != null) {
        throw new UniqueConstraintViolation({
          field: "receiptNo",
          receiptNo: row.receiptNo,
          existingId,
        });
      }
      this._index.set(key, row.id);
    }
    this.rows.push(row);
    return row;
  }

  get(id) {
    return this.rows.find((r) => r.id === id) ?? null;
  }

  findByReceiptNo(receiptNo) {
    return this.rows.find((r) => r.receiptNo === receiptNo) ?? null;
  }

  // 应用层查重用：只返回仍占用发票号的记录
  findOccupant(receiptNo) {
    const row = this.findByReceiptNo(receiptNo);
    return row && isInvoiceOccupied(row) ? row : null;
  }

  // 作废并同步唯一索引（占用口径会随作废原因变化）
  void(id, reason, meta = {}) {
    const row = this.get(id);
    if (!row) return { ok: false, reason: "record_not_found" };
    const beforeKey = occupancyKey(row);
    const result = voidClaim(row, { reason, ...meta });
    if (!result.ok) return result;
    Object.assign(row, result.record);
    const afterKey = occupancyKey(row);
    if (beforeKey && this._index.get(beforeKey) === row.id) this._index.delete(beforeKey);
    if (afterKey) {
      const owner = this._index.get(afterKey);
      if (owner != null && owner !== row.id) {
        throw new UniqueConstraintViolation({ receiptNo: row.receiptNo, existingId: owner });
      }
      this._index.set(afterKey, row.id);
    }
    return {
      ok: true,
      record: row,
      released: result.released,
      requiresManualUnlock: result.requiresManualUnlock,
    };
  }

  // 人工解锁并同步唯一索引
  unlock(id, meta = {}) {
    const row = this.get(id);
    if (!row) return { ok: false, reason: "record_not_found" };
    const beforeKey = occupancyKey(row);
    const result = unlockInvoice(row, meta);
    if (!result.ok) return result;
    Object.assign(row, result.record);
    const afterKey = occupancyKey(row);
    if (beforeKey && this._index.get(beforeKey) === row.id) this._index.delete(beforeKey);
    if (afterKey) this._index.set(afterKey, row.id);
    return { ok: true, record: row, released: true };
  }

  // 审计/测试用：当前唯一索引内容
  indexEntries() {
    return [...this._index.entries()];
  }
}

/* ---------------- 跨期额度口径：版本化规则表 ---------------- */

export const QUOTA_BASIS = Object.freeze({
  INVOICE_DATE: "invoiceDate", // 按发票日期所在年度算额度（财务口径）
  SUBMIT_DATE: "submitDate", // 按提交时间所在年度算额度（旧口径）
});

// 额度口径规则表：口径是表里的数据，不是代码里的默认值。
// 每个版本不可变；口径变更 = 追加新版本并指定生效时间，历史版本保留可追溯。
export const DEFAULT_QUOTA_RULE_TABLE = Object.freeze([
  {
    version: "quota-basis-v1",
    basis: QUOTA_BASIS.SUBMIT_DATE,
    effectiveFrom: "2000-01-01",
    changedAt: "2000-01-01",
    changedBy: "system",
    note: "旧口径：年度额度按提交时间所在年度归集",
  },
  {
    version: "quota-basis-v2",
    basis: QUOTA_BASIS.INVOICE_DATE,
    effectiveFrom: "2026-01-01",
    changedAt: "2025-12-20",
    changedBy: "finance",
    note: "财务要求：跨期发票的年度额度按发票日期所在年度归集",
  },
]);

// 取某时刻生效的规则版本（effectiveFrom <= at 的最新一条）
export function resolveRuleAt(table, at) {
  const t = Date.parse(String(at ?? new Date().toISOString()));
  if (Number.isNaN(t)) return null;
  const active = (table ?? DEFAULT_QUOTA_RULE_TABLE)
    .filter((r) => Date.parse(String(r.effectiveFrom)) <= t)
    .sort((a, b) => Date.parse(String(a.effectiveFrom)) - Date.parse(String(b.effectiveFrom)));
  return active[active.length - 1] ?? null;
}

function yearOfDate(value) {
  if (value == null) return null;
  const m = String(value).match(/(\d{4})/);
  return m ? Number(m[1]) : null;
}

// 按规则口径取额度归属年度
export function quotaYearOf(claim, rule) {
  if (!rule) return null;
  const raw =
    rule.basis === QUOTA_BASIS.SUBMIT_DATE
      ? claim.submittedAt ?? claim.date
      : claim.invoiceDate ?? claim.date ?? claim.submittedAt;
  return yearOfDate(raw);
}

// 单据提交时盖在单据上的口径快照：年度 + 口径 + 规则版本
export function quotaAllocation(claim, rule) {
  return {
    quotaYear: quotaYearOf(claim, rule),
    quotaBasis: rule?.basis ?? null,
    ruleVersion: rule?.version ?? null,
  };
}

// 规则表变更：追加新版本，旧版本原样保留（可追溯）；版本号重复直接报错
export function appendRuleVersion(table, entry = {}, meta = {}) {
  const next = [...(table ?? DEFAULT_QUOTA_RULE_TABLE)];
  const version = entry.version ?? `quota-basis-v${next.length + 1}`;
  if (next.some((r) => r.version === version)) {
    throw new Error(`rule version already exists: ${version}`);
  }
  next.push({
    version,
    basis: entry.basis ?? QUOTA_BASIS.INVOICE_DATE,
    effectiveFrom: entry.effectiveFrom ?? meta.at ?? new Date().toISOString(),
    changedAt: meta.at ?? new Date().toISOString(),
    changedBy: meta.by ?? "unknown",
    note: entry.note ?? meta.note ?? "",
  });
  return next;
}

// 口径审计：用当前规则重算每张单据“本应”的额度年，与提交时快照对照。
// 纯函数，只报告差异，绝不改写历史单据。
export function auditQuotaBasis(records, table, { at } = {}) {
  const current = resolveRuleAt(table, at ?? new Date().toISOString());
  return (records ?? []).map((r) => {
    const recomputedYear = current ? quotaYearOf(r, current) : null;
    return {
      id: r.id ?? null,
      recordedYear: r.quotaYear ?? null,
      recordedRuleVersion: r.ruleVersion ?? null,
      currentRuleVersion: current?.version ?? null,
      currentBasis: current?.basis ?? null,
      recomputedYear,
      changed: r.quotaYear != null && recomputedYear != null && r.quotaYear !== recomputedYear,
    };
  });
}

// 年度额度台账：按单据快照的 quotaYear 归集金额（分）。
// 已作废单据默认不占额度（填错作废后重报的新单才占），需要审计全量时传 includeVoided。
export function yearQuotaUsage(records, { includeVoided = false } = {}) {
  const m = new Map();
  for (const r of records ?? []) {
    if (r.quotaYear == null) continue;
    if (!includeVoided && (r.status ?? "active") === "voided") continue;
    const cents = Math.round((r.amount ?? 0) * 100);
    m.set(r.quotaYear, (m.get(r.quotaYear) ?? 0) + cents);
  }
  return [...m.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([year, cents]) => ({ year, cents, amount: cents / 100 }));
}

// 年度额度校验：budgetByYear 形如 { 2025: 1500000, 2026: 2000000 }（单位：分）
export function checkYearQuota(budgetByYear, records) {
  const usage = new Map(yearQuotaUsage(records).map((u) => [u.year, u.cents]));
  const years = new Set([...Object.keys(budgetByYear ?? {}).map(Number), ...usage.keys()]);
  return [...years]
    .sort((a, b) => a - b)
    .map((year) => {
      const budgetCents = budgetByYear?.[year] ?? 0;
      const usedCents = usage.get(year) ?? 0;
      const leftCents = budgetCents - usedCents;
      return {
        year,
        budgetCents,
        usedCents,
        leftCents,
        ok: usedCents <= budgetCents,
        reason: usedCents > budgetCents ? "over_year_quota" : null,
      };
    });
}

/* ---------------- 提交编排：校验 + 自批拦截 + 口径快照 + 唯一约束落库 ---------------- */

// 服务端提交流程。同步返回统一结果；并发安全由 ClaimStore 的唯一约束保证。
// ctx: { now, ruleTable, submitterId, approverId }
export function submitClaim(store, input, policy = {}, ctx = {}) {
  const claim = { ...input };

  // 1. 既有单据校验：金额、日期、类别、大额发票号
  const v = validate(claim, policy);
  if (!v.ok) return { ok: false, stage: "validate", errors: v.errors };

  // 2. 自批禁止：提交人与审批人标识相同直接拦截
  const submitterId = ctx.submitterId ?? claim.submitterId;
  const approverId = ctx.approverId ?? claim.approverId;
  if (submitterId != null && approverId != null) {
    const self = checkSelfApproval({ submitterId, approverId });
    if (!self.ok) return { ok: false, stage: "approval", reason: self.reason };
  }

  // 3. 额度口径：从规则表取提交时刻生效版本，把归属年度/版本快照盖在单据上
  const at = ctx.now ?? claim.submittedAt ?? new Date().toISOString();
  const table = ctx.ruleTable ?? DEFAULT_QUOTA_RULE_TABLE;
  const rule = resolveRuleAt(table, at);
  const allocation = quotaAllocation(claim, rule);

  const record = {
    ...claim,
    status: claim.status ?? "active",
    submittedAt: claim.submittedAt ?? at,
    ...allocation,
  };

  // 4. 应用层判重：给出友好错误；这一步在并发下可能双双落空，不是最终防线
  if (record.receiptNo) {
    const occupant = store.findOccupant(record.receiptNo);
    if (occupant) {
      return {
        ok: false,
        stage: "duplicate",
        reason: occupant.status === "voided"
          ? "invoice_locked_pending_unlock"
          : "duplicate_invoice",
        existingId: occupant.id,
      };
    }
  }

  // 5. 落库：唯一约束兜底并行重复，冲突翻译成业务错误
  try {
    const row = store.insert(record);
    return { ok: true, record: row };
  } catch (e) {
    if (e instanceof UniqueConstraintViolation) {
      return {
        ok: false,
        stage: "constraint",
        reason: "duplicate_invoice",
        constraint: e.constraint,
        existingId: e.existingId,
      };
    }
    throw e;
  }
}
