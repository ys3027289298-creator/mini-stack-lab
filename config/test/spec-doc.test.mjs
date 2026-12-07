import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// 配置规范写在 config/README.md。这个测试把任务里明确要求成文的条款
// 固定下来：规范缺失或被删掉关键判据时，自检会失败。
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

test('README 是完整的配置规范并写明失败安全默认原则', () => {
  assert.match(readme, /配置规范/);
  assert.match(readme, /失败安全/);
  assert.match(readme, /无法事后发现/);
  assert.match(readme, /严格方向/);
  assert.match(readme, /人工复核/);
  // 事故主角：审批开关默认必须是开启。
  assert.match(readme, /reimburse\.approvalRequired/);
  assert.match(readme, /默认.*true|true.*默认/);
});

test('规范写明事后可发现性判据与影响面估法', () => {
  assert.match(readme, /事后发现/);
  assert.match(readme, /影响面/);
  assert.match(readme, /单据数.*平均金额|平均金额.*单据数/);
  assert.match(readme, /回溯清理/);
});

test('规范写明生效值导出按环境分组与接口', () => {
  assert.match(readme, /按环境分组/);
  assert.match(readme, /实际生效值/);
  assert.match(readme, /createConfigExportApi|导出接口/);
  assert.match(readme, /source/);
});

test('规范写明环境继承必须显式声明', () => {
  assert.match(readme, /显式声明/);
  assert.match(readme, /extends/);
  assert.match(readme, /传播/);
});

test('规范写明十条差异阈值与每月风险面算式', () => {
  assert.match(readme, /超过 10/);
  assert.match(readme, /每月|月度/);
  assert.match(readme, /默认值占比/);
  assert.match(readme, /配置项总数/);
});

test('规范写明默认值指纹保护与重放确定性', () => {
  assert.match(readme, /指纹/);
  assert.match(readme, /pin/);
  assert.match(readme, /重放/);
  assert.match(readme, /加载顺序/);
});

test('README 包含事故复盘与模块划分', () => {
  assert.match(readme, /事故复盘/);
  assert.match(readme, /模块划分/);
  assert.match(readme, /node --test/);
});
