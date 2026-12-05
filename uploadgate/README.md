# uploadgate

服务端上传准入与流式落盘。对应事故：超过 100 MB 的文件必然失败，报错是请求体过大，
限制在前置网关的默认体上限，应用没有任何日志；调大网关后请求能到应用，但整请求体读进
内存的实现被几个并发 100 MB 文件打到 OOM；流式落临时文件后，又发现临时目录和应用同分区、
剩余空间只够几十个文件。

## 三个结论（代码常量即答案，误差口径以这组值为准）

| 结论 | 取值 | 字节数 | 出处 |
|---|---|---|---|
| 两处上限的一致值 | 100 MiB（题面“一百兆”，网关指令 `100m` 同口径） | `104857600` | `MAX_FILE_BYTES` |
| 缓冲区大小 | 64 KiB（对齐 Node 文件流 highWaterMark） | `65536` | `BUFFER_BYTES` |
| 临时空间预留 | 400 MiB = 并发 4 × 单文件 100 MiB | `419430400` | `tempReserveBytes(policy)` |

配套派生数：新流式模型峰值内存 = 4 × 64 KiB = 256 KiB（`peakMemoryBytes`）；
旧整文件模型并发峰值 = 4 × 100 MiB = 400 MiB，和临时预留同一个数。
超大文件不走继续调大网关，走分片：单片 5 MiB、100 MiB 共 20 片，失败只重传 5 MiB。

## 链路怎么对应题面

1. 同一配置源：`createUploadPolicy()` 是唯一策略源，`renderGatewayConfig` 生成
   `client_max_body_size 100m;`，`renderAppConfig` 生成应用 `upload.maxFileBytes`，
   两边 `sourceId` 都是 `upload-policy@v1`。线上实际配置用 `auditLimits` 审计：
   一致性判据是同源；不管是否一致，允许最大值都是 `min(网关, 应用)`，漂移时小的那层绑定。
2. 流式内存：`createUploadGate().upload()` 用 `createBufferedSink` 按 `bufferBytes`
   攒批写文件、`sha256` 增量哈希，循环里不保存整个请求体。峰值内存式子
   `峰值内存 = concurrency × bufferBytes`，与文件大小无关；超限在读取途中中止并删半成品。
3. 临时空间：`checkTempCapacity` 在接流量前按 `concurrency × maxFileBytes` 校验临时分区
   可用字节（`readFreeBytes` 走 `statfs`）；`createTempLedger` 在每个上传开始前预留槽位，
   不足直接返回 `temp_space_insufficient`，不创建文件、不写到一半。`tempDir` 与 `dataDir`
   必须是不同目录，生产指到不同分区挂载点。
4. 确定性结果：定稿按 `sha256` 内容寻址到 `dataDir/<aa>/<digest>`，
   同一份文件上传两次得到相同 `digest/key/path`，第二次 `deduped: true`、只留一个对象。
5. 两种方式对照：`compareUploadModes()` 各算峰值内存与失败重传量并按两项排序，
   默认参数下分片两项都为优（峰值 20 MiB 对 400 MiB、重传 5 MiB 对 100 MiB；
   服务端再叠加固定缓冲流式写入时内存地板 256 KiB）。
6. 分片兜底：`createChunkUploadSession()` 收片、校验长度/摘要、缺片可补齐，
   收齐按序流式拼装并走同一个内容存储；仓库 `upload` 模块的前端切片器
   （`createUploader().chunks()`）产出的区间可直接喂给它。

## 自检

```bash
node --test uploadgate/          # 只跑本模块
npm test                         # 跑全仓 500+ 自检
```

测试里有真实文件系统端到端：300 KiB 确定性内容上传两次断言同一内容键、
超限中止清理 `.part`、空间不足提前拒绝、HTTP 起服务双传同结果、分片与整文件同键。

## 探针示例

```bash
node --input-type=module -e '
import { uploadDesignNumbers, compareUploadModes, auditLimits } from "./uploadgate/src/uploadgate.mjs";
console.log(uploadDesignNumbers());
console.log(compareUploadModes().rows.map(r => [r.rank, r.mode, r.peakMemoryBytes, r.retransmitBytesOnFailure]));
console.log(auditLimits({ gatewayMaxBytes: 1048576, appMaxBytes: 104857600, gatewaySourceId: "gateway-default", appSourceId: "upload-policy@v1" }));
'
```

无第三方依赖，只用 Node 内置模块。
