# edge

边缘函数：地域路由、冷启动、超时预算、缓存命中，以及三参数策略模型
（命中率门槛 / 保活时长 / 突发阈值）。

- `node --test` 跑全部自检（含 `test/edge.test.mjs` 与 `test/edge-policy.test.mjs`）。
- `npm run bench:edge` 运行三参数标定仿真，重写 `../artifacts/edge-policy.json` 与 `../artifacts/edge-policy-sim.json`。
- 设计推导见仓库根目录 `EDGE_DESIGN.md`。
