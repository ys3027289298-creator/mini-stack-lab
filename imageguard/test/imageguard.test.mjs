
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createImageReviewGate, contentHash, hashEqual, waitBudget } from '../src/imageguard.mjs';
import { createThumbCache, thumbKey } from '../../thumbcache/src/thumbcache.mjs';

const A = 'compliant-main-image-bytes';
const B = 'violating-main-image-bytes';

test('contentHash 对同一内容稳定，不同内容不同', () => {
  assert.equal(contentHash(A), contentHash(A));
  assert.notEqual(contentHash(A), contentHash(B));
  assert.equal(contentHash(A).length, 64);
});

test('字符串与字节数组承载同一内容时哈希一致（图片按字节取哈希）', () => {
  assert.equal(contentHash('abc'), contentHash(Buffer.from('abc', 'utf8')));
});

test('hashEqual 判定内容身份', () => {
  const h = contentHash(A);
  assert.equal(hashEqual(h, contentHash(A)), true);
  assert.equal(hashEqual(h, contentHash(B)), false);
  assert.equal(hashEqual(null, h), false);
});

test('第一次校验：审核图与当前上架图不一致时禁止进入审核', () => {
  const gate = createImageReviewGate();
  const r = gate.submit({ reviewId: 'r1', productId: 'p1', reviewHash: contentHash(A), currentHash: contentHash(B) });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'image_mismatch_at_submit');
  assert.equal(gate.size(), 0);
});

test('第一次校验缺哈希直接拒绝', () => {
  const gate = createImageReviewGate();
  assert.equal(gate.submit({ reviewId: 'r1', currentHash: contentHash(A) }).reason, 'missing_hash');
});

test('诚实流程：两次校验都过才放行', () => {
  const gate = createImageReviewGate();
  const s1 = gate.submit({ reviewId: 'r1', productId: 'p1', reviewHash: contentHash(A), currentHash: contentHash(A), at: 1 });
  assert.equal(s1.ok, true);
  assert.equal(s1.checks, 1);
  const a = gate.approve('r1', { currentHash: contentHash(A), at: 2 });
  assert.equal(a.ok, true);
  assert.equal(a.decision, 'approved');
  assert.equal(a.checks, 2);
  const rec = gate.get('r1');
  assert.equal(rec.status, 'approved');
  assert.deepEqual(rec.checks.map((c) => c.stage), ['submit', 'pre_approve']);
});

test('核心事故回归：提交后商家换主图，通过前第二次校验挡住', () => {
  let t = 0;
  const clock = () => t;
  const cache = createThumbCache({ now: clock });
  const gate = createImageReviewGate({ now: clock });
  const hA = contentHash(A);
  const hB = contentHash(B);

  // 提交时审核台缓存了 A 的缩略图，且在 24h TTL 内
  cache.put(thumbKey('p1'), { hash: hA, at: t });
  const reviewView = cache.get(thumbKey('p1'));

  // 第一次校验：缓存/审核图 == 当时的当前上架图
  const submit = gate.submit({ reviewId: 'r-incident', productId: 'p1', reviewHash: reviewView.hash, currentHash: hA, at: t });
  assert.equal(submit.ok, true);

  // 商家提交后换成违规图 B；1 小时后审核员打开审核台，缓存仍是旧图 A
  t += 3600_000;
  assert.equal(cache.get(thumbKey('p1')).hash, hA);

  // 审核员看着旧图点通过，第二次校验取的是实时上架哈希
  const approve = gate.approve('r-incident', { currentHash: hB, at: t });
  assert.equal(approve.ok, false);
  assert.equal(approve.reason, 'image_changed_after_submit');
  assert.equal(approve.pinnedHash, hA);
  assert.equal(approve.currentHash, hB);
  assert.equal(gate.get('r-incident').status, 'blocked');
});

test('第二次校验通过后才记录 approved，阻断时不落通过结论', () => {
  const gate = createImageReviewGate();
  gate.submit({ reviewId: 'r2', reviewHash: contentHash(A), currentHash: contentHash(A) });
  const blocked = gate.approve('r2', { currentHash: contentHash(B) });
  assert.equal(blocked.ok, false);
  assert.notEqual(gate.get('r2').status, 'approved');
});

test('不存在的审核单不能通过或驳回', () => {
  const gate = createImageReviewGate();
  assert.equal(gate.approve('ghost', { currentHash: 'x' }).reason, 'no_submission');
  assert.equal(gate.reject('ghost').reason, 'no_submission');
});

test('审核员驳回正常留痕', () => {
  const gate = createImageReviewGate();
  gate.submit({ reviewId: 'r3', reviewHash: contentHash(A), currentHash: contentHash(A) });
  const r = gate.reject('r3', { reason: 'manual_violation', at: 9 });
  assert.equal(r.ok, true);
  assert.equal(gate.get('r3').status, 'rejected');
  assert.equal(gate.get('r3').rejectReason, 'manual_violation');
});

test('waitBudget 量化双校验的额外等待：比单校验多一个往返', () => {
  const d = waitBudget({ baseMs: 3000, checkRounds: 2, perCheckMs: 150 });
  assert.equal(d.totalMs, 3300);
  assert.equal(d.extraVsSingleMs, 150);
  const single = waitBudget({ checkRounds: 1 });
  assert.equal(single.totalMs, 3150);
});

test('闸门结果带上实际校验等待耗时', () => {
  const gate = createImageReviewGate({ perCheckMs: 100 });
  gate.submit({ reviewId: 'r4', reviewHash: contentHash(A), currentHash: contentHash(A) });
  const a = gate.approve('r4', { currentHash: contentHash(A) });
  assert.equal(a.waitedMs, 200);
});
