
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveName, safeJoin, parseSize, limit, versions } from '../src/file.mjs';

test('无冲突保持原名', () => {
  assert.equal(resolveName([], 'a.txt'), 'a.txt');
});
test('冲突加序号', () => {
  assert.equal(resolveName(['a.txt'], 'a.txt'), 'a (1).txt');
});
test('多个冲突递增', () => {
  assert.equal(resolveName(['a.txt', 'a (1).txt'], 'a.txt'), 'a (2).txt');
});
test('无扩展名也能加序号', () => {
  assert.equal(resolveName(['README'], 'README'), 'README (1)');
});
test('正常相对路径', () => {
  assert.equal(safeJoin('/root', 'a/b.txt').path, '/root/a/b.txt');
});
test('绝对路径拒绝', () => {
  assert.equal(safeJoin('/root', '/etc/passwd').reason, 'absolute');
});
test('跳出根目录拒绝', () => {
  assert.equal(safeJoin('/root', '../x').reason, 'escape');
});
test('中间的回退被消化', () => {
  assert.equal(safeJoin('/root', 'a/../b').path, '/root/b');
});
test('单点为当前目录', () => {
  assert.equal(safeJoin('/root', './a').path, '/root/a');
});
test('解析 KB', () => {
  assert.equal(parseSize('1KB'), 1024);
});
test('解析带小数', () => {
  assert.equal(parseSize('1.5 MB'), 1572864);
});
test('无单位按字节', () => {
  assert.equal(parseSize('100'), 100);
});
test('非法格式返回 null', () => {
  assert.equal(parseSize('abc'), null);
});
test('限制内通过', () => {
  assert.equal(limit(100).ok, true);
});
test('超限给出超出量', () => {
  assert.equal(limit(200, { max: 100 }).over, 100);
});
test('最新版本被标记', () => {
  const v = versions([{ id: 1, at: 100 }, { id: 2, at: 200 }]);
  assert.equal(v[0].latest, true);
});
test('旧版本不标记', () => {
  const v = versions([{ id: 1, at: 100 }, { id: 2, at: 200 }]);
  assert.equal(v[1].latest, false);
});
