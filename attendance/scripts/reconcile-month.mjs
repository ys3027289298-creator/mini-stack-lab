#!/usr/bin/env node
// 月末考勤对账复现脚本。
// 运行：node attendance/scripts/reconcile-month.mjs（或 npm run reconcile）
//
// 做四件事：
//   1. 用按事故数字重建的标准用例，跑通「自然日切 1842 / 班次切 2631 / 差 789」；
//   2. 演示补卡日期范围、节假日倍数配置、通勤容差剖面、临时调班标记；
//   3. 对比两种方案的准确率与维护成本；
//   4. 把结果写到 artifacts/attendance-reconciliation.md / .json。
// 任何关键数字对不上，进程以非零码退出。

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  reconcileMonth,
  compareCaliberApproaches,
  groupSessions,
  shiftOccurrence,
  makeupWindow,
  requestMakeup,
  toleranceProfile,
  multiplierForOccurrence,
  overtimePay,
} from "../src/attendance.mjs";
import { buildHeadlineMonth, HEADLINE } from "../src/headline.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const artifactsDir = resolve(root, "artifacts");
mkdirSync(artifactsDir, { recursive: true });

const TZ = HEADLINE.tzMin;
const HOUR = 60 * 60 * 1000;

// ---------------------------------------------------------------- 1. 标准用例
const c = buildHeadlineMonth();
const config = {
  month: HEADLINE.month,
  tzMin: TZ,
  standardMinutes: HEADLINE.standardMinutes,
};
const report = reconcileMonth({
  records: c.records,
  occurrences: c.occurrences,
  config,
});
const sessions = groupSessions(c.records);
const comparison = compareCaliberApproaches({
  sessions,
  occurrences: c.occurrences,
  truth: c.truth,
  config,
  maintenance: { changeCount: 0 },
});

const checkDefs = [
  ["考勤表·自然日口径加班小时", report.calendar.overtimeHours, 1842],
  ["主任台账·班次口径加班小时", report.shift.overtimeHours, 2631],
  ["两口径差额小时", report.delta.hours, 789],
  ["差额=跨零点切损恒等式", report.balances, true],
  ["标准用例无异常标记", report.flags.length, 0],
  ["班次归属全部命中", report.rows.every((r) => r.attributionStatus === "assigned"), true],
];
const checks = checkDefs.map(([name, actual, expected]) => ({ name, actual, expected, ok: actual === expected }));
const failed = checks.filter((c) => !c.ok).length;
for (const c of checks) {
  console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.name}: actual=${JSON.stringify(c.actual)} expected=${JSON.stringify(c.expected)}`);
}

// ---------------------------------------------------------------- 2a. 补卡范围
const nightOcc = shiftOccurrence(
  { id: "night-2008", name: "夜班 20:00-次日08:00", start: 1200, end: 480, kind: "night" },
  "2026-11-10",
  { tzMin: TZ },
);
const makeup = {
  window: makeupWindow(nightOcc),
  nextMorning: requestMakeup({ used: 1, max: 3, occurrence: nightOcc, date: "2026-11-11" }),
  wrongDay: requestMakeup({ used: 1, max: 3, occurrence: nightOcc, date: "2026-11-12" }),
};

// ---------------------------------------------------------------- 2b. 通勤容差
// 样本 = 实际打卡相对开班/收班时刻的偏差分钟（绝对值），来自终端上传的打卡分布
const tolerance = {
  morning: toleranceProfile({
    arrival: [12, 8, 15, 5, 20, 10, 30, 7, 18, 9, 25, 11, 14, 6, 22],
    departure: [4, 9, 12, 6, 15, 8, 20, 7, 11, 5, 18, 10],
  }),
  evening: toleranceProfile({
    arrival: [25, 40, 18, 55, 30, 62, 22, 48, 35, 70, 28, 44],
    departure: [15, 30, 45, 20, 60, 25, 38, 52, 18, 42, 33, 55],
  }),
  night: toleranceProfile({
    arrival: [30, 45, 60, 25, 70, 55, 40, 80, 35, 65, 50, 90],
    departure: [20, 40, 60, 30, 75, 45, 55, 85, 25, 65, 50, 95],
  }),
};

// ---------------------------------------------------------------- 2c. 节假日配置
const holidayConfig = { holidays: ["2026-10-01"], holidayBasis: "shift_start" };
const holidayOcc = shiftOccurrence(
  { id: "hol-night", name: "国庆跨夜班 10-01 20:00→10-02 08:00", start: 1200, end: 480, kind: "night" },
  "2026-10-01",
  { tzMin: TZ },
);
const holiday = {
  startBasis: multiplierForOccurrence(holidayOcc, holidayConfig),
  endBasis: multiplierForOccurrence(holidayOcc, { ...holidayConfig, holidayBasis: "shift_end" }),
  payStart: overtimePay(240, 100, multiplierForOccurrence(holidayOcc, holidayConfig).multiplier),
  payEnd: overtimePay(240, 100, multiplierForOccurrence(holidayOcc, { ...holidayConfig, holidayBasis: "shift_end" }).multiplier),
};

// ---------------------------------------------------------------- 2d. 临时调班
const driftOcc = shiftOccurrence(
  { id: "night-2008", name: "夜班 20:00-次日08:00", start: 1200, end: 480, kind: "night" },
  "2026-11-15",
  { tzMin: TZ, workerId: "D1" },
);
const drift = reconcileMonth({
  records: [
    { workerId: "D1", at: driftOcc.startAt, type: "in", sessionId: "DRIFT-1" },
    { workerId: "D1", at: driftOcc.endAt, type: "out", sessionId: "DRIFT-1" },
  ],
  occurrences: [driftOcc],
  changes: [{ workerId: "D1", date: "2026-11-15", shiftId: "night-2008", reason: "临时调班：当晚改接白班" }],
  config: { tzMin: TZ },
});

// ---------------------------------------------------------------- 报告
const pct = (x) => `${(x * 100).toFixed(2)}%`;
const md = `# 月末夜班加班对账报告（班次口径修复）

- 生成时间：${new Date().toISOString()}
- 用例月份：${HEADLINE.month}（时区 UTC+8，日标准工时 8h，时间以服务端为准）
- 复现命令：\`node attendance/scripts/reconcile-month.mjs\`；自检：\`node --test\`

## 1. 结论：两个数对上了

| 口径 | 切分单位 | 加班总时数 |
| --- | --- | ---: |
| 月末考勤表（旧） | 自然日 00:00–24:00 | **${report.calendar.overtimeHours} h** |
| 车间主任台账（修复后汇总） | 班次（跨零点算同一个） | **${report.shift.overtimeHours} h** |
| 差额 | 被午夜边界切掉的部分 | **${report.delta.hours} h**（占班次口径 ${pct(report.delta.pctOfShift)}，接近三成） |

对账恒等式成立：\`差额 ${report.delta.minutes} min = 各班次被午夜切损之和 ${report.strandedCrossMidnightMinutes} min\`
（\`balances=${report.balances}\`）。标准用例 ${report.sessionCount} 个场次全部按重叠时长过半规则唯一归属到排班实例，无缺卡、无未归属。

## 2. 789 小时是怎么被切掉的

同一批打卡、同一套 8h 标准，只换聚合单位：

- **不跨零点的班次**（441 场：08–18/19/20/21/22 等）：区间完整落在一个自然日内，两种切法结果一致，合计 **1842 h**——这就是考勤表上能看到的部分。
- **跨零点夜班**（198 场）：
  - 197 个标准班 20:00→次日 08:00：整班 720 min，班次口径加班 240 min（4h）；被午夜切成 240 min（当天 20–24 点）+ 480 min（次日 00–08 点）两片，每片都不超过 480 min，自然日口径加班为 0。切损 197 × 4h = **788 h**。
  - 1 个 22:00→次日 07:00：整班 540 min，加班 60 min（1h）；切片 120 + 420，同样两片都不超时，切损 **1 h**。
  - 合计切损 **789 h**，\`1842 + 789 = 2631\`。

机理：单独看每一天都不超时，合起来才超。这不是谁算错，是两边问的问题不一样——考勤表问“这个日历日干了多久”，台账问“这个班次干了多久”。

## 3. 归属规则（已落到 \`attendance/src/attendance.mjs\`）

1. 班次定义读排班表：\`{ start, end }\` 为分钟数，\`end <= start\` 即跨零点；\`shiftOccurrence()\` 把模板落到具体排班日，生成 \`[startAt, endAt]\` 绝对区间，跨零点班次整体是一个区间。
2. 打卡记录归并成场次（带 \`sessionId\` 直接分组；否则按工人做 in→out 类型感知配对，组内取最早 in、最晚 out）。
3. 归属算式：\`重叠时长 / 场次时长\`，**超过一半**才归该班次（\`attributeSpan\`，严格 > 0.5；刚好一半或无多数 → \`unassigned\`）。排班表带 \`workerId\` 时只在本人班次候选中判定。
4. 服务端按月汇总（\`reconcileMonth\`）同时输出两套口径、差额、切损恒等式和异常清单；口径定错不会自己报错，所以汇总结果自带对账交叉项。

## 4. 对账牵出的三处配套修复

### 4.1 补卡界面可选日期范围由班次定义算出

夜班下班卡落在次日早上，旧补卡界面只能选当天，夜班补不了。现在 \`makeupWindow(班次实例)\` 返回班次覆盖的全部日期：

- 夜班 2026-11-10 20:00 → 2026-11-11 08:00 的可选范围：\`${makeup.window.from}\` 至 \`${makeup.window.to}\`，日期 \`[${makeup.window.dates.join(", ")}]\`。
- 补 11-11（下班卡当天早上）：\`allowed=${makeup.nextMorning.allowed}\`，剩余额度 \`${makeup.nextMorning.left}\` 次。
- 补 11-12（超出班次范围）：被拒，\`reason=${makeup.wrongDay.reason}\`，并回传窗口供界面重选。
- 月补卡额度仍由原 \`makeup(used, { max })\` 控制，额度优先校验（\`over_limit\`）。

### 4.2 跨节假日班次的倍数规则写进配置

规则：**按班次起始日认定节假日**（\`holidayBasis: "shift_start"\`，默认，符合当地劳动法对跨零点班次的通常口径）；可配置为 \`shift_end\`。

示例班次 2026-10-01 20:00 → 10-02 08:00，加班 4h、时薪 100 元：

| 配置口径 | 认定基准日 | 日类型 | 倍数 | 加班费 |
| --- | --- | --- | ---: | ---: |
| shift_start（默认） | ${holiday.startBasis.basisDate} | ${holiday.startBasis.kind} | ${holiday.startBasis.multiplier} | ${holiday.payStart} 元 |
| shift_end | ${holiday.endBasis.basisDate} | ${holiday.endBasis.kind} | ${holiday.endBasis.multiplier} | ${holiday.payEnd} 元 |

倍数表 \`{ workday: 1.5, restDay: 2, statutoryHoliday: 3 }\` 可由 \`config.multipliers\` 覆盖，节假日/休息日清单由配置传入。

### 4.3 容差宽度由通勤分布定出，早/晚/夜班分开配

\`commuteTolerance()\` 取打卡偏移样本的 p90（最近秩）并夹在 [5, 120] 分钟；\`toleranceProfile({ arrival, departure })\` 分别定开班前/收班后缓冲：

| 班次类型 | 开班前缓冲（到岗分布） | 收班后缓冲（离岗分布） |
| --- | ---: | ---: |
| 早班 morning | ${tolerance.morning.beforeStart} min | ${tolerance.morning.afterEnd} min |
| 晚班 evening | ${tolerance.evening.beforeStart} min | ${tolerance.evening.afterEnd} min |
| 夜班 night | ${tolerance.night.beforeStart} min | ${tolerance.night.afterEnd} min |

未提供分布时回退到 \`DEFAULT_TOLERANCE\`（day 30/30、morning 20/20、evening 30/45、night 60/60），班次定义上的 \`tolerance\` 可逐条覆盖。

### 4.4 临时调班单独标记，归属不静默失效

排班表的前提是班次提前确定；临时调班会让按表归属失效。示例：工人 D1 在 2026-11-15 的夜班被临时调接白班，\`reconcileMonth\` 输出标记：

${drift.flags.map((f) => `- \`${f.type}\`${f.occurrenceId ? `（occurrence=${f.occurrenceId}）` : ""}：${f.reason ?? ""}`).join("\n")}

该场次计入 \`flaggedSessionCount=${drift.flaggedSessionCount}\`，其加班仍保留在总量里（不丢数），但 \`shift.validOvertimeHours=${drift.shift.validOvertimeHours}\` 为剔除标记场次后的有效数，供人工复核。缺卡场次同样进 \`missing_punch\` 清单。

## 5. 两个方案各算一次准确率与维护成本

以标准用例的排班真相（639 个班次实例、7 个班次模板）为标注集：

| 方案 | 班次归属准确率 | 加班总量准确率（对班次真相） | 月维护成本 |
| --- | ---: | ---: | ---: |
| 按班次（读排班表） | ${pct(comparison.byShift.attributionAccuracy)} | ${pct(comparison.byShift.overtimeAccuracy)} | ${comparison.byShift.maintenanceMinutes} min ≈ ${comparison.byShift.maintenanceHours} h（${comparison.byShift.maintenanceDrivers.shiftDefinitions} 模板×10min + ${comparison.byShift.maintenanceDrivers.occurrences} 实例×1min） |
| 按自然日（现状） | 不回答班次归属 | ${pct(comparison.byCalendarDay.overtimeAccuracy)}（= 1842/2631，恰好漏掉 789h） | ${comparison.byCalendarDay.maintenanceMinutes} min（不维护排班表） |

结论：按班次算准，但要维护排班表（含临时调班流程）；按自然日省事，但跨零点班次必然系统性出错，且错在汇总接口里不报错。建议服务端汇总接口固定使用班次口径，并保留自然日对照与差额交叉项；临时调班走变更单并进入异常清单。

## 6. 方法论备注

- 两套数据对不上时，先看两边口径是不是同一件事，再查谁算错。本例数据源同为一批打卡，差异完全来自切分单位。
- 打卡记录在考勤表、班次定义在排班表；车间终端只负责打卡上传，时间以服务端为准。
- 服务端按月收数的汇总接口，口径一旦定错不会抛错；因此 \`reconcileMonth\` 把双口径差额、切损恒等式和异常标记作为输出的一部分，让口径问题在对账时可见。
`;

const jsonReport = {
  generatedAt: new Date().toISOString(),
  headline: c.expected,
  reconcile: {
    month: report.month,
    caliber: report.caliber,
    sessionCount: report.sessionCount,
    calendarHours: report.calendar.overtimeHours,
    shiftHours: report.shift.overtimeHours,
    deltaHours: report.delta.hours,
    deltaPctOfShift: report.delta.pctOfShift,
    strandedMinutes: report.strandedCrossMidnightMinutes,
    balances: report.balances,
    flags: report.flags,
    flaggedSessionCount: report.flaggedSessionCount,
  },
  comparison,
  demos: { makeup, tolerance, holiday, driftFlags: drift.flags, driftValidShiftHours: drift.shift.validOvertimeHours },
  checks,
};

writeFileSync(resolve(artifactsDir, "attendance-reconciliation.md"), md, "utf8");
writeFileSync(resolve(artifactsDir, "attendance-reconciliation.json"), JSON.stringify(jsonReport, null, 2), "utf8");

console.log(`\n报告已写入:\n  ${resolve(artifactsDir, "attendance-reconciliation.md")}\n  ${resolve(artifactsDir, "attendance-reconciliation.json")}`);
if (failed > 0) {
  console.error(`\n${failed} 项关键校验失败`);
  process.exit(1);
}
console.log("\n全部关键校验通过：1842 / 2631 / 789 对账闭合。");
