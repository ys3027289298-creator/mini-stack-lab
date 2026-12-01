# mini-stack-lab

全栈方向的模块集合。`node --test` 跑全部自检。

## resilience（重试抖动 + 熔断阈值 + 退避标定 + 故障时序重放）

复盘「重试无抖动同步尖峰打挂下游」的可执行方案，新增独立模块 `resilience/`：

- 三个标定数：抖动幅度 ±50%（`0.5`）、熔断阈值 `μ + 3σ ≈ 0.1084`、退避 `中位恢复 20s + 探测窗口 10s = 30000ms`（见 `resilience/params.json`）。
- 同一故障时序固定 seed 重放两次，熔断次数均为 **2** 且完整结果逐字段一致。

```bash
node --test resilience/test/resilience.test.mjs   # 本模块 17 项自检
node resilience/replay.mjs                         # 标定 + 双次重放 + 策略对比报告
node resilience/replay.mjs --json                  # 机器可读、跨进程逐字节确定
```

详见 [`resilience/README.md`](./resilience/README.md)。
