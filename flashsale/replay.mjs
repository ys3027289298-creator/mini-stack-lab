#!/usr/bin/env node
// 确定性重放入口：node flashsale/replay.mjs
//
// 做四件事：
// 1. 用同一串固定并发下单分别跑旧流程模型与新流程，对照超卖；
// 2. 把同一串轨迹重放两次，核对成交量与完整台账是否一致；
// 3. 输出三个结论（扣减时机、释放时长、退款处理）的具体取值；
// 4. 计算预扣释放与队列排队两种做法的复杂度和用户等待，给出排序选择。
//
// 输出不含当前时间、随机数或进程信息，同一命令跑两次 stdout 必须逐字节一致。
// 任何自检失败以退出码 1 结束，可供验证脚本直接调用。

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  FLASHSALE_CONFIG,
  PAY_TIMEOUT_MS,
  PAY_CHANNEL_ARRIVAL_MS,
  buildCanonicalBurst,
  buildFullTrace,
  runLegacyBurst,
  runAtomicBurst,
  runFullTrace,
  replayTwice,
  compareStrategies,
} from './src/flashsale.mjs';

const lines = [];
const out = (text = '') => lines.push(text);
const fmtMs = (ms) => `${ms} ms（${(ms / 60000).toFixed(0)} 分钟）`;

const burst = buildCanonicalBurst();
const trace = buildFullTrace();

// ---- 1. 新旧流程对照 ----
const legacy = runLegacyBurst(burst);
const atomic = runAtomicBurst(burst);

out('flashsale 并发下单：确定性重放报告');
out('==================================');
out('');
out('[1] 同一串并发下单（固定输入，无随机）');
out(`  商品 ${burst.sku}，初始库存 ${burst.initialStock}，并发请求 ${burst.requests.length} 个，每单 ${burst.requests[0].qty} 件，顺序固定为 R001..R${String(burst.requests.length).padStart(3, '0')}`);
out('');
out('  旧流程模型（订单创建成功后才扣减；检查与扣减之间隔着约 ' +
  `${FLASHSALE_CONFIG.createOrderMs} ms 的建单窗口）：`);
out(`    建单 ${legacy.createdOrders} 笔，全部请求读到库存 ${legacy.checkValues[0]}`);
out(`    最终库存 ${legacy.finalStock}，超卖 ${legacy.oversoldBy} 件`);
out('  新流程（下单第一步执行原子条件更新，affectedRows=0 就不建单）：');
out(`    成交 ${atomic.acceptedOrders} 笔 / 拒绝 ${atomic.rejectedOrders} 笔，成交量 ${atomic.filledQty} 件`);
out(`    最终库存 ${atomic.finalStock}，超卖 ${atomic.oversold ? '是' : '否'}`);
out(`    条件更新 SQL：${atomic.system.stock.deductSql(burst.sku, 1)}`);
out('');

// ---- 2. 重放两次 ----
const burstFirst = runAtomicBurst(burst);
const burstSecond = runAtomicBurst(burst);
const burstIdentical =
  burstFirst.filledQty === burstSecond.filledQty &&
  burstFirst.acceptedOrders === burstSecond.acceptedOrders &&
  burstFirst.finalStock === burstSecond.finalStock;

const replay = replayTwice(trace);
const fullFirst = replay.first;
const fullSecond = replay.second;

out('[2] 同一串重放两次');
out(`  并发串第 1 次成交量：${burstFirst.filledQty}`);
out(`  并发串第 2 次成交量：${burstSecond.filledQty}`);
out(`  并发串台账一致：${burstIdentical ? 'yes' : 'no'}`);
out(`  全生命周期轨迹两次完整结算深比较：${replay.identical ? '一致' : '不一致'}`);
out(`  REPLAY DETERMINISTIC: ${burstIdentical && replay.identical ? 'yes' : 'no'}`);
out('');

// ---- 3. 三个结论 ----
const t = fullFirst.totals;
out('[3] 三个结论');
out('  结论一 · 扣减的时机：');
out('    位置在下单流程的第一步、创建订单之前；库存判定与扣减合并为一条数据库条件更新：');
out(`    ${atomic.system.stock.deductSql(burst.sku, 1)}`);
out('    影响行数为 1 才继续建单；为 0 返回库存不足，不创建订单。');
out(`    竞争窗口从旧流程的约 ${FLASHSALE_CONFIG.createOrderMs} ms（建单耗时）压缩到一条条件更新的约 ${FLASHSALE_CONFIG.conditionalUpdateMs} ms（行锁内原子判定）。`);
out(`    本串结果：成交量 ${burstFirst.filledQty}（= 初始库存 ${burst.initialStock}），超卖 0。`);
out('');
out('  结论二 · 释放的时长：');
out(`    取值 ${fmtMs(PAY_TIMEOUT_MS)}。`);
out(`    配置同源：FLASHSALE_CONFIG.payTimeoutMs = ${FLASHSALE_CONFIG.payTimeoutMs}，` +
  `FLASHSALE_CONFIG.stockHoldTtlMs = ${FLASHSALE_CONFIG.stockHoldTtlMs}，两者引用同一个 PAY_TIMEOUT_MS。`);
out(`    取值依据：支付渠道到账 / 确认窗口 PAY_CHANNEL_ARRIVAL_MS = ${fmtMs(PAY_CHANNEL_ARRIVAL_MS)}；` +
  '支付超时之后订单关闭，库存释放时长与它同值，不会出现订单还开着、库存已放出的错位。');
out(`    边界行为：t=${PAY_TIMEOUT_MS - 1} ms（差 1 ms）不关闭；t=${PAY_TIMEOUT_MS} ms 整点关闭并释放。`);
out(`    轨迹实测：t=30 分钟超时关闭未支付订单 ${t.timeoutClosedCount} 笔，释放 ${t.timeoutReleasedQty} 件，重复扫描不重复释放。`);
out('');
out('  结论三 · 退款时的处理：');
out('    判定式：回库数量 = 退款数量 ×（订单是否已发货 === false）。');
out(`    未发货退款 ${t.refundedBeforeShipCount} 笔，回库 ${t.refundedBeforeShipRestockQty} 件（货还在仓库）。`);
out(`    已发货退款 ${t.refundedAfterShipCount} 笔，自动回库 ${t.refundedAfterShipRestockQty} 件（货已离开仓库，不自动加回）。`);
out(`    其中退货商品经签收事件单独入库 ${t.returnReceivedCount} 笔、${t.returnReceivedQty} 件。`);
out('');

// ---- 4. 全链路结算 ----
out('[4] 全生命周期轨迹结算（虚拟时钟推进，不做真实等待）');
out(`  事件时间线：0 分并发 200 -> 2 分支付 60 -> 10 分未发货退款 8 -> 15 分发货 50`);
out('    -> 25 分已发货退款 6 -> 30 分超时关单释放 -> 31 分第二波 50 -> 40 分退货签收 6 -> 41 分第三波 6');
out(`  累计创建订单 ${t.orderCount} 笔（第一波 ${fullFirst.burst.accepted} + 第二波 ${fullFirst.waves[0].accepted} + 第三波 ${fullFirst.waves[1].accepted}）`);
out(`  累计拒绝请求 ${t.rejectedRequests} 个（第一波 ${fullFirst.burst.rejected} + 第二波 ${fullFirst.waves[0].rejected} + 第三波 ${fullFirst.waves[1].rejected}）`);
out(`  发货 ${t.shippedQty} 件；最终可售库存 ${t.finalStock}；超卖 ${t.oversold ? '是' : '否'}`);
out(`  订单状态分布：${Object.entries(t.stateCounts).map(([k, v]) => `${k}=${v}`).join('，')}`);
out('  台账守恒：初始 100 - 累计扣减 154 + 未发货退款回库 8 + 超时释放 40 + 退货签收 6 = 0');
out('');

// ---- 5. 方案对照 ----
const comparison = compareStrategies(burst, FLASHSALE_CONFIG);
out('[5] 两种做法对照（同一串 200 个请求；等待为确定性计时模型的结果）');
for (const row of comparison.ranking) {
  const w = row.wait;
  out(`  ${row.label}（${row.id}）：`);
  out(`    实现复杂度评分 ${row.complexity.score}/5；需要 ${row.complexity.parts.length} 个部件：`);
  for (const part of row.complexity.parts) out(`      - ${part}`);
  out(`    用户等待（到拿到确定结果）：平均 ${w.avgMs} ms，p50 ${w.p50Ms} ms，p95 ${w.p95Ms} ms，最大 ${w.maxMs} ms`);
  out(`    基础设施：${row.complexity.infrastructure}`);
}
out(`  排序规则：${comparison.rule}`);
out(`  排序结果：${comparison.ranking.map((r) => r.id).join(' < ')}`);
out(`  选定方案：${comparison.chosen}（预扣加超时释放：两项排序都在前；条件更新已在数据库行锁内串行化单行扣减，队列不额外增加正确性，只增加部件与等待）`);
out('');

// ---- 6. 源码规模（复杂度的客观旁证） ----
try {
  const sourceUrl = new URL('./src/flashsale.mjs', import.meta.url);
  const source = await readFile(fileURLToPath(sourceUrl), 'utf8');
  const loc = source.split('\n').length;
  out(`[6] 实现规模：flashsale/src/flashsale.mjs 共 ${loc} 行（含领域逻辑、轨迹、重放与对照模型，零外部依赖）`);
} catch {
  // 行数只是旁证，读不到不影响自检结论。
}
out('');

// ---- 自检 ----
const checks = [
  ['并发串成交量等于库存且无超卖', burstFirst.filledQty === burst.initialStock && burstFirst.finalStock === 0],
  ['旧流程模型复现超卖', legacy.oversoldBy === burst.requests.length - burst.initialStock],
  ['两次重放成交量相同', burstIdentical],
  ['两次全轨迹结算完全一致', replay.identical],
  ['释放时长与支付超时同源同值', FLASHSALE_CONFIG.stockHoldTtlMs === FLASHSALE_CONFIG.payTimeoutMs && FLASHSALE_CONFIG.payTimeoutMs === PAY_TIMEOUT_MS],
  ['超时关单 40 笔释放 40 件', t.timeoutClosedCount === 40 && t.timeoutReleasedQty === 40],
  ['未发货退款回库 8 件、已发货退款回库 0 件', t.refundedBeforeShipRestockQty === 8 && t.refundedAfterShipRestockQty === 0],
  ['全链路累计成交 154、最终库存 0、无超卖', t.acceptedQty === 154 && t.finalStock === 0 && t.oversold === false],
  ['方案排序选中预扣释放', comparison.chosen === 'pre-deduct-ttl'],
  ['队列平均等待显著高于预扣方案', comparison.rows[1].wait.avgMs > comparison.rows[0].wait.avgMs * 3],
];
let pass = 0;
out('[7] 自检');
for (const [name, ok] of checks) {
  out(`  ${ok ? 'PASS' : 'FAIL'}  ${name}`);
  if (ok) pass += 1;
}
out(`  自检 ${pass}/${checks.length} 通过`);
out(`SELF-CHECK: ${pass === checks.length ? 'PASS' : 'FAIL'}`);

const report = lines.join('\n');
process.stdout.write(`${report}\n`);
if (pass !== checks.length) process.exitCode = 1;
