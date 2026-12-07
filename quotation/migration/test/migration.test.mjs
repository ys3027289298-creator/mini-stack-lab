
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DISCOUNT_TYPES, makeDiscount, discountAmount, netLine,
  amountToPercent, convertRow, groupTotals, reconcile, parseAmountAsPercent,
} from '../src/discount-model.mjs';
import {
  createTable, snapshotRetention, buildNewRows,
  migrateWriteFirst, migrateDeleteFirst, migrationReport,
} from '../src/migrate.mjs';

// 一行：qty 件、单价元；金额一律按分
const row = (id, quoteId, qty, price, discountAmount = 0) =>
  ({ id, quoteId, qty, price, discountAmount });

test('金额折扣按类型解释，不与百分比混用', () => {
  const byAmount = discountAmount(10000, makeDiscount(DISCOUNT_TYPES.AMOUNT, 1000));
  const byPercent = discountAmount(10000, makeDiscount(DISCOUNT_TYPES.PERCENT, 10));
  assert.equal(byAmount, 1000);  // 10 元
  assert.equal(byPercent, 1000); // 10%
  // 同样的数字 1000，类型不同含义完全不同
  assert.notEqual(
    discountAmount(5000, makeDiscount(DISCOUNT_TYPES.AMOUNT, 1000)),
    discountAmount(5000, makeDiscount(DISCOUNT_TYPES.PERCENT, 1000)),
  );
});

test('折扣金额不超过原价，净值不为负', () => {
  assert.equal(discountAmount(500, makeDiscount(DISCOUNT_TYPES.AMOUNT, 999)), 500);
  assert.equal(netLine({ qty: 1, price: 5, discount: makeDiscount(DISCOUNT_TYPES.AMOUNT, 999) }).net, 0);
});

test('历史转换：金额除以原价，四舍五入到小数点后四位', () => {
  // 原价 300 元，折扣 10 元 → 3.3333%
  const r = amountToPercent(1000, 30000);
  assert.equal(r.ok, true);
  assert.equal(r.percent, 3.3333);
});

test('转换后回填的折扣额与原金额的舍入损失可计', () => {
  const r = amountToPercent(1000, 30000); // 3.3333% → 回填 999.99 分 → 1000 分
  assert.equal(r.roundingLoss, 1000 - Math.round(30000 * 3.3333 / 100));
});

test('只保留三位会差钱，四位在分单位内回填一致', () => {
  // 原价 3000 元、折扣 10 元：精确百分比 0.3333…%
  // 三位精度 0.333% 回填 999 分，差 1 分；四位 0.3333% 回填 1000 分
  const three = amountToPercent(1000, 300000, { decimals: 3 });
  assert.notEqual(Math.round(300000 * three.percent / 100), 1000);
  const four = amountToPercent(1000, 300000, { decimals: 4 });
  assert.equal(Math.round(300000 * four.percent / 100), 1000);
});

test('转换非法输入被拒', () => {
  assert.equal(amountToPercent(100, 0).reason, 'bad_base');
  assert.equal(amountToPercent(-1, 100).reason, 'amount_out_of_range');
  assert.equal(amountToPercent(200, 100).reason, 'amount_out_of_range');
});

test('迁移一行：金额折扣变成带类型的百分比折扣', () => {
  const c = convertRow(row(1, 'Q1', 1, 300, 1000));
  assert.equal(c.discount.type, DISCOUNT_TYPES.PERCENT);
  assert.equal(c.discount.value, 3.3333);
});

test('无折扣行转成 0% 百分比', () => {
  const c = convertRow(row(1, 'Q1', 2, 50));
  assert.equal(c.discount.type, DISCOUNT_TYPES.PERCENT);
  assert.equal(c.discount.value, 0);
});

test('复现事故：金额被当成百分比，行数一致而合计变化', () => {
  // 两张单，各一行 1000 元、折扣 10 元
  const oldRows = [row(1, 'Q1', 1, 1000, 1000), row(2, 'Q2', 1, 1000, 1000)];
  // 旧表口径：净值 = 原价 − 折扣金额
  const oldNet = (r) => Math.round(r.qty * Math.round(r.price * 100)) - r.discountAmount;
  const buggy = oldRows.map(parseAmountAsPercent);
  // 行数一样
  assert.equal(buggy.length, oldRows.length);
  // 正确净值各 990 元；误读为 10% 后各 900 元
  assert.equal(buggy[0].net, 90000);
  const correct = buildNewRows(oldRows);
  const check = reconcile(oldRows.map((r) => ({ ...r, net: oldNet(r) })), correct);
  assert.equal(check.ok, true);
  const badCheck = reconcile(
    oldRows.map((r) => ({ ...r, net: oldNet(r) })),
    buggy.map((r) => ({ ...r })),
  );
  assert.equal(badCheck.ok, false);
  assert.equal(badCheck.mismatches.length, 2);
  assert.equal(badCheck.newTotal - badCheck.oldTotal, -18000); // -180 元
});

test('核对：按单号分组，超 1 分阈值才标出', () => {
  const oldRows = [
    { quoteId: 'Q1', net: 10000 }, { quoteId: 'Q1', net: 5000 },
    { quoteId: 'Q2', net: 7000 },
  ];
  const newRows = [
    { quoteId: 'Q1', net: 15000 },       // 一致
    { quoteId: 'Q2', net: 6998 },        // 差 2 分，超标
  ];
  const r = reconcile(oldRows, newRows);
  assert.equal(r.ok, false);
  assert.deepEqual(r.mismatches.map((m) => m.quoteId), ['Q2']);
  assert.equal(r.mismatches[0].diff, -2);
});

test('1 分以内视为精度内一致', () => {
  const r = reconcile([{ quoteId: 'Q1', net: 10000 }], [{ quoteId: 'Q1', net: 10001 }]);
  assert.equal(r.ok, true);
});

test('分组求和', () => {
  const g = groupTotals([{ quoteId: 'Q1', net: 100 }, { quoteId: 'Q1', net: 200 }, { quoteId: 'Q2', net: 50 }]);
  assert.equal(g.get('Q1'), 300);
  assert.equal(g.get('Q2'), 50);
});

test('快照保留期：同月一个月，跨月两个月', () => {
  const jan = Date.UTC(2026, 0, 15);
  const sameMonth = snapshotRetention({ migratedAt: jan, now: Date.UTC(2026, 0, 20) });
  assert.equal(sameMonth.months, 1);
  const crossMonth = snapshotRetention({ migratedAt: jan, now: Date.UTC(2026, 1, 1) });
  assert.equal(crossMonth.months, 2);
});

test('快照到期判定', () => {
  const jan = Date.UTC(2026, 0, 1);
  assert.equal(snapshotRetention({ migratedAt: jan, now: Date.UTC(2026, 0, 10) }).expired, false);
  assert.equal(snapshotRetention({ migratedAt: jan, now: Date.UTC(2026, 3, 1) }).expired, true);
});

test('路 A 先写后删：成功后旧表空、新表齐、留快照', async () => {
  const oldTable = createTable('old');
  const newTable = createTable('new');
  oldRows().forEach((r) => oldTable.insert(r));
  const result = await migrateWriteFirst(oldTable, newTable, {});
  assert.equal(result.ok, true);
  assert.equal(oldTable.count, 0);
  assert.equal(newTable.count, 4);
  assert.equal(result.snapshot.rows.length, 4);
  assert.equal(result.check.ok, true);
});

test('路 A 核对失败：旧表保留、新表回滚，不两头空', async () => {
  const oldTable = createTable('old');
  const newTable = createTable('new');
  oldRows().forEach((r) => oldTable.insert(r));
  // 容差设成 0 分，舍入损失一旦出现即判失败
  const result = await migrateWriteFirst(oldTable, newTable, { toleranceCents: 0, convertOpts: { decimals: 2 } });
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'reconcile');
  assert.equal(oldTable.count, 4); // 旧表没动
  assert.equal(newTable.count, 0); // 新表回滚
});

test('路 B 先删后插：中途失败两头空', async () => {
  const oldTable = createTable('old');
  const newTable = createTable('new');
  oldRows().forEach((r) => oldTable.insert(r));
  const result = await migrateDeleteFirst(oldTable, newTable, { failAfterDelete: true });
  assert.equal(result.ok, false);
  assert.equal(oldTable.count, 0); // 旧表已删
  assert.equal(newTable.count, 0); // 新表没写
});

test('路 B 顺利时与路 A 落到同样的行数', async () => {
  const oldTable = createTable('old');
  const newTable = createTable('new');
  oldRows().forEach((r) => oldTable.insert(r));
  const result = await migrateDeleteFirst(oldTable, newTable, {});
  assert.equal(result.ok, true);
  assert.equal(result.deleted, 4);
  assert.equal(result.inserted, 4);
});

test('两条路各算一次：报告里策略与合计都可对照', async () => {
  const seed = () => {
    const o = createTable('old');
    oldRows().forEach((r) => o.insert(r));
    return o;
  };
  const a = await migrateWriteFirst(seed(), createTable('new-a'), {});
  const b = await migrateDeleteFirst(seed(), createTable('new-b'), {});
  const reportA = migrationReport(a, { strategy: 'write-first' });
  const reportB = migrationReport(b, { strategy: 'delete-first' });
  assert.match(reportA, /strategy=write-first/);
  assert.match(reportA, /snapshotRows=4/);
  assert.match(reportB, /strategy=delete-first/);
  assert.match(reportB, /ok=true/);
});

function oldRows() {
  return [
    row(1, 'Q1', 1, 300, 1000),  // 3.3333%
    row(2, 'Q1', 2, 50, 0),
    row(3, 'Q2', 10, 12.5, 250), // 2%
    row(4, 'Q3', 1, 1000, 1000), // 10%
  ];
}
