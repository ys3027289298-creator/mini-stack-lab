
// 审核证据快照：审核记录不能只存「通过/驳回」，决策当时的主图内容哈希、
// 渲染树指纹、结论、审核员都要一并封存。事后追责凭快照取证；
// 快照保留期由监管要求/合规策略定出（默认按三年），到期才可清理，
// 监管调查期间加冻结标记，即使到期也不得删除。
import { createHash } from 'node:crypto';

// 常见监管口径：网络交易与审核相关记录留存不少于三年；具体以适用法规为准
export const REGULATION_RETENTION_DAYS = 3 * 365;
export const DAY_MS = 24 * 60 * 60 * 1000;

export function retentionUntil(capturedAt, retentionDays = REGULATION_RETENTION_DAYS) {
  return capturedAt + Math.max(0, retentionDays) * DAY_MS;
}

// 封存哈希覆盖全部取证字段；快照任何字段被改，校验都会失配
function sealBody(s) {
  return JSON.stringify({
    id: s.id,
    reviewId: s.reviewId,
    productId: s.productId,
    decision: s.decision,
    reviewer: s.reviewer,
    evidence: s.evidence,
    ruleVersion: s.ruleVersion,
    capturedAt: s.capturedAt,
    retentionDays: s.retentionDays,
    retentionUntil: s.retentionUntil,
  });
}

export function sealSnapshot(snap) {
  return createHash('sha256').update(sealBody(snap)).digest('hex');
}

// 取证完整性：图片审核类快照必须带当时的图哈希
export function missingEvidence(snap, required = ['imageHash']) {
  const ev = snap?.evidence ?? {};
  return required.filter((f) => ev[f] == null || ev[f] === '');
}

function clone(s) {
  return { ...s, evidence: { ...s.evidence } };
}

export function createSnapshotStore({ now = () => Date.now(), retentionDays = REGULATION_RETENTION_DAYS } = {}) {
  const snaps = new Map();
  let seq = 0;

  return {
    // 封存一条审核决策快照
    capture({
      reviewId,
      productId,
      decision,
      reviewer = null,
      imageHash = null,
      imageRef = null,
      renderFingerprint = null,
      ruleVersion = null,
      retentionDays: days,
      at,
    } = {}) {
      const capturedAt = at ?? now();
      const rd = days ?? retentionDays;
      seq += 1;
      const snap = {
        id: `snap_${seq.toString(36)}`,
        reviewId: reviewId ?? null,
        productId: productId ?? null,
        decision: decision ?? null,
        reviewer,
        evidence: { imageHash, imageRef, renderFingerprint },
        ruleVersion,
        capturedAt,
        retentionDays: rd,
        retentionUntil: retentionUntil(capturedAt, rd),
        hold: false, // 法律/监管冻结标记
        seal: null,
      };
      snap.seal = sealSnapshot(snap);
      snaps.set(snap.id, snap);
      return clone(snap);
    },

    get(id) {
      const s = snaps.get(id);
      return s ? clone(s) : null;
    },

    // 校验封存哈希，发现存储篡改
    verify(id) {
      const s = snaps.get(id);
      if (!s) return { ok: false, reason: 'missing' };
      return sealSnapshot(s) === s.seal
        ? { ok: true, id }
        : { ok: false, reason: 'tampered', id };
    },

    // 模拟底层存储被篡改（运维/追责演练用）
    tamper(id, patch) {
      const s = snaps.get(id);
      if (!s) return null;
      Object.assign(s, patch);
      return clone(s);
    },

    query({ productId, reviewId, decision, reviewer, from, to } = {}) {
      return [...snaps.values()]
        .filter((s) => (productId === undefined || s.productId === productId))
        .filter((s) => (reviewId === undefined || s.reviewId === reviewId))
        .filter((s) => (decision === undefined || s.decision === decision))
        .filter((s) => (reviewer === undefined || s.reviewer === reviewer))
        .filter((s) => (from === undefined || s.capturedAt >= from))
        .filter((s) => (to === undefined || s.capturedAt <= to))
        .sort((a, b) => a.capturedAt - b.capturedAt)
        .map(clone);
    },

    // 加/解监管冻结：冻结期间即使过保留期也不得清理
    markHold(id, held = true) {
      const s = snaps.get(id);
      if (!s) return false;
      s.hold = held;
      return true;
    },

    expired(at = now()) {
      return [...snaps.values()]
        .filter((s) => !s.hold && at > s.retentionUntil)
        .map(clone);
    },

    // 清理所有已过保留期且未冻结的快照，返回删除条数
    purgeExpired(at = now()) {
      let removed = 0;
      for (const [id, s] of snaps) {
        if (!s.hold && at > s.retentionUntil) {
          snaps.delete(id);
          removed += 1;
        }
      }
      return removed;
    },

    size() {
      return snaps.size;
    },
  };
}
