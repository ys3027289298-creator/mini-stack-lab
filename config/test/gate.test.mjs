import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cfgValue,
  routeReimbursement,
  runBatch,
  financeExportRow,
  exportFinanceRows,
  detectBypassFromFinanceRows,
} from '../src/approval-gate.mjs';

const doc = (over = {}) => ({ docId: 'D1', envId: 'new_east', amountCents: 120000, category: 'travel', ...over });

test('cfgValue 同时接受普通映射与 entries 映射', () => {
  assert.equal(cfgValue({ 'reimburse.approvalRequired': true }, 'reimburse.approvalRequired'), true);
  assert.equal(
    cfgValue({ 'reimburse.approvalRequired': { value: false, source: 'default' } }, 'reimburse.approvalRequired'),
    false,
  );
  assert.equal(cfgValue({}, 'reimburse.approvalRequired'), undefined);
});

test('审批开启：单据进入待审批，不产生已批准结果', () => {
  const routed = routeReimbursement(doc(), { 'reimburse.approvalRequired': true });
  assert.equal(routed.route, 'pending_approval');
  assert.equal(routed.state, 'pending');
  assert.equal(routed.bypassedApproval, false);
  assert.deepEqual(routed.approvalRecords, []);
});

test('审批关闭：单据自动通过并标记绕过审批', () => {
  const routed = routeReimbursement(doc(), { 'reimburse.approvalRequired': false });
  assert.equal(routed.route, 'auto_approved');
  assert.equal(routed.state, 'approved');
  assert.equal(routed.bypassedApproval, true);
});

test('配置缺失或不是布尔时就地抛错，不允许静默按关闭处理', () => {
  assert.throws(() => routeReimbursement(doc(), {}), /必须显式为布尔/);
  assert.throws(() => routeReimbursement(doc(), { 'reimburse.approvalRequired': undefined }), /必须显式为布尔/);
  assert.throws(() => routeReimbursement(doc(), { 'reimburse.approvalRequired': 'yes' }), /必须显式为布尔/);
});

test('runBatch 统计三种路由数量', () => {
  const docs = [doc({ docId: 'a' }), doc({ docId: 'b' }), doc({ docId: 'c' })];
  const off = runBatch(docs, { 'reimburse.approvalRequired': false });
  assert.equal(off.total, 3);
  assert.equal(off.autoApproved, 3);
  assert.equal(off.bypassed, 3);
  assert.equal(off.pending, 0);

  const on = runBatch(docs, { 'reimburse.approvalRequired': true });
  assert.equal(on.pending, 3);
  assert.equal(on.bypassed, 0);
});

test('待审批单据不进财务导出；自动通过单据生成标准 approved 行', () => {
  const pending = routeReimbursement(doc(), { 'reimburse.approvalRequired': true });
  assert.equal(financeExportRow(pending, doc()), null);

  const auto = routeReimbursement(doc(), { 'reimburse.approvalRequired': false });
  const row = financeExportRow(auto, doc());
  assert.deepEqual(row, {
    doc_id: 'D1',
    env: 'new_east',
    amount_cents: 120000,
    category: 'travel',
    expense_state: 'approved',
  });
});

test('两条路径产出的财务行同形，事后无法从财务数据识别绕过', () => {
  const docs = [doc({ docId: 'a', amountCents: 10000 }), doc({ docId: 'b', amountCents: 20000 })];
  const batch = runBatch(docs, { 'reimburse.approvalRequired': false });
  const rows = exportFinanceRows(docs, batch);
  assert.equal(rows.length, 2);
  const detection = detectBypassFromFinanceRows(rows);
  assert.equal(detection.detectable, false);
  assert.equal(detection.rowShapeCount, 1);
  assert.equal(detection.checkedRows, 2);
  assert.match(detection.reason, /同形/);
  assert.deepEqual(detectBypassFromFinanceRows([]), {
    detectable: false,
    rowShapeCount: 0,
    checkedRows: 0,
    reason: detection.reason,
  });
});
