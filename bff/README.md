# bff

`node --test` 跑自检。

## 三个要点

**聚合层的边界** `chooseLayer({ trafficShare, sourceCount, minShare })`：单来源不聚合；访问量占比低于 `minShare`（默认 5%）时不做 BFF——多一个部署单元摊不平，前端并发请求更划算。

**缓存** `planTtl({ downstreamTtlMs, changeIntervalMs })` 定两级 TTL：BFF 必须明显短于下游，陈旧窗口按下游数据变化频率算，夹在下游 TTL 的两成到八成之间，结果带 `withinTolerance`（默认误差两成）。`cacheKey` 对对象按键名排序、数组保序，同一份聚合配置重算两次得到同一个键；BFF 键是页面参数组合，下游键是资源 id，两者失效节奏不同。页面缓存用 `createTtlCache`。

**一致性降级** `aggregateConsistent` 给支持一致性读的下游传 `asOf`；不支持的下游只能事后标记。返回的 `consistency` 里逐个列出 `unsupported` / `inconsistent`，不做「假装一致」。

`createBff` 把三者组合：先判边界，走 BFF 的页面用页面键缓存，部分失败的结果不缓存；一致性读绕过页面缓存。
