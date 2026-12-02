# oauth

授权登录协议层：state 防伪、PKCE、令牌交换、范围校验（`src/oauth.mjs`），
`node --test` 跑自检（`test/oauth.test.mjs`）。

本模块只处理 OAuth 协议 mechanics。登录回调拿到第三方标识之后的
**账号主体归一、空值安全匹配、历史账号主从合并与确定性重放**在
[`../identity/`](../identity/README.md) 模块：

- 两个客户端（网页版/移动版）是两个 OAuth 应用，服务商返回的 per-app 标识不同；
  `identity` 按「服务商是否提供跨应用主体标识」归一（unionid / 全局 id / sub），
  没有跨应用标识时走用户主动绑定；
- 邮箱/手机号空值显式排除出相等性判断；
- 已分裂的历史账号用主账号 + 从账号关联表合并，订单全部保留、登录指向主账号；
- `npm run replay:identity` 可重放同一批登录事件并校验两次归属一致。
