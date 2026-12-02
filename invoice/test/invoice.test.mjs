
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateTitle, splitTax, redInvoice, groupForIssue } from '../src/invoice.mjs';

test('企业抬头合法', () => {
  assert.equal(validateTitle({ type: 'company', name: 'A', taxId: '91310000MA1FL0XX8N' }).ok, true);
});
test('缺名称报错', () => {
  assert.ok(validateTitle({ type: 'company', taxId: '91310000MA1FL0XX8N' }).issues.includes('no_name'));
});
test('企业税号格式错', () => {
  assert.ok(validateTitle({ type: 'company', name: 'A', taxId: '123' }).issues.includes('bad_tax_id'));
});
test('个人抬头不该有税号', () => {
  assert.ok(validateTitle({ type: 'personal', name: 'A', taxId: 'x' }).issues.includes('personal_has_tax_id'));
});
test('个人抬头合法', () => {
  assert.equal(validateTitle({ type: 'personal', name: 'A' }).ok, true);
});

test('价税分离', () => {
  const r = splitTax(11300, 0.13);
  assert.equal(r.net, 10000);
  assert.equal(r.tax, 1300);
});
test('零税率', () => {
  assert.deepEqual(splitTax(1000, 0), { net: 1000, tax: 0, gross: 1000 });
});
test('非法参数返回 null', () => {
  assert.equal(splitTax(-1, 0.1), null);
});
test('税率越界返回 null', () => {
  assert.equal(splitTax(100, 1.5), null);
});

test('红冲合法', () => {
  const r = redInvoice({ id: 1, amount: 100, state: 'issued' }, 100);
  assert.equal(r.amount, -100);
});
test('未开具不能红冲', () => {
  assert.equal(redInvoice({ id: 1, amount: 100, state: 'draft' }, 100).reason, 'not_issued');
});
test('超开被拒', () => {
  assert.equal(redInvoice({ id: 1, amount: 100, state: 'issued' }, 200).reason, 'exceeds');
});
test('零金额被拒', () => {
  assert.equal(redInvoice({ id: 1, amount: 100, state: 'issued' }, 0).reason, 'bad_amount');
});

test('同抬头同税率合并', () => {
  const g = groupForIssue([
    { id: 1, title: 'A', rate: 0.13, amount: 100 },
    { id: 2, title: 'A', rate: 0.13, amount: 200 },
  ]);
  assert.equal(g.length, 1);
  assert.equal(g[0].total, 300);
});
test('不同税率拆开', () => {
  const g = groupForIssue([
    { id: 1, title: 'A', rate: 0.13, amount: 100 },
    { id: 2, title: 'A', rate: 0.06, amount: 100 },
  ]);
  assert.equal(g.length, 2);
});
test('不同抬头拆开', () => {
  const g = groupForIssue([
    { id: 1, title: 'A', rate: 0.13, amount: 100 },
    { id: 2, title: 'B', rate: 0.13, amount: 100 },
  ]);
  assert.equal(g.length, 2);
});
