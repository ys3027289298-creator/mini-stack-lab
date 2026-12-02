
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAuditChain, verificationInterval, startVerifier, REQUIRED_FIELDS } from '../src/audit.mjs';

// 审批系统回查的桩：批准人来自这里，调用方无权自带
function approvalResolverFactory(overrides = {}) {
  return async ({ action, approvalRef }) => ({
    approver: overrides.approver ?? 'boss-1',
    approvedAt: overrides.approvedAt ?? 1000,
    approvalRef: approvalRef ?? `TICKET-${action}-001`,
  });
}

const baseEvent = (over = {}) => ({ actor: 'svc-1', action: 'payment.refund', target: 'order-9', detail: { amount: 100 }, ...over });

test('必记字段清单含批准人三件套', () => {
  for (const f of ['approver', 'approvedAt', 'approvalRef', 'actor', 'prev', 'hash']) {
    assert.ok(REQUIRED_FIELDS.includes(f), `缺字段 ${f}`);
  }
});

test('关键操作写入后含批准人/批准时间/批准依据，且来自审批系统回查', async () => {
  const a = createAuditChain({ approvalResolver: approvalResolverFactory() });
  const rec = await a.append(baseEvent());
  const data = JSON.parse(rec.body);
  assert.equal(data.approver, 'boss-1');
  assert.equal(data.approvedAt, 1000);
  assert.equal(data.approvalRef, 'TICKET-payment.refund-001');
  assert.equal(data.actor, 'svc-1');
});

test('批准人不能由执行人自填：调用方传入的 approver 被忽略', async () => {
  const a = createAuditChain({ approvalResolver: approvalResolverFactory() });
  const rec = await a.append(baseEvent({ approver: 'svc-1', approvedAt: 1 }));
  const data = JSON.parse(rec.body);
  assert.equal(data.approver, 'boss-1'); // 以审批系统回查为准
});

test('无审批系统回查函数时，关键操作拒绝写入', async () => {
  const a = createAuditChain();
  await assert.rejects(() => a.append(baseEvent()), /approval_resolver_required/);
  assert.equal(a.records.length, 0); // 拒绝不留半条链
});

test('职责分离：批准人等于执行人则拒绝', async () => {
  const a = createAuditChain({ approvalResolver: approvalResolverFactory({ approver: 'svc-1' }) });
  await assert.rejects(() => a.append(baseEvent()), /self_approval_forbidden/);
});

test('审批回查缺字段则拒绝', async () => {
  const a = createAuditChain({ approvalResolver: async () => ({ approver: 'boss-1' }) });
  await assert.rejects(() => a.append(baseEvent()), /approval_fields_incomplete/);
});

test('核心字段缺失拒绝写入', async () => {
  const a = createAuditChain({ approvalResolver: approvalResolverFactory() });
  await assert.rejects(() => a.append({ actor: 'u' }), /missing_core_field/);
});

test('读操作不需要批准，detail 降级为摘要', async () => {
  const a = createAuditChain({ approvalResolver: approvalResolverFactory() });
  const rec = await a.append({ actor: 'svc-1', action: 'read.profile', target: 'user-3', detail: { a: 1, b: 2, c: 3 } });
  const data = JSON.parse(rec.body);
  assert.equal(data.approver, null);
  assert.equal(data.detail._summary, true);
  assert.equal(data.detail.fieldCount, 3);
});

test('哈希链公式：本条哈希 = H(前一条哈希 + 本条内容)', async () => {
  const t = [5000, 6000];
  let i = 0;
  const a = createAuditChain({ now: () => t[i++], approvalResolver: approvalResolverFactory() });
  const r1 = await a.append(baseEvent());
  const r2 = await a.append(baseEvent({ target: 'order-10' }));
  assert.equal(r1.prev, '0'.repeat(64));
  assert.equal(r2.prev, r1.hash);
  assert.equal(r1.hash.length, 64); // SHA-256 hex
  assert.equal(a.verify().ok, true);
});

test('篡改任意一条：从头重算，第一个对不上的位置即篡改点', async () => {
  const a = createAuditChain({ approvalResolver: approvalResolverFactory() });
  await a.append(baseEvent());
  await a.append(baseEvent({ target: 'order-10' }));
  await a.append(baseEvent({ target: 'order-11' }));
  const tampered = a.records.map((r, idx) => (idx === 1 ? { ...r, body: r.body.replace('order-10', 'order-XX') } : r));
  const result = a.verify(tampered);
  assert.equal(result.ok, false);
  assert.equal(result.at, 2);
});

test('改 prev 指针同样在该位置被发现', async () => {
  const a = createAuditChain({ approvalResolver: approvalResolverFactory() });
  await a.append(baseEvent());
  await a.append(baseEvent({ target: 'order-10' }));
  const tampered = a.records.map((r, idx) => (idx === 1 ? { ...r, prev: 'f'.repeat(64) } : r));
  const result = a.verify(tampered);
  assert.equal(result.ok, false);
  assert.equal(result.at, 2);
  assert.equal(result.reason, 'prev_mismatch');
});

test('同一批操作重放两次得到同样的审计链（确定性）', async () => {
  const clock = () => { let i = 0; const t = [100, 200, 300]; return () => t[i++]; };
  const mk = () => createAuditChain({ now: clock(), approvalResolver: approvalResolverFactory() });
  const events = [baseEvent(), baseEvent({ target: 'o2' }), baseEvent({ target: 'o3' })];
  const c1 = mk();
  for (const e of events) await c1.append(e);
  const c2 = mk();
  for (const e of events) await c2.append(e);
  assert.deepEqual(c1.records.map((r) => r.hash), c2.records.map((r) => r.hash));
  assert.equal(c1.head, c2.head);
  // replay：导出 body 序列后从创世哈希重建，结果与原链一致
  const rebuilt = c1.replay(c1.records);
  assert.deepEqual(rebuilt.records.map((r) => r.hash), c1.records.map((r) => r.hash));
  assert.equal(rebuilt.verify().ok, true);
});

test('并发 append 按封链顺序串行，链不断', async () => {
  const a = createAuditChain({ approvalResolver: approvalResolverFactory() });
  await Promise.all(Array.from({ length: 20 }, (_, i) => a.append(baseEvent({ target: `o-${i}` }))));
  assert.equal(a.records.length, 20);
  assert.equal(a.verify().ok, true);
  assert.deepEqual(a.records.map((r) => r.seq), Array.from({ length: 20 }, (_, i) => i + 1));
});

test('记录被冻结，无法原地修改', async () => {
  const a = createAuditChain({ approvalResolver: approvalResolverFactory() });
  const rec = await a.append(baseEvent());
  assert.throws(() => { rec.hash = 'x'; }, /object is not extensible|Cannot assign|frozen/);
});

test('独立写入：投递成功后 outbox 清空，业务不等待投递', async () => {
  const delivered = [];
  const a = createAuditChain({ approvalResolver: approvalResolverFactory(), deliver: async (r) => { delivered.push(r.seq); } });
  await a.append(baseEvent());
  assert.equal(a.pending, 1); // append 返回时只保证本地落定
  await a.drained();
  assert.equal(a.pending, 0);
  assert.deepEqual(delivered, [1]);
});

test('写失败补偿：指数退避重试，成功后出队', async () => {
  let calls = 0;
  const deliver = async () => { calls += 1; if (calls < 3) throw new Error('store down'); };
  const a = createAuditChain({ approvalResolver: approvalResolverFactory(), deliver, retryDelay: () => 2 });
  await a.append(baseEvent());
  await a.drained();
  assert.equal(calls, 3);
  assert.equal(a.pending, 0);
  assert.equal(a.deadLetter.length, 0);
});

test('补偿耗尽进死信队列，不静默丢弃', async () => {
  const deliver = async () => { throw new Error('permanent'); };
  const a = createAuditChain({ approvalResolver: approvalResolverFactory(), deliver, maxAttempts: 2, retryDelay: () => 1 });
  await a.append(baseEvent());
  await a.drained();
  assert.equal(a.deadLetter.length, 1);
  assert.equal(a.deadLetter[0].record.seq, 1);
  assert.match(a.deadLetter[0].lastError, /permanent/);
});

test('可发现时限推出校验周期：要求越快发现查得越勤', () => {
  const oneDay = verificationInterval(86_400_000);
  const oneHour = verificationInterval(3_600_000);
  assert.ok(oneHour < oneDay);
  assert.equal(verificationInterval(86_400_000), 43_200_000); // 时限一半
  assert.equal(verificationInterval(60_000), 60_000);        // 夹到下限
  assert.equal(verificationInterval(400_000_000), 86_400_000); // 夹到上限
});

test('周期校验器到点触发，返回篡改点', async () => {
  const a = createAuditChain({ approvalResolver: approvalResolverFactory() });
  await a.append(baseEvent());
  const results = [];
  const stop = startVerifier(a, 5, (r) => results.push(r));
  await new Promise((r) => setTimeout(r, 18));
  stop();
  assert.ok(results.length >= 2);
  assert.equal(results[0].ok, true);
});
