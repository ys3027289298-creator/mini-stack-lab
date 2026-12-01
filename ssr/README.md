# ssr

SSR 渲染、注水序列化、水合一致性检查与用户区块缓存决策。`node --test` 跑自检。

- `renderToString` / `escapeHtml`：纯函数渲染与 HTML 五字符转义
- `serializeState` / `hydrateScript`：JSON 数据岛注水（转义 `<` 与 U+2028/2029）
- `serializeForInlineScript` / `inlineStateScript`：可执行内联注水（额外转义 `>`、`&`）
- `checkDeterministic` / `diffTrees` / `assertHydrationMatch`：水合一致性检查
- `userBlockStrategy`：按 1/N 命中率上界决定用户区块分键缓存还是客户端渲染

规则与转义清单见 [HYDRATION.md](./HYDRATION.md)。
