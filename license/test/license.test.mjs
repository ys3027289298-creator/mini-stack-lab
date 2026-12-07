
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activate, migrate, valid, grace } from '../src/license.mjs';

test('首次激活占座', () => {
  assert.equal(activate({ seats: [] }, 'd1').seats.length, 1);
});
test('同设备重复激活不重复占座', () => {
  assert.equal(activate({ seats: ['d1'] }, 'd1').existing, true);
});
test('座位满了拒绝', () => {
  assert.equal(activate({ seats: ['d1'] }, 'd2', { maxSeats: 1 }).reason, 'no_seat');
});
test('过期的许可不能激活', () => {
  assert.equal(activate({ seats: [], expiresAt: 1 }, 'd1', { now: 100 }).reason, 'expired');
});
test('迁移释放旧设备', () => {
  const r = migrate({ seats: ['d1'] }, 'd1', 'd2');
  assert.equal(r.seats.includes('d1'), false);
});
test('迁移绑定新设备', () => {
  const r = migrate({ seats: ['d1'] }, 'd1', 'd2');
  assert.equal(r.seats.includes('d2'), true);
});
test('未绑定设备不能迁移', () => {
  assert.equal(migrate({ seats: [] }, 'd1', 'd2').reason, 'not_bound');
});
test('吊销后失效', () => {
  assert.equal(valid({ revoked: true }, 0).reason, 'revoked');
});
test('到期后失效', () => {
  assert.equal(valid({ expiresAt: 1 }, 100).reason, 'expired');
});
test('宽限期内仍可用', () => {
  assert.equal(grace(0, 1000).ok, true);
});
test('超出宽限期不可用', () => {
  assert.equal(grace(0, 999999999).ok, false);
});
