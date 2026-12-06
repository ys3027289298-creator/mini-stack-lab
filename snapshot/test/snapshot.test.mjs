
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  REGULATION_RETENTION_DAYS, DAY_MS, retentionUntil, sealSnapshot,
  missingEvidence, createSnapshotStore,
} from '../src/snapshot.mjs';

const T0 = 1_700_000_000_000;
const HASH_A = 'sha256-of-reviewed-image-A';
const FP = 'render-tree-fingerprint';

function storeAt(t = T0) {
  return createSnapshotStore({ now: () => t });
}

test('默认保留期按监管口径为三年', () => {
  assert.equal(REGULATION_RETENTION_DAYS, 1095);
  assert.equal(retentionUntil(T0), T0 + 1095 * DAY_MS);
  assert.equal(retentionUntil(T0, 30), T0 + 30 * DAY_MS);
});

test('快照保存决策当时的图哈希、渲染指纹、结论与审核员（不再只有通过与否）', () => {
  const store = storeAt();
  const snap = store.capture({
    reviewId: 'r-1', productId: 'p-1', decision: 'approved', reviewer: 'alice',
    imageHash: HASH_A, imageRef: 'oss://bucket/thumb/p-1.jpg', renderFingerprint: FP,
    ruleVersion: 'rules-v6', at: T0,
  });
  assert.ok(snap.id.startsWith('snap_'));
  assert.equal(snap.capturedAt, T0);
  assert.equal(snap.retentionUntil, T0 + 1095 * DAY_MS);
  assert.equal(snap.decision, 'approved');
  assert.equal(snap.reviewer, 'alice');
  assert.equal(snap.evidence.imageHash, HASH_A);
  assert.equal(snap.evidence.imageRef, 'oss://bucket/thumb/p-1.jpg');
  assert.equal(snap.evidence.renderFingerprint, FP);
  assert.equal(snap.ruleVersion, 'rules-v6');
  assert.equal(snap.hold, false);
  assert.match(snap.seal, /^[0-9a-f]{64}$/);
});

test('快照封存哈希可校验，未被篡改', () => {
  const store = storeAt();
  const snap = store.capture({ reviewId: 'r-1', productId: 'p-1', decision: 'approved', imageHash: HASH_A });
  assert.deepEqual(store.verify(snap.id), { ok: true, id: snap.id });
  assert.equal(sealSnapshot(snap) === snap.seal, true);
});

test('篡改决策或图哈希后校验失配', () => {
  const store = storeAt();
  const snap = store.capture({ reviewId: 'r-1', productId: 'p-1', decision: 'approved', imageHash: HASH_A });
  store.tamper(snap.id, { decision: 'rejected' });
  assert.equal(store.verify(snap.id).reason, 'tampered');

  const store2 = storeAt();
  const snap2 = store2.capture({ reviewId: 'r-2', productId: 'p-2', decision: 'approved', imageHash: HASH_A });
  const got = store2.get(snap2.id);
  got.evidence.imageHash = 'forged-hash'; // 改返回副本不影响库内
  assert.equal(store2.verify(snap2.id).ok, true);
  store2.tamper(snap2.id, { evidence: { imageHash: 'forged-hash', imageRef: null, renderFingerprint: null } });
  assert.equal(store2.verify(snap2.id).reason, 'tampered');
});

test('不存在的快照查询与校验返回 missing', () => {
  const store = storeAt();
  assert.equal(store.get('nope'), null);
  assert.equal(store.verify('nope').reason, 'missing');
});

test('取证完整性：缺图哈希的快照被标出', () => {
  const complete = { evidence: { imageHash: HASH_A } };
  const incomplete = { evidence: { imageHash: null } };
  assert.deepEqual(missingEvidence(complete), []);
  assert.deepEqual(missingEvidence(incomplete), ['imageHash']);
  assert.deepEqual(missingEvidence({}), ['imageHash']);
});

test('保留期边界：恰好到期不可清，超过才可清', () => {
  const store = storeAt(T0);
  const snap = store.capture({ reviewId: 'r-1', productId: 'p-1', decision: 'approved', imageHash: HASH_A, at: T0 });
  // 恰好 retentionUntil：不算过期（at > retentionUntil 才过期）
  assert.equal(store.expired(T0 + 1095 * DAY_MS).length, 0);
  assert.equal(store.purgeExpired(T0 + 1095 * DAY_MS), 0);
  assert.equal(store.size(), 1);
  // 过 1 毫秒：过期并可清理
  const expired = store.expired(T0 + 1095 * DAY_MS + 1);
  assert.equal(expired.length, 1);
  assert.equal(expired[0].id, snap.id);
  assert.equal(store.purgeExpired(T0 + 1095 * DAY_MS + 1), 1);
  assert.equal(store.size(), 0);
});

test('未到期快照不会被清理', () => {
  const store = storeAt(T0);
  store.capture({ reviewId: 'r-1', productId: 'p-1', decision: 'approved', imageHash: HASH_A });
  assert.equal(store.purgeExpired(T0 + 365 * DAY_MS), 0);
  assert.equal(store.size(), 1);
});

test('监管冻结：到期且加 hold 的快照不得清理，解冻后可清', () => {
  const store = storeAt(T0);
  const snap = store.capture({ reviewId: 'r-1', productId: 'p-1', decision: 'approved', imageHash: HASH_A });
  const farFuture = T0 + 1095 * DAY_MS + 10 * DAY_MS;
  assert.equal(store.markHold(snap.id, true), true);
  assert.equal(store.expired(farFuture).length, 0);
  assert.equal(store.purgeExpired(farFuture), 0);
  assert.equal(store.size(), 1);
  assert.equal(store.markHold(snap.id, false), true);
  assert.equal(store.purgeExpired(farFuture), 1);
  assert.equal(store.size(), 0);
  assert.equal(store.markHold('ghost', true), false);
});

test('单条快照可按监管要求配置更短保留期', () => {
  const store = storeAt(T0);
  const snap = store.capture({ reviewId: 'r-temp', productId: 'p-t', decision: 'approved', imageHash: HASH_A, retentionDays: 30, at: T0 });
  assert.equal(snap.retentionUntil, T0 + 30 * DAY_MS);
  assert.equal(store.purgeExpired(T0 + 31 * DAY_MS), 1);
});

test('query 支持按商品/审核单/结论/审核员/时间范围检索取证', () => {
  const store = storeAt(T0);
  store.capture({ reviewId: 'r1', productId: 'p1', decision: 'approved', reviewer: 'alice', imageHash: HASH_A, at: T0 });
  store.capture({ reviewId: 'r2', productId: 'p1', decision: 'rejected', reviewer: 'bob', imageHash: HASH_A, at: T0 + DAY_MS });
  store.capture({ reviewId: 'r3', productId: 'p2', decision: 'approved', reviewer: 'alice', imageHash: HASH_A, at: T0 + 2 * DAY_MS });

  assert.equal(store.query({ productId: 'p1' }).length, 2);
  assert.equal(store.query({ reviewId: 'r2' })[0].decision, 'rejected');
  assert.equal(store.query({ decision: 'approved' }).length, 2);
  assert.equal(store.query({ reviewer: 'alice' }).length, 2);
  const ranged = store.query({ from: T0 + DAY_MS, to: T0 + DAY_MS });
  assert.equal(ranged.length, 1);
  assert.equal(ranged[0].reviewId, 'r2');
  // 结果按时间升序
  assert.deepEqual(store.query({}).map((s) => s.reviewId), ['r1', 'r2', 'r3']);
});

test('get 返回副本，外部修改不污染库内封存记录', () => {
  const store = storeAt();
  const snap = store.capture({ reviewId: 'r1', productId: 'p1', decision: 'approved', imageHash: HASH_A });
  const got = store.get(snap.id);
  got.decision = 'hacked';
  got.evidence.imageHash = 'x';
  assert.equal(store.get(snap.id).decision, 'approved');
  assert.equal(store.verify(snap.id).ok, true);
});

test('事故闭环：被拦截的换图审核也留存当时钉住的哈希作为追责证据', () => {
  const store = storeAt(T0);
  // 双校验闸门阻断后，仍为该审核单留快照：记录提交时钉住的合规图 A 与阻断结论
  const snap = store.capture({
    reviewId: 'r-incident', productId: 'p-incident', decision: 'blocked_image_changed',
    reviewer: 'system-gate', imageHash: HASH_A, renderFingerprint: FP, at: T0 + 3600_000,
  });
  const found = store.query({ productId: 'p-incident' })[0];
  assert.equal(found.id, snap.id);
  assert.equal(found.evidence.imageHash, HASH_A);
  assert.equal(store.verify(snap.id).ok, true);
});
