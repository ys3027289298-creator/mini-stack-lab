
// 优惠券：适用判定、叠加与互斥、合并后统一取小、发券幂等/预算、发放对账
//
// 八千张券、二十四万面额的超发复盘（追回十九万，剩余五万已被用掉）后固化的规则：
// 1. 减免在合并之后统一取小一次：各券面额先相加，再和订单金额取小。
//    取小若发生在合并之前，合并后的面额不再受订单金额约束，会多减
//    “合并后未封顶的面额 - 订单金额”，事故单均多减 30 元。
// 2. 互斥不能只看类别：不同类别的券共享同一活动编号 campaignId 时同样互斥，
//    按 campaignId 分组即可发现漏校验的组合（见 campaignConflicts）。
// 3. 发券幂等键 = 用户 + 活动；先查后写在并发（两台设备）下必超发，
//    同一键只能成功一次（ClaimStore 的唯一约束）。
// 4. 预算先扣后发：扣不到额度就不发券；扣减与发券在同一事务里。
//    “发券成功但预算没扣”的日志形态是只有 issue 没有 budget_deduct（见 budgetLeaks）。
// 5. 对账等式：发放 = 核销 + 未用 + 作废；定时任务每天跑，写差异表，
//    差异超过阈值告警，阈值按单次活动的规模定出。
const round2 = (n) => Math.round(n * 100) / 100;

// 两张券是否互斥：活动编号优先，其次类别/互斥组。
// 事故里漏掉的就是第一层：不同类别但同 campaignId。
export function conflictReason(a, b) {
  if (a?.campaignId != null && b?.campaignId != null && a.campaignId === b.campaignId) return 'same_campaign';
  if (a?.group != null && b?.group != null && a.group === b.group) return 'same_group';
  if (a?.category != null && b?.category != null && a.category === b.category) return 'same_category';
  return null;
}

// 一组券里只要有一对互斥就不能整体使用
export function hasConflict(coupons) {
  for (let i = 0; i < coupons.length; i++) {
    for (let j = i + 1; j < coupons.length; j++) {
      if (conflictReason(coupons[i], coupons[j])) return true;
    }
  }
  return false;
}

// 适用判定：门槛看订单金额，互斥看类别与活动编号，叠加看 stackable
export function applicable(coupon, order) {
  if (coupon.expiredAt && order.now >= coupon.expiredAt) return { ok: false, reason: 'expired' };
  if (coupon.minAmount !== undefined && order.amount < coupon.minAmount) return { ok: false, reason: 'below_min' };
  if (coupon.scope && !coupon.scope.includes(order.scope)) return { ok: false, reason: 'scope' };
  if (coupon.stackable === false && (order.applied ?? []).length > 0) return { ok: false, reason: 'no_stack' };
  // 提交时只校验了同类券；同活动编号、跨类别的券要在这里补上
  if (coupon.campaignId != null && (order.appliedCampaigns ?? []).includes(coupon.campaignId)) {
    return { ok: false, reason: 'same_campaign' };
  }
  for (const a of order.applied ?? []) {
    if (typeof a !== 'object' || a === null) continue;
    const why = conflictReason(coupon, a);
    if (why) return { ok: false, reason: why };
  }
  return { ok: true };
}

// 单张券的减免：满减按固定额、折扣按比例，封顶不能超过面额
export function discount(coupon, amount) {
  if (coupon.type === 'reduce') return Math.min(amount, coupon.value);
  if (coupon.type === 'percent') {
    // 按分取整：100*(1-0.8) 在浮点里是 19.999999999999996
    const d = Math.round(amount * (1 - coupon.value) * 100) / 100;
    return Math.min(d, coupon.maxOff ?? d);
  }
  return 0;
}

// 一组券合并之后的减免：先把各券面额相加，最后只和订单金额取小一次。
// 这个函数是“取小位置”的唯一出口，调用方不要把取小放到合并之前。
export function totalDiscount(coupons, amount) {
  const face = coupons.reduce((a, c) => a + discount(c, amount), 0);
  return Math.min(amount, round2(face));
}

// 复盘口径：取小放在合并之前时的多减量（合并后未封顶的面额 - 订单金额）。
// 用于扫历史单，事故单平均 30 元。
export function overDeduct(coupons, amount) {
  const face = coupons.reduce((a, c) => a + discount(c, amount), 0);
  return Math.max(0, round2(face - amount));
}

// 最优组合：枚举能叠加的组合取最大优惠；互斥（活动编号/组别/类别）的不能同时用
export function best(coupons, order, { maxDepth = 6 } = {}) {
  const usable = coupons.filter((c) => applicable(c, order).ok);
  let bestOff = 0, bestSet = [];
  const n = Math.min(usable.length, maxDepth);
  for (let mask = 0; mask < (1 << n); mask++) {
    const picked = [];
    for (let i = 0; i < n; i++) if (mask & (1 << i)) picked.push(usable[i]);
    if (hasConflict(picked)) continue;
    // 任一张不允许叠加就不能组合，只能单用
    if (picked.length > 1 && picked.some((p) => p.stackable === false)) continue;
    // 合并完成后再统一取小，绝不逐张取小后相加
    const off = totalDiscount(picked, order.amount);
    if (off > bestOff) { bestOff = off; bestSet = picked.map((p) => p.id); }
  }
  return { off: bestOff, ids: bestSet, payable: round2(order.amount - bestOff) };
}

// 分摊：多张券一起用时，退某一项商品要按比例退券额
export function allocate(off, items) {
  const total = items.reduce((a, x) => a + x.amount, 0);
  if (total <= 0) return items.map((x) => ({ ...x, share: 0 }));
  return items.map((x) => ({ ...x, share: Math.round((x.amount / total) * off * 100) / 100 }));
}

// 按活动编号分组，找出“不同类别却共享同一活动”的券。
// 审计时跑这一遍就能看到提交校验漏掉的那些组合。
export function campaignConflicts(coupons) {
  const byCampaign = new Map();
  for (const c of coupons) {
    if (c.campaignId == null) continue;
    const group = byCampaign.get(c.campaignId) ?? [];
    group.push(c);
    byCampaign.set(c.campaignId, group);
  }
  const out = [];
  for (const [campaignId, group] of byCampaign) {
    const categories = [...new Set(group.map((c) => c.category ?? 'unknown'))];
    if (categories.length > 1) {
      out.push({ campaignId, ids: group.map((c) => c.id), categories, count: group.length });
    }
  }
  return out;
}

/* ---------------- 发券：幂等键与预算顺序 ---------------- */

export const CLAIM = Object.freeze({
  ISSUED: 'issued', // 已发放、未使用
  REDEEMED: 'redeemed', // 已核销
  VOIDED: 'voided', // 已作废
});

// 幂等键由用户 + 活动组成：同一用户在同一活动里只能成功领一次
export function idempotencyKey(userId, campaignId) {
  if (userId == null || campaignId == null) return null;
  return `${userId}:${campaignId}`;
}

// 存储层唯一约束冲突；应用层“先查后写”的并发窗口由它兜底
export class UniqueConstraintViolation extends Error {
  constructor(key) {
    super(`duplicate claim key: ${key}`);
    this.name = 'UniqueConstraintViolation';
    this.code = 'UNIQUE_CONSTRAINT_VIOLATION';
    this.key = key;
  }
}

// 内存版发券表：idempotencyKey 唯一索引 + 活动预算。
// 发券顺序固定为「扣预算 -> 发券」；扣不到额度直接拒绝，宁可少发不能超发。
export class ClaimStore {
  #claims = new Map();
  #budgets = new Map();
  #log = [];
  #now;

  constructor({ campaigns = [], now = () => Date.now() } = {}) {
    this.#now = now;
    for (const c of campaigns) {
      this.#budgets.set(c.campaignId ?? c.id, {
        limit: c.budget ?? c.budgetTotal ?? Infinity,
        used: c.used ?? 0,
        scale: c.scale ?? 0,
      });
    }
  }

  get size() { return this.#claims.size; }

  budgetOf(campaignId) {
    const b = this.#budgets.get(campaignId);
    return b ? { ...b, left: b.limit - b.used } : null;
  }

  log() { return [...this.#log]; }

  // 低层写入：唯一键已存在就抛，模拟数据库唯一索引
  insert(record) {
    const key = record.idempotencyKey ?? idempotencyKey(record.userId, record.campaignId);
    if (key == null) throw new UniqueConstraintViolation('<missing>');
    if (this.#claims.has(key)) throw new UniqueConstraintViolation(key);
    const saved = {
      ...record,
      id: record.id ?? this.#claims.size + 1,
      idempotencyKey: key,
      status: CLAIM.ISSUED,
      claimedAt: record.claimedAt ?? this.#now(),
    };
    this.#claims.set(key, saved);
    return { ...saved };
  }

  // 领券：幂等键命中直接重放；未命中先扣预算，再发券。
  claim(input) {
    const key = idempotencyKey(input.userId, input.campaignId);
    if (key == null) return { ok: false, reason: 'missing_identity' };
    const existing = this.#claims.get(key);
    if (existing) return { ok: true, replay: true, reason: 'already_claimed', coupon: { ...existing } };

    const value = input.value ?? input.faceValue ?? 0;
    const budget = this.#budgets.get(input.campaignId);
    if (budget) {
      const left = budget.limit - budget.used;
      if (value > left) {
        this.#log.push({ type: 'budget_reject', key, campaignId: input.campaignId, value, left });
        return { ok: false, reason: 'budget_exhausted', left, need: value };
      }
      // 先扣预算；后面发券失败（含并发唯一冲突）再把额度还回去
      budget.used += value;
      this.#log.push({ type: 'budget_deduct', key, campaignId: input.campaignId, value, used: budget.used });
    }

    try {
      const coupon = this.insert({ ...input, idempotencyKey: key });
      this.#log.push({ type: 'issue', key, campaignId: input.campaignId, value });
      return { ok: true, replay: false, coupon };
    } catch (err) {
      if (err instanceof UniqueConstraintViolation) {
        if (budget) budget.used -= value;
        this.#log.push({ type: 'budget_refund', key, value });
        return { ok: true, replay: true, reason: 'already_claimed', coupon: this.#claims.get(key) };
      }
      throw err;
    }
  }

  redeem(userId, campaignId) {
    const key = idempotencyKey(userId, campaignId);
    const c = this.#claims.get(key);
    if (!c) return { ok: false, reason: 'not_found' };
    if (c.status === CLAIM.REDEEMED) return { ok: true, replay: true, coupon: { ...c } };
    if (c.status !== CLAIM.ISSUED) return { ok: false, reason: 'not_redeemable', status: c.status };
    c.status = CLAIM.REDEEMED;
    c.redeemedAt = this.#now();
    this.#log.push({ type: 'redeem', key });
    return { ok: true, coupon: { ...c } };
  }

  voidCoupon(userId, campaignId, reason) {
    const key = idempotencyKey(userId, campaignId);
    const c = this.#claims.get(key);
    if (!c) return { ok: false, reason: 'not_found' };
    if (c.status === CLAIM.VOIDED) return { ok: true, replay: true, coupon: { ...c } };
    if (c.status !== CLAIM.ISSUED) return { ok: false, reason: 'not_voidable', status: c.status };
    c.status = CLAIM.VOIDED;
    c.voidedAt = this.#now();
    c.voidReason = reason ?? 'other';
    this.#log.push({ type: 'void', key, reason: c.voidReason });
    return { ok: true, coupon: { ...c } };
  }

  // 对账台账：未用数是发放里既没核销也没作废的部分
  summary(campaignId) {
    const records = [...this.#claims.values()].filter((c) => campaignId == null || c.campaignId === campaignId);
    const issued = records.length;
    const redeemed = records.filter((c) => c.status === CLAIM.REDEEMED).length;
    const voided = records.filter((c) => c.status === CLAIM.VOIDED).length;
    return { issued, redeemed, unused: issued - redeemed - voided, voided };
  }
}

// 日志审计：有发券事件、却找不到同键的预算扣减，就是“发券成功但预算没扣”
export function budgetLeaks(events) {
  const deducted = new Set(events.filter((e) => e.type === 'budget_deduct').map((e) => e.key));
  return events.filter((e) => e.type === 'issue' && !deducted.has(e.key));
}

/* ---------------- 发放对账：等式、阈值、每日差异表 ---------------- */

// 对账等式：发放 = 核销 + 未用 + 作废；差就是缺口
export function reconcile(counts) {
  const issued = counts.issued ?? 0;
  const redeemed = counts.redeemed ?? 0;
  const unused = counts.unused ?? 0;
  const voided = counts.voided ?? 0;
  const accounted = redeemed + unused + voided;
  const diff = issued - accounted;
  return { ok: diff === 0, issued, redeemed, unused, voided, accounted, diff };
}

// 告警阈值由单次活动的规模定出；小活动至少留 1 张的容差
export function thresholdFor(scale, { ratio = 0.005, min = 1 } = {}) {
  return Math.max(min, Math.ceil((scale ?? 0) * ratio));
}

// 差异表：定时任务每天写一张
export function createDiffTable() {
  const rows = [];
  return {
    write(fresh) { rows.push(...fresh); return rows.length; },
    all() { return [...rows]; },
    alerts() { return rows.filter((r) => r.alert); },
  };
}

// 每日对账：每个活动算一遍等式，写差异行，超过阈值告警
// campaigns: [{ campaignId, scale, issued, redeemed, unused, voided }]
export function dailyReconcile(campaigns, { day = null, ratio = 0.005, min = 1, write } = {}) {
  const rows = campaigns.map((c) => {
    const counts = reconcile(c);
    const scale = c.scale ?? counts.issued;
    const threshold = thresholdFor(scale, { ratio, min });
    return {
      campaignId: c.campaignId ?? c.id,
      day,
      ...counts,
      threshold,
      alert: Math.abs(counts.diff) > threshold,
    };
  });
  const alerts = rows.filter((r) => r.alert);
  let wrote = 0;
  if (typeof write === 'function') {
    write(rows);
    wrote = rows.length;
  } else if (write && typeof write.write === 'function') {
    wrote = write.write(rows);
  }
  return { rows, alerts, wrote };
}
