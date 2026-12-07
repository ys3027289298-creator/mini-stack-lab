# attendance

考勤：打卡归集、迟到早退、补卡额度、夜班判定，以及**班次口径对账**（跨零点归属）。

`node --test` 跑全部自检（本模块测试在 `test/attendance.test.mjs` 与 `test/reconcile.test.mjs`）。
月末对账复现：`npm run reconcile`（生成 `artifacts/attendance-reconciliation.md` / `.json`）。

## 背景：1842 vs 2631 vs 789

同一批打卡，两种切法：

- 考勤表按**自然日**切（00:00–24:00）：20:00→次日 08:00 的夜班被午夜切成 240min + 480min 两片，每片单独不超 8h，加班被切走。
- 车间台账按**班次**切：跨零点班次算同一个，整班 12h 对应 4h 加班。

标准用例（`src/headline.mjs`，按事故数字重建）复现：自然日口径 **1842h**、班次口径 **2631h**、差额 **789h**（= 197×4h + 1h 的跨零点切损），恒等式 `差额 = Σ 各班次被午夜切损` 成立。

## 主要 API（`src/attendance.mjs`）

| 函数 | 作用 |
| --- | --- |
| `day(records, shift, {tz})` | 单日打卡归集：最早 in / 最晚 out、迟到早退分钟（原有） |
| `makeup(used, {max})` / `requestMakeup({used,max,occurrence,date})` | 补卡月额度；后者额外校验补卡日期在班次覆盖范围内 |
| `isNightShift(shift)` / `shiftOccurrence(shift, date, {tzMin,workerId})` | 跨零点判定；班次模板落到排班日的绝对区间实例 |
| `makeupWindow(occ)` / `makeupDateAllowed(occ/window, dateKey)` | 补卡界面可选日期范围，边界由班次定义算出 |
| `commuteTolerance(samples, opts)` / `toleranceProfile({arrival,departure})` / `resolveTolerance(kind, profiles)` | 容差宽度取通勤分布高分位，早/晚/夜班分开配 |
| `splitAtMidnight(startAt,endAt,tzMin)` | 区间按当地午夜切成自然日片段 |
| `overlapRatio(span, interval)` / `attributeSpan(span, occurrences, {threshold=0.5})` | 归属算式：重叠时长占比**超过一半**归该班次 |
| `groupSessions(records, {clusterMinutes})` | 打卡→场次：`sessionId` 分组或类型感知 in/out 配对 |
| `calendarCut(sessions, ...)` / `shiftCut(sessions, ...)` | 两种口径的加班汇总（同一 8h 标准，只换聚合单位） |
| `dayKind(key,config)` / `multiplierForOccurrence(occ,config)` / `overtimePay(min,rate,mult)` | 节假日倍数配置，默认按班次起始日 `shift_start`（可配 `shift_end`） |
| `reconcileMonth({records,sessions,occurrences,changes,config})` | 服务端按月汇总主入口：双口径、差额、切损恒等式、异常/调班标记、节假日拆分 |
| `monthlySummary(payload)` | 服务端按月收数接口入口：固定班次口径，附 `crossCheck` 双口径交叉项 |
| `compareCaliberApproaches({sessions,occurrences,truth,config,maintenance})` | 两方案各算准确率与维护成本 |
| `summary(days)` | 按状态计数（原有） |

## 规则要点

1. **归属以班次为单位**，读排班表；打卡时间以服务端为准，`tzMin` 只定自然日边界（东八区 480）。
2. 归属判定用重叠时长占比，严格超过 0.5；无多数/并列 → `unassigned`/`ambiguous` 进异常清单。
3. 跨零点班次横跨节假日边界时，倍数基准日写入配置：默认 `holidayBasis: "shift_start"`。
4. 临时调班（`changes`）使排班假设失效：输出 `temporary_change` + `drift_invalid` 标记，场次单独列出，总量不静默丢失。
5. 两套数对不上先对齐口径；汇总接口自带双口径交叉项，避免口径错误静默产出。
