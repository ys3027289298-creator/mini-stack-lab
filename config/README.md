# config

配置治理模块。把一次审批开关默认值事故里暴露的问题，做成可运行的规则与自检：
失败安全的默认值规范、按环境分组的生效值导出接口、显式声明的环境继承、
环境差异与月度风险面度量、默认值指纹保护、重放确定性校验。

仓库根目录执行 `npm test`（即 `node --test`）会跑全部模块的自检；只跑本模块用
`node --test config/test/registry.test.mjs config/test/environments.test.mjs config/test/export-report.test.mjs config/test/metrics.test.mjs config/test/gate.test.mjs config/test/scenario.test.mjs config/test/spec-doc.test.mjs`。
端到端演示：`node config/scripts/export-demo.mjs`。
目录里的默认值有意变更后，运行 `node config/scripts/update-pin.mjs` 重新生成指纹基线。

## 事故复盘

`reimburse.approvalRequired` 这个配置项在代码里的默认值是 `false`，业务含义是关闭审批流：
开关关着的时候，报销单提交后直接通过。

生产环境和测试环境都显式配过这个键，生产为 `true`。后来新增的 `new_east`、`new_west`
两个环境没有配，加载时落到那行字面默认 `false`。两个环境上线 92 天（约三个月），
分别产生 5200 张和 4180 张报销单，合计 9380 张，全部没有审批记录就自动通过。
这批数据随后同步到财务系统，和正常审批通过的费用混进同一张费用报表。

用本模块的固定数据复算（单据由 `config/src/incident-fixture.mjs` 的固定种子生成器产出，
结果可精确复现）：9380 张单金额合计 2,862,277,437 分，即 28,622,774.37 元
（约 2862.28 万元），平均每张 305,146.85 分（约 3051.47 元）。
`config/src/approval-gate.mjs` 的 `runBatch` 对旧默认映射的路由结果是
9380 张 `auto_approved`；`exportFinanceRows` 产出 9380 行财务数据，
`detectBypassFromFinanceRows` 的结论是 `detectable: false`：
自动通过和审批通过的行字段完全一样，事后从财务数据里分不出来。

这行默认值在代码评审里只是一个布尔字面量，没有人会多看一眼。事故能成立，
是因为四个缺口同时存在：默认值选择没有判据；新环境用了哪些默认值没有任何地方能列出；
环境之间没有继承和差异核对机制；默认值本身被改坏也没有基线能发现。
下面的规范条款和源码逐条补上这些缺口。

## 配置规范（强制规则）

这一节是配置规范正文。`config/src/default-policy.mjs` 是它的可执行版本，
`config/test/spec-doc.test.mjs` 把这里的关键条款固定成自检，条款被删改时测试会失败。

### R1 默认值按失败安全选择，判据是开关关掉后能否事后发现

每个控制开关登记时必须给出安全元数据 `failSafe`：严格方向的取值 `strictValue`、
关闭后能否事后发现 `offDetectable`（取值 `true` / `false` / `null`）、
影响面能否估计 `impactEstimable`，以及影响面估算式 `impactFormula`。

判据只有一个问句：这个开关关掉之后，有没有办法在事后从数据或日志里发现？

- 无法事后发现（`offDetectable: false`）：关闭产出的数据和正常数据同形，
  没有独立痕迹。默认值必须取 `strictValue`，禁止默认放在宽松方向。
  `reimburse.approvalRequired` 属于这一类，规范默认值是 `true`（开启审批）。
  `policyDefault` 对这类键一律返回 `strictValue`，即使目录里的字面默认被写成
  `false`，加载兜底仍然是严格值；`createRegistry(CATALOG_SPECS).assertCompliant()`
  还会在启动或 CI 阶段直接抛错，指明哪一行字面默认违反规则。
- 可以事后发现（`offDetectable: true`）：关闭会留下可核对的痕迹，允许按业务需要
  声明宽松默认。灰度开关 `feature.newExpenseForm` 的关闭状态能从单据上的表单版本
  标记和埋点核对，实验开关 `experimental.aiReceiptOcr` 能从 OCR 调用日志核对，
  这两个键的默认值都是 `false`，审计判定合规。
- 无法判定（`offDetectable: null`）或影响面估不出来（`impactEstimable: false`）：
  默认取严格方向，同时把该键放进 `auditDefaults().reviewQueue` 人工复核队列。
  `reimburse.legacyDirectPay`（旧版无审批直接付款通道，数据血缘说不清）属于这一类；
  `checkNewEnvironment` 遇到队列里的键会返回 `blockingReview: true`，上线不能直接放行。

判据依赖影响面能被估出来。影响面的估法在 `config/src/governance-metrics.mjs`：
未走控制的单据数乘以平均金额，金额按分（整数）运算。`exposureFromDocs` 按单据
精确汇总总额，`dirtyExposure` 接受 `count × avgAmountCents` 的估算式。
这个量决定要不要回溯清理：`cleanupDecision` 对已同步财务系统且存在脏单据的情况
返回 `backfillRequired: true`，超过 `materialityCents` 时标记 `material`，
用来排处置优先级。影响面估不出来的时候默认从严；如果连判据前提（数据血缘、
可发现性）都不成立，就走人工过一遍，不允许靠一个默认值赌。

### R2 所有配置项的实际生效值必须能按环境分组导出

导出接口是 `createConfigExportApi({ registry, envs, loadEnvironments })`，
在 `config/src/effective-export.mjs`。`loadEnvironments` 可以是异步读取器，
真实环境里对应配置中心或数据库访问，接口形状不变；只给 `envs` 时用同步数据。

`exportGrouped()` 返回报告对象：`environments` 按环境 id 排序，每个环境下的
`entries` 按配置键排序，逐条给出 `value`、`source`（`override` 表示本环境显式配置、
`inherited` 表示继承自某个父环境、`default` 表示目录默认）、`sourceEnv`、
`defaulted`、`governed`、`policyBasis`。`exportJson()` 输出可存档的 JSON 文本，
`exportCsv()` 输出一行一个「环境 × 配置项」的 CSV，值里的逗号、引号、换行按
CSV 规则转义。`effective(envId, key?)` 取单环境的值映射或单个键的值；
`diff(aId, bId)` 逐键比较实际生效值；`onboard(envId, { reference: 'production' })`
是新环境上线核对：列出全部仍在默认值上的键、其中的受治理安全键、人工复核队列，
以及与参考环境的差异明细。

新环境一上线就跑一次 `onboard`，差哪些键、哪些键在用默认值，一眼能看出来。
事故数据在修复后的报告里，`new_east` 仍有 11/13 个键来自默认，审批键显示为
`source: default`、值为 `true`：值是安全的，但「它在用默认值」这件事必须被
看见并由上线人确认，而不是三个月后从财务报表里倒查。

### R3 环境继承必须显式声明，不允许默认继承

环境对象只有写了 `extends: '<父环境 id>'` 才进入继承链，由
`createEnvironmentGraph` 和 `loadEffective` 实现。没有 `extends` 就是独立环境；
`test` 与 `test-new` 这类名字前缀相同的环境之间不产生任何继承。继承链上的优先级是：
本环境显式值 > 最近的显式父环境值 > 更上层祖先值 > R1 的策略默认值。
图会校验父环境必须存在、继承链不能成环，出错就地抛异常，不做静默兜底。

继承能减少重复配置，但会把父环境的误配原样传播到子环境。
`propagationReport({ envs, report, registry })` 列出每个子环境继承来的全部键；
受治理的安全键在子环境生效为宽松值时标记 `risky: true`。演示里
`new_child` 显式继承 `test`，审批键继承到 `true`，没有风险行；
另造的 `bad_child extends bad_parent` 中，父环境把
`reimburse.approvalRequired` 配成 `false`，报告精确标出这条风险传播，
子环境与 `production` 的关键差异也在 `checkNewEnvironment` 里列出来。
继承因此是一个需要显式选择、并且每次导出都要检查传播结果的动作。

### R4 环境之间的差异条数超过 10，判定有环境没维护

`maintenanceScan(report, { threshold: 10 })` 对全部环境两两计算生效值差异条数。
差异条数超过 10（严格大于阈值）的环境对，两端环境进入 `flagged` 清单，
附带对照对象和最大差异数，表示至少有一个环境没有维护。

阈值管的是广度漂移。R1 的安全键审计管的是单点危险：事故里生产与 `new_east`
在朴素旧默认下也只有 5 个键取值不同，低于 10，阈值扫描不会报警；
真正抓住事故的是默认值规范审计（旧目录被判违规）和审批键的关键差异核对。
阈值扫描与安全审计每次都要跑，互相不能替代。

### R5 风险面算式每月跑一次并留档

配置项总数 N 可以直接数：`registry.size()`，当前目录是 13。
默认值占比 r 等于实际生效值来自默认的配置项数除以 N。
潜在风险面等于 N × r（代数上等于默认值生效的键数，保留算式是为了每月留档、
跨月比较）。`monthlyRiskReport({ registry, report, month: 'YYYY-MM' })`
产出每个环境的 `defaultedKeys`、`defaultRatio`、`potentialRisk` 与舰队汇总；
`isMonthlyDue(lastRunAtMs, nowMs)` 按 30 天间隔判断月度任务是否到期；
`formatMonthlyReport` 输出可直接打印或发群的纯文本月报。

用事故环境数据生成的 2026-12 月报：`new_east` 与 `new_west` 各有 11/13 个键
走默认（84.6%），`test` 是 4/13（30.8%），`production` 是 0/13，
舰队默认值单元格合计 26/52（50.0%）。这个数字每月跑一次，比例上升就是
新环境或新配置没人维护的信号。

### R6 默认值本身要有指纹基线，误改立刻可见

默认值那一行被误改的后果和没人配一样。`registry.fingerprint()` 对每个键的
字面默认值连同安全元数据（`strictValue`、`offDetectable`）做稳定序列化，
再取 sha256。基线文件是 `config/defaults.pin.json`，包含指纹和全部键的
pin 值，由 `node config/scripts/update-pin.mjs` 从目录重新生成；
目录变更后基线要随代码一起进评审。`registry.verifyPinRecord(pin)` 逐项比对
默认值并核对指纹：默认值被改、键被新增或删除、安全分类被弱化，
都返回 `ok: false` 和 `changed` 明细。`config/test/registry.test.mjs` 里
有一个用例把审批默认改回 `false`，验证基线校验失败、指纹变化、
规范审计同时抛出违规。

### R7 同一批配置重放两次必须得到同样的生效值

`replayEffective({ envs, registry }, runs)` 多次加载并比对稳定摘要，
`assertReplayStable` 在摘要不一致时抛错。实现上所有键和环境都按 id 排序后
遍历，`stableStringify` 递归排序对象键，输出不依赖插入顺序。
多来源合并用 `mergeSources`：按显式 `priority` 从高到低排序，同优先级按
来源名排序，先到者生效，结果只取决于优先级和名称，与传入数组顺序、
文件读取顺序无关。测试把环境数组倒序、目录定义倒序后断言摘要相同，
并重放三次。同一批配置重放两次生效值不同，就说明加载顺序有问题，
必须修到确定为止，不允许带不确定性上线。

## 模块划分

- `src/default-policy.mjs`：`defineKey` 登记配置项与安全元数据；
  `policyDefault` 实现 R1 判据；`createRegistry` 提供 `auditDefaults`、
  `assertCompliant`、`fingerprint`、`verifyPinRecord`；`stableStringify`
  是确定性序列化基础。
- `src/incident-fixture.mjs`：13 个键的合规目录 `CATALOG_SPECS`、
  事故时的旧目录 `createLegacyCatalogSpecs`（审批默认 `false`，只用于复现）、
  四个环境 `createIncidentEnvironments`、固定种子单据生成器 `createDocGenerator`、
  事故前朴素解析 `naiveEffectiveValues`。
- `src/environment-loader.mjs`：继承图校验、`loadEffective` 确定性解析、
  `replayEffective` 与 `assertReplayStable`、`mergeSources`、
  `propagationReport`、`toValueMap`。
- `src/effective-export.mjs`：`buildExportReport` 分组导出、
  `diffEnvironments` 与 `diffMatrix`、`maintenanceScan`（阈值 10）、
  `checkNewEnvironment`、`toJson` 与 `toCsv`、`createConfigExportApi`。
- `src/governance-metrics.mjs`：`exposureFromDocs` 与 `dirtyExposure`
  影响面估算、`cleanupDecision` 回溯判定、`riskSurface` 月度算式、
  `monthlyRiskReport`、`isMonthlyDue`、`formatMonthlyReport`。
- `src/approval-gate.mjs`：开关消费层 `routeReimbursement` 与 `runBatch`、
  财务导出行 `exportFinanceRows`、`detectBypassFromFinanceRows`
  （证明审批关闭事后不可识别）。
- `src/index.mjs`：全部公开函数的统一出口。
- `defaults.pin.json`：默认值与安全元数据的指纹基线。
- `scripts/update-pin.mjs`：重新生成 pin 基线。
- `scripts/export-demo.mjs`：跑完整事故复现、导出、继承传播与月报演示。
- `test/`：七个测试文件，中文用例名，覆盖 R1 到 R7 与端到端事故闭环。

## 约定

金额一律按分用整数运算，只有平均金额这类中间量允许小数，汇总时四舍五入到分。
核心逻辑都是纯函数或工厂 API，不连接真实数据库；`createConfigExportApi` 的
环境读取以注入方式接入，测试全部使用仓库内固定数据，没有 mock 或占位实现。
新增配置项必须声明类型；涉及控制开关的必须填写 `failSafe`，随后运行
`node config/scripts/update-pin.mjs` 更新基线，并运行 `node --test`
确认全部用例通过。
