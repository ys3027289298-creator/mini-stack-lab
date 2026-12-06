
// 审核图一致性闸门：审核时的图必须与当前上架图的内容哈希一致。
// 一致性判断做两次——提交审核之前一次、点击通过之前再一次，两次都过才放行。
// 哈希用 SHA-256（接口只认哈希字符串，底层算法可按合规要求替换）。
import { createHash, timingSafeEqual } from 'node:crypto';

export function contentHash(input) {
  return createHash('sha256').update(input ?? '').digest('hex');
}

// 哈希相等判定走常量时间比较，避免用字符串 === 泄露前缀时序
export function hashEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

// 取舍账：双校验更准（能挡住提交后的换图），但比单校验多等一个校验往返。
// baseMs 是审核流程基础等待，perCheckMs 是单次内容哈希比对的耗时。
export function waitBudget({ baseMs = 3000, checkRounds = 2, perCheckMs = 150 } = {}) {
  const rounds = Math.max(0, Math.floor(checkRounds));
  const totalMs = baseMs + rounds * perCheckMs;
  const singleMs = baseMs + perCheckMs;
  return {
    baseMs,
    checkRounds: rounds,
    perCheckMs,
    totalMs,
    // 双校验相对单校验商家多等的时间，恰好是一次校验往返
    extraVsSingleMs: Math.max(0, totalMs - singleMs),
  };
}

export function createImageReviewGate({ now = () => Date.now(), perCheckMs = 150 } = {}) {
  const sessions = new Map();

  return {
    // 第一次校验（提交审核之前）：
    // reviewHash 是审核台即将展示的图（含缓存缩略图来源）的内容哈希，
    // currentHash 是当前上架图的实时哈希。不一致就不许进入审核队列。
    submit({ reviewId, productId, reviewHash, currentHash, at } = {}) {
      const ts = at ?? now();
      if (!reviewHash || !currentHash) {
        return { ok: false, stage: 'submit', reason: 'missing_hash', at: ts };
      }
      if (!hashEqual(reviewHash, currentHash)) {
        return {
          ok: false,
          stage: 'submit',
          reason: 'image_mismatch_at_submit',
          checks: 1,
          at: ts,
        };
      }
      const id = reviewId ?? productId;
      const rec = {
        id,
        reviewId: reviewId ?? null,
        productId: productId ?? null,
        pinnedHash: currentHash, // 提交时点钉住的受审内容身份
        status: 'pending',
        checks: [{ stage: 'submit', at: ts, pass: true, waitedMs: perCheckMs }],
        submittedAt: ts,
      };
      sessions.set(id, rec);
      return { ok: true, stage: 'submit', reviewId: id, pinnedHash: currentHash, checks: 1, waitedMs: perCheckMs };
    },

    // 第二次校验（通过之前）：重新取当前上架图哈希，与提交时钉住的哈希比对。
    // 商家在提交之后换主图，这里必然失配，阻断放行并把会话标记为 blocked。
    approve(reviewId, { currentHash, at } = {}) {
      const ts = at ?? now();
      const rec = sessions.get(reviewId);
      if (!rec) return { ok: false, reason: 'no_submission' };
      if (!currentHash) return { ok: false, stage: 'pre_approve', reason: 'missing_hash', reviewId };
      const pass = hashEqual(rec.pinnedHash, currentHash);
      rec.checks.push({ stage: 'pre_approve', at: ts, pass, waitedMs: perCheckMs });
      if (!pass) {
        rec.status = 'blocked';
        rec.blockedAt = ts;
        return {
          ok: false,
          stage: 'pre_approve',
          reason: 'image_changed_after_submit',
          pinnedHash: rec.pinnedHash,
          currentHash,
          checks: rec.checks.length,
        };
      }
      rec.status = 'approved';
      rec.approvedAt = ts;
      return {
        ok: true,
        decision: 'approved',
        reviewId,
        checks: rec.checks.length,
        waitedMs: perCheckMs * rec.checks.length,
      };
    },

    // 审核员驳回：结论留痕，驳回不需要再走放行前校验
    reject(reviewId, { reason = 'reviewer_rejected', at } = {}) {
      const rec = sessions.get(reviewId);
      if (!rec) return { ok: false, reason: 'no_submission' };
      rec.status = 'rejected';
      rec.rejectReason = reason;
      rec.rejectedAt = at ?? now();
      return { ok: true, decision: 'rejected', reviewId, reason: rec.rejectReason };
    },

    get(reviewId) {
      const rec = sessions.get(reviewId);
      return rec ? { ...rec, checks: rec.checks.map((c) => ({ ...c })) } : null;
    },
    size() {
      return sessions.size;
    },
  };
}
