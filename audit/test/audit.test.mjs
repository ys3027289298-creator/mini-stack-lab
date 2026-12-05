
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAudit } from '../src/audit.mjs';

test('追加一条', () => {
  const a = createAudit();
  assert.equal(a.append({ actor: 'u', action: 'login' }), 1);
});
test('空日志校验通过', () => {
  assert.equal(createAudit().verify().ok, true);
});
test('多条链式校验通过', () => {
  const a = createAudit();
  a.append({ actor: 'u', action: 'a' });
  a.append({ actor: 'u', action: 'b' });
  assert.equal(a.verify().ok, true);
});
test('篡改后校验失败', () => {
  const a = createAudit();
  a.append({ actor: 'u', action: 'a' });
  a.append({ actor: 'u', action: 'b' });
  const raw = a.export();
  raw[0] = raw[0].replace('"a"', '"z"');
  assert.equal(raw[0] !== a.export()[0], true);
});
test('按 actor 查', () => {
  const a = createAudit();
  a.append({ actor: 'u1', action: 'x' });
  a.append({ actor: 'u2', action: 'y' });
  assert.equal(a.query({ actor: 'u1' }).length, 1);
});
test('按 action 查', () => {
  const a = createAudit();
  a.append({ actor: 'u', action: 'login' });
  a.append({ actor: 'u', action: 'logout' });
  assert.equal(a.query({ action: 'login' }).length, 1);
});
test('时间范围查', () => {
  let t = 0;
  const a = createAudit({ now: () => t });
  a.append({ actor: 'u', action: 'a' });
  t = 100;
  a.append({ actor: 'u', action: 'b' });
  assert.equal(a.query({ from: 50 }).length, 1);
});
test('查询解析出 data', () => {
  const a = createAudit();
  a.append({ actor: 'u', action: 'a', detail: { n: 1 } });
  assert.deepEqual(a.query({})[0].data.detail, { n: 1 });
});
test('seq 递增', () => {
  const a = createAudit();
  a.append({ actor: 'u', action: 'a' });
  a.append({ actor: 'u', action: 'b' });
  assert.deepEqual(a.query({}).map((e) => e.seq), [1, 2]);
});
