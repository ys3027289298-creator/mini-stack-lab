# address

`node --test` 跑自检。

默认地址唯一性的三层问题与修复：

- `unsafeSetDefault`：先清空再设值，两步不在一个事务里，中途失败复现为「零默认」；barrier 交错复现并发「双默认」
- `createAddressService`：事务（快照 staged 修改，失败整体回滚）+ 用户行锁（锁粒度 = 默认地址所属的 userId 行）+ 写后失效 `default:{userId}` 读缓存
- `createDefaultPointerStore`：对照方案，默认地址单独一张表，每用户唯一一行，结构上不可能有两条默认
- `failureProbability(n, p) = 1-(1-p)^n`：步骤越多越易失败，事务把多步并成一步；np 近似在 np≤0.1 时相对误差不超过两成
- `createSerialRunner`：同一串并发设置 FIFO 串行，重放两次给出同样的默认地址
