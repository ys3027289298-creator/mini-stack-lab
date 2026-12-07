# tax

税务计算：金额语义、四舍五入尾差、混合税率、价内税倒推、免税/零税率标记、跨期归属。

`node --test` 跑全部自检（含 `tax/test/tax.test.mjs` 的 30 个用例）。

## 金额语义：两个独立入口

金额是含税还是不含税，必须由入口显式声明，不能让调用方各自理解：

- `taxFromNet(amount, rate)` —— 传入**不含税金额**（价外税）：
  `税额 = 不含税金额 × 税率`，`含税金额 = 不含税金额 + 税额`。
  例：`taxFromNet(100, 0.13)` → `{ net: 100, tax: 13, gross: 113 }`。
- `taxFromGross(amount, rate)` —— 传入**含税金额**（价内税倒推）：
  `不含税金额 = 含税金额 / (1 + 税率)`，`税额 = 含税金额 - 不含税金额`。
  除数是 `1 + 税率`（写成税率会差近十倍）。
  例：`taxFromGross(113, 0.13)` → `{ net: 100, tax: 13, gross: 113 }`。

旧接口 `split(amount, rate, { inclusive })` 保留兼容（默认不含税）；
`splitExclusive` / `splitInclusive` / `taxExclusive` / `taxInclusive` 等为别名。

## 订单算税 `orderTax(items)`

每行 `{ amount, rate, semantics?: 'net'|'gross', treatment? }`：

1. 每行按自己的金额语义走对应入口；
2. **混合税率逐项算再汇总**——每行用自己的税率，禁止订单总额乘加权/平均税率；
3. 全程按**分**做整数运算，四舍五入；
4. **尾差归最后一笔**：合计口径税额 `round(Σ 各行精确税额)` 与逐行取整之和的差，
   由 `allocateTailToLast` 计入最后一行，保证 `Σ 行税额 === 订单税额`（分毫不差），
   并按该行权威金额保持 `含税 = 不含税 + 税`；
5. 纯函数，同一张订单算多次结果完全一致。

旧 `mixed(items)` 保留，内部改为按分整数逐项汇总。

## 免税与零税率标记

两者税率都是 0，但申报口径不同，不能共用一个零：

- `TREATMENT.EXEMPT = 'exempt'`：免税，不征税，进项不得抵扣；
- `TREATMENT.ZERO_RATED = 'zero_rated'`：零税率，销项为 0 但进项可抵扣；
- `TREATMENT.UNMARKED_ZERO = 'unmarked_zero'`：只有 0 税率、没有口径标记的歧义状态。

用 `classifyTreatment({ rate, exempt, zeroRated, treatment })` 归一化；
`declarationRows(lines)` 按 `标记 + 税率` 分组生成申报表行，免税与零税率各自成行。

## 跨期归属

销项税归属期以**收入确认时间**为准（会计准则），不跟开票时间走：

- `taxPeriod(record)`：取 `revenueDate`（及等价字段）归 `YYYY-MM`，缺失才退回开票日期；
- `crossPeriod(record)`：开票期与收入确认期不同月；
- `summarizeByPeriod(records)`：按收入确认期汇总税额（整数分）。

`period(date)` 仍是日期串取前 7 位的基础工具；`rateOf(category, table, { fallback })`
处理类目税率配置，未配置且无兜底时返回 `source: 'missing'`，不默认零税率。
