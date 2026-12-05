# favorite

`node --test` 跑自检。

`src/store.mjs` 是写入路径：唯一键 userId:itemId 放在存储层（写入有多个入口，应用层先查后写不原子）；接口拆成幂等的 `setFavorite` 和按 requestId 去重的 `toggleFavorite`；撞约束时返回 `conflict` 和当前状态，不静默失败。`duplicateRate` = 重复条数 / 总收藏数。
