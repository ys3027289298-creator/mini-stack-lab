
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { number, lines, total, reprint } from '../src/receipt.mjs';

test('编号含日期', () => {
  assert.ok(number('R', 1, '2026-01-01').includes('20260101'));
});
test('序号补零', () => {
  assert.ok(number('R', 7, '2026-01-01').endsWith('00007'));
});
test('条目金额按分算', () => {
  assert.equal(lines([{ qty: 3, price: 10.5 }])[0].cents, 3150);
});
test('默认数量为一', () => {
  assert.equal(lines([{ price: 1 }])[0].cents, 100);
});
test('合计累加', () => {
  assert.equal(total([{ qty: 2, price: 5 }, { qty: 1, price: 3 }]).cents, 1300);
});
test('空条目合计为零', () => {
  assert.equal(total([]).cents, 0);
});
test('重打带标记', () => {
  assert.equal(reprint({ number: 'R-1' }).reprint, true);
});
test('重打保留原编号', () => {
  assert.equal(reprint({ number: 'R-1' }).number, 'R-1');
});
