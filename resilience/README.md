# resilience：重试抖动 · 失败率熔断 · 退避标定 · 故障时序确定性重放

复盘「下游变慢 → 所有调用方固定间隔三次重试、无抖动 → 同步尖峰打挂下游」的
可执行解法。零依赖 Node ESM，遵循本仓库 `src/` + `test/` 约定，`node --test`
自动收集本模块自检。

## 三个数（验收对象）

| 三件事 | 取值 | 怎么定出来的 |
| --- | --- | --- |
| 抖动幅度 `jitterAmplitude` | **0.5（±50%）** | 对称乘性抖动 `delay = base·(1+(2u−1)·a)`。受控实验（N=120、基准 1s、同 seed）：±10% 时整波 120/120 落在同一个 1s 桶、散开跨度仅 195ms，100ms 细桶峰值 64；±50% 散开跨度 977ms，100ms 细桶峰值降到 19。±10% 不够，±50% 才真正散开。 |
| 熔断阈值 `circuitThreshold` | **0.108437（失败率）** | 正常期 40 个 10s 窗口失败率样本：μ=0.04875，σ（样本标准差）=0.019896。按复盘给的式子 `threshold = μ + k·σ`，取 k=3（三西格玛，单窗口误熔断上侧概率 ≈ 1.35e-3）→ **0.1084**。阈值是滑动窗口失败率，且要求窗口内 ≥20 个样本才裁决，避免小样本噪声误断。 |
| 退避时长 `backoffMs` | **30000 ms（30s）** | 式子 `backoffMs = median(历史故障恢复时长) + 探测窗口`。11 次历史故障恢复时长中位数 = 20000ms；探测窗口 = 10000ms（一个统计/健康观察窗口，半开只放一个探测）→ **30000ms**。 |

三个数同时写入 [`params.json`](./params.json)（由 CLI 从 `data/` 标定生成，
测试保证与夹具计算一致）和 `../artifacts/resilience-params.json`。

> 20% 误差口径：标定函数 `calibrateThreshold(rates,{k})` /
> `calibrateBackoff(recoveryMs,{probeWindowMs})` 是数据驱动的通用实现——
> 换一份正常波动样本或历史恢复样本，三个数会按同一公式重新算出；
> 本仓库夹具给出的上述取值是规范取法（k=3、探测窗口 10s、±50%）下的结果。

## 确定性重放（同一段故障时序两次 → 同样的熔断次数）

- 故障时序是固定录制式胶带 `data/incident-timeline.json`：`0–45s` 下游 slow
  （处理 8s > 调用方 2s 超时）、`45–55s` down、`55s` 后 healthy。
- 模拟器是纯事件驱动（最小堆 + 单调 seq 打破同时刻顺序），**不使用
  `Math.random` / `Date.now` / `setTimeout`**；抖动走固定 seed 的 mulberry32
  （`seed=20261202`），下游健康期波动用无状态哈希。同一输入任意次重放，
  完整结果（含事件计数、熔断时刻）逐字段相同。
- 标定方案在该时序上的结果：**熔断 2 次**——
  1. `t=2000ms`：首发 70 个调用（60 同步客户端 + 该秒 10 个背景请求）的超时
     失败在滑动窗口内把失败率推到 1.0 ≥ 0.1084，跳闸（`rate-exceeded`）；
  2. `t=34000ms`：退避 30s 后 `t≈32s` 的半开探测仍落在 slow 窗内、2s 超时
     失败，重新打开（`probe-failed`）；
  3. `t≈64s`（第二次退避到期，下游 55s 已恢复）探测成功，闭合，之后流量恢复。
- CLI 内部连跑两遍并 `deepEqual`；测试还以两个独立子进程跑 `--json` 并
  `diff` stdout，证明进程级可复现。

## 策略对比（同一时序、同一 seed，摘自 `report.json`）

| 策略 | 熔断次数 | 真正到达下游的调用 | 首轮重试散开 | 说明 |
| --- | --- | --- | --- | --- |
| 固定 1s 间隔、无抖动、无熔断（复盘原况） | 0 | 3080 | **0 ms**（完全同步尖峰） | 三轮重试 waves 全部打到 C |
| 仅 ±50% 抖动、无熔断 | 0 | 3091 | 957 ms | 波峰散开但下游在 45s 故障窗内仍被持续打 |
| ±50% 抖动 + 标定阈值熔断 + 标定退避 | **2** | **694**（其中探测 2；短路 2675） | 957 ms | 打开期间 C 只收到跳闸前在途调用与 2 个探测 |

## 多级调用链：熔断必须在 B 调 C 的那一层

`src/chain.mjs` 确定性模拟 A→B→C 级联超时（A 超时 3s < B 等 C 超时 6s < C
slow 服务 8s；A 先放弃但 B→C 调用仍占用 C）：

- 无防护：40 个 A 首发 × (1+3 轮重试) = **C 收到 160 次 = 4 倍放大**，
  C 峰值在途 98；
- 在 **B→C 层**放同一套标定熔断：`t=6000ms` 第一次跳闸（1 次），A 的第 2、3
  轮重试共 80 次在 B 层被短路，C 只收到 80 次、峰值在途 80。

在 A 层（A→B 之外层）熔断保护的是症状而非故障源 C：A 看到的是级联超时，
信号滞后且按调用方分散；只有 B→C 这一层掌握 C 的直接失败率、能按 C 的恢复
时长设定退避，并对所有 A 调用方汇聚后的流量统一削峰。

## 目录与命令

```
resilience/
  src/resilience.mjs   # 统计/标定、mulberry32、抖动、RateCircuitBreaker、事件驱动重放
  src/chain.mjs        # A→B→C 多级链放大与分层熔断对比
  data/normal-rates.json      # 正常期窗口失败率样本（阈值标定输入）
  data/recovery-history.json  # 历史恢复时长 + 探测窗口（退避标定输入）
  data/incident-timeline.json  # 固定故障时序 + 模拟规模/链路参数
  replay.mjs           # CLI：标定 + 双次重放 + 策略对比，输出报告
  params.json          # 三个数的标定结果（生成物，测试校验）
  report.json          # 完整重放报告（生成物）
  test/resilience.test.mjs
```

```bash
# 全部自检（仓库根目录；现有 200 个模块测试 + 本模块 17 个）
node --test

# 人类可读报告（含三个数、双次重放 verdict、对比表），并刷新 resilience/report.json
node resilience/replay.mjs

# 机器可读 JSON（两次运行 stdout 逐字节一致，可直接 diff）
node resilience/replay.mjs --json
node resilience/replay.mjs --json > /tmp/r1.json
node resilience/replay.mjs --json > /tmp/r2.json
diff /tmp/r1.json /tmp/r2.json && echo REPLAY_DETERMINISTIC=1

# 重新生成三个数与 artifacts 报告
node resilience/replay.mjs --write-params resilience/params.json
node resilience/replay.mjs --json --out artifacts/resilience-report.json

# 只跑本模块测试
node --test resilience/test/resilience.test.mjs
```

`--json` 输出不含时间戳/随机值，给定同一 `--timeline` 与默认 seed 时
跨进程、跨次运行逐字节相同；双次重放不一致时 CLI 以退出码 1 失败。
