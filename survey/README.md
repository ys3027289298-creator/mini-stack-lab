# survey

问卷模块：作答流程（跳题、必答校验、进度、去重）与季度满意度 NPS 报表链路。

`node --test` 跑全仓自检（本模块用例在 `test/survey.test.mjs` 与 `test/survey.nps.test.mjs`）。
`node bench/survey-nps-report.mjs` 用固定种子夹具干跑一遍服务端定时报表，复现题面锚点（修正后 NPS=42）。

## NPS 报表口径

NPS = 推荐者比例 − 贬损者比例。评分 9–10 为推荐者，7–8 为中立者，0–6 为贬损者。

```
NPS = (promoters - detractors) / denominator * 100
denominator = 已答（NPS 评分有效）且通过质控的答卷数
```

旧报表把分母用成“发出去的问卷数”，没填的问卷也进分母，两个比例都被稀释，报表数字失真
（事故中 42 被报成 68）。`buildVersionReport` 返回的 `validCount` 就是这个分母，
`sentCount` 只保留为发送规模背景，不参与计算。

链路按顺序执行，每一步都有计数与剔除明细：

1. `dedupeSubmissions(records)`：复合去重键 `submissionKey = userId \u0000 versionId`
   （用户标识 + 问卷版本）。同一用户同一版本提交多次只保留 `submittedAt` 最新的一条，
   被合并时在保留行标 `updated: true`。同一用户跨版本不算重复。
   顺序是先去重再质控，与模块里旧 `dedupe` 的“只算最后一次”约定一致：最新提交代表用户
   的最终作答；若最新一条本身过快，它会在质控环节被排除。
   （旧的 `dedupe(list)` 仍只按 `user` 去重，是作答流程用的老接口，行为不变。）
2. `isAnsweredResponse` / `selectValidResponses`：评分必须是 0–10 的整数；
   `answered:false`、`completed:false`、缺评分都算未答，不进分母。
3. 时长质控按题目数折算，不再用拍脑袋的固定秒数：

   ```
   thresholdSec = coefficientSecPerQuestion * questionCount
   ```

   系数由正常作答的统计分布定出：`calibrateSpeedCoefficient(samples)` 把每份正常答卷的
   时长归一为“每题秒数”，取分布的 P05 低分位作为系数（分位数口径见 `quantileSorted`，
   线性插值）。恰好等于阈值算通过。固定 30 秒对 4 题短问卷会误杀正常作答、对 12 题长问卷
   会放过 40 秒秒答；折算后两类错排都消除（见 `survey.nps.test.mjs` 的对照用例）。
4. `summarizeNps(valid)`：分段计数、比例与 NPS；无有效答卷时 `nps` 为 `null`，不伪造 0。

## 跨期版本

`buildReportSeries(versions, responses, options)` 按时间顺序接收各问卷版本，逐版本出报表行后：

- `findVersionBreaks` / `annotateVersionBreaks`：相邻行 `versionId` 不同就在切换后的行上
  标 `versionSwitch: true` 与 `breakNote`（说明从哪个版本切到哪个版本、不得连线）。
- `splitReportSegments` / `toChartLines`：按连续相同版本分段，图表每个版本画一条独立折线，
  切换处自然断开，不把两个版本的数连成一条线。同一版本相邻多期仍在同一段内连线。

取舍写在标注里：不剔除旧版本可以保留更大样本，但两版题目数与口径不同，直接比较噪声大；
因此选择“保留样本 + 切换处显式标注 + 分段呈现”，而不是拼成一条连续趋势。

`toReportTableRows(rows)` 把结果映射成定时任务写报表表的 snake_case 行，
`denominator` 列恒为有效答卷数，`version_switch` / `version_break_note` 带切换标注。

## 字段约定

原始记录对应数据库 `survey_responses` 表行：

```
{ userId, versionId, submittedAt(或 at), score(0..10), durationSec 或 durationMs, answered? }
```

版本对应 `survey_versions` 表行：

```
{ id, period, questionCount, sentCount }
```

`buildReportSeries` 的 `versions` 要按时间先后排列，切换标注按相邻行的 `versionId` 判定。
单版本调用 `buildVersionReport` 时，记录可以不带版本字段，会归一到该版本；跨期序列的
数据库导出应带 `versionId`。

整个链路是无依赖的纯函数，输入数组即数据库导出，便于在测试与 `bench/` 干跑脚本里复现。
`bench/survey-nps-report.mjs` 用固定种子生成正常作答分布来标定系数，并构造两期版本与
重复、秒答、未答记录，跑通后自检 Q3 的 NPS 必须等于 42。
