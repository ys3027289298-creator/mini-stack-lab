
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defineContract } from '../src/contract.mjs';

const user = defineContract('User', {
  id: { type: 'number', required: true },
  name: { type: 'string', required: true },
  role: { type: 'string', enum: ['a', 'b'] },
});

test('合法输入通过', () => {
  assert.equal(user.validate({ id: 1, name: 'x' }).ok, true);
});
test('缺必填报错', () => {
  assert.equal(user.validate({ name: 'x' }).errors.id, 'required');
});
test('类型不符报错', () => {
  assert.equal(user.validate({ id: '1', name: 'x' }).errors.id, 'not_number');
});
test('枚举外取值报错', () => {
  assert.equal(user.validate({ id: 1, name: 'x', role: 'z' }).errors.role, 'not_in_enum');
});
test('生成 TS 类型', () => {
  const ts = user.toTypeScript();
  assert.ok(ts.includes('id: number'));
  assert.ok(ts.includes('role?'));
});
test('删除字段是破坏性变更', () => {
  const next = defineContract('User', { id: user.fields.id });
  assert.deepEqual(user.diff(next).breaking[0], { field: 'name', why: 'removed' });
});
test('改类型是破坏性变更', () => {
  const next = defineContract('User', { id: { type: 'string', required: true }, name: user.fields.name });
  assert.ok(user.diff(next).breaking.some((b) => b.why === 'type_changed'));
});
test('非必填变必填是破坏性变更', () => {
  // role 原本非必填，改成必填
  const next = defineContract('User', {
    id: user.fields.id,
    name: user.fields.name,
    role: { type: 'string', required: true, enum: ['a', 'b'] },
  });
  assert.ok(user.diff(next).breaking.some((b) => b.why === 'became_required'));
});
test('必填变非必填是安全的', () => {
  const next = defineContract('User', {
    id: { type: 'number', required: false },
    name: user.fields.name,
    role: user.fields.role,
  });
  assert.equal(user.diff(next).safe, true);
});
test('新增字段不算破坏', () => {
  const next = defineContract('User', { ...user.fields, extra: { type: 'string' } });
  const d = user.diff(next);
  assert.equal(d.safe, true);
  assert.deepEqual(d.added, ['extra']);
});
