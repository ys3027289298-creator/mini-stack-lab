
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defineContract, shouldSample, pickRate, withRuntimeCheck } from '../src/contract.mjs';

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

// ---- 运行时校验采样 ----
// 声明的三个数：采样率 0.1、漏检率上界 0.9、开销上界每请求 0.1 次全量校验
const RATE = 0.1;
const seq = (n) => Array.from({ length: n }, (_, i) => `req-${i}`);

test('同一请求序列跑两次采样判定一致', () => {
  const a = seq(500).map((id) => shouldSample(id, RATE));
  const b = seq(500).map((id) => shouldSample(id, RATE));
  assert.deepEqual(a, b);
});
test('采样率为 0 全不采，为 1 全采', () => {
  assert.equal(seq(100).some((id) => shouldSample(id, 0)), false);
  assert.equal(seq(100).every((id) => shouldSample(id, 1)), true);
});
test('实测采样率与声明值误差不超过两成', () => {
  const hit = seq(5000).filter((id) => shouldSample(id, RATE)).length / 5000;
  assert.ok(Math.abs(hit - RATE) <= RATE * 0.2, `实测 ${hit}`);
});
test('漏检率上界是一减采样率，实测误差不超过两成', () => {
  const check = withRuntimeCheck(user, { rate: RATE });
  seq(5000).forEach((id) => check(id, { id: 1, name: 'x' }));
  const miss = 1 - check.stats().sampleRate;
  assert.ok(Math.abs(miss - 0.9) <= 0.9 * 0.2, `实测 ${miss}`);
});
test('开销上界：每请求校验次数与声明值误差不超过两成', () => {
  const check = withRuntimeCheck(user, { rate: RATE });
  seq(5000).forEach((id) => check(id, { id: 1, name: 'x' }));
  const c = check.stats().checksPerRequest;
  assert.ok(Math.abs(c - RATE) <= RATE * 0.2, `实测 ${c}`);
});
test('声明返回字符串实际返回数字，运行时校验能抓到', () => {
  const seen = [];
  const check = withRuntimeCheck(user, { rate: 1, onViolation: (id, errors) => seen.push({ id, errors }) });
  const r = check('req-bad', { id: 1, name: 42 });
  assert.equal(r.ok, false);
  assert.equal(r.errors.name, 'not_string');
  assert.equal(seen.length, 1);
});
test('未被采样的请求不做校验', () => {
  const check = withRuntimeCheck(user, { rate: 0 });
  assert.equal(check('req-1', { id: 'bad' }).checked, false);
});
test('采样率由可承受开销除以单次校验开销定出', () => {
  assert.ok(Math.abs(pickRate({ overheadBudget: 0.01, checkCost: 0.1 }) - 0.1) < 1e-9);
  assert.equal(pickRate({ overheadBudget: 1, checkCost: 0.1 }), 1);
  assert.equal(pickRate({ overheadBudget: 0, checkCost: 0.1 }), 0);
});
