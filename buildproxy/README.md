# buildproxy

跨端构建代理：多环境切换、请求头/Set-Cookie 改写、代理路由、产物指纹。
`node --test` 跑自检。

## 多环境切换

一套配置文件放多套环境，启动时选一套，不用改文件重启：

```js
const config = {
  defaultEnv: 'test',
  environments: {
    test:    { target: 'https://api.test.example.com',    trustedOrigins: ['https://test.example.com'] },
    staging: { target: 'https://api.staging.example.com', trustedOrigins: ['https://staging.example.com'] },
  },
};
selectEnvironment(config, { arg: cliEnv, envVar: process.env.PROXY_ENV });
```

优先级：启动参数 > 环境变量 > 配置默认。同一份输入必然选中同一套环境（确定性）。

三种切换方式对照（`compareSwitchMethods()`，按切换耗时 + 误配/泄漏风险加权排序）：

| 方式 | 切换耗时 | 误配风险 | 结论 |
|---|---|---|---|
| 配置文件（热加载） | ~200ms 免重启 | 中 | 一天切十几次的场景选它 |
| 启动参数 | ~3s 需重启 | 低 | 显式，适合一次性覆盖 |
| 环境变量 | ~200ms 免重启 | 高（易随进程环境/日志泄漏） | 三者里最差，仅作兜底 |

## 请求头改写

本地是 localhost，测试环境是另一个域名，浏览器同源策略会拦截；Origin/Referer
不改写的话测试环境风控会把请求当成攻击直接拒绝。改写目标值由
`trustedOrigins`（测试环境信任的域名列表）定出：优先取与转发目标同域的，取不到用列表首项。

```js
rewriteRequestHeaders(req.headers, env, { preserveReferer: rule?.preserveReferer });
```

反例：依赖 Referer 做防盗链的接口，改写后防盗链校验通过、但拿到的是别的资源，
排查时容易误以为是缓存问题——这类接口在路由规则上标 `preserveReferer: true` 跳过改写。

## Set-Cookie 重写

不改 Set-Cookie 里的 domain，浏览器不会把 cookie 发回 localhost，表现为
登录成功后下一次请求又是未登录。`rewriteSetCookie` 把 Domain 改回本地、Path 统一为 `/`。

## 改写开销

单次转发改写耗时 ≈ (头部条数 + cookie 条数) × 单条改写耗时（`estimateRewriteCost`）。
条数越多单次转发越慢；给 `rewriteRequestHeaders` 传 `budgetMs`，超预算就只改
Origin/Referer 这两条风控必改的头。取舍：改写全则兼容好但慢，改写少则快但可能漏掉风控需要的头。
