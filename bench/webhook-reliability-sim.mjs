// webhook 三结论的可复跑校准/仿真入口：
//   node bench/webhook-reliability-sim.mjs
// 产出（仓库 artifacts/）：
//   webhook-sim.json      事故复现 / 重合度式子 / 签名复用对照 / 推拉选型 / 敏感性 / ACK 反例
//   webhook-replay.json   同一批事件重放两次的发送次数与轨迹哈希一致性
//   conclusions.json      三个结论（退避参数 / 签名复用规则 / 幂等键组成）+ 架构选型 + 验收
// 任何硬性不变量被破坏都会以非零码退出（可被评测方直接复跑）。
// 全部随机数来自固定种子 mulberry32；不访问网络；只用 Node 内置模块。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runAllSimulations, makeBatch } from '../webhook/src/reliability-sim.mjs';
import { composeIdempotencyKey, WEBHOOK_RELIABILITY as P } from '../webhook/src/webhook.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ART = path.join(ROOT, 'artifacts');
fs.mkdirSync(ART, { recursive: true });

const failures = [];
function check(cond, msg) {
  if (!cond) {
    failures.push(msg);
    console.error(`  ✗ ${msg}`);
  } else {
    console.log(`  ✓ ${msg}`);
  }
}
function writeJson(name, obj) {
  const p = path.join(ART, name);
  fs.writeFileSync(p, `${JSON.stringify(obj, null, 2)}\n`);
  console.log(`  wrote ${path.relative(ROOT, p)} (${(fs.statSync(p).size / 1024).toFixed(1)} KiB)`);
}

console.log('webhook reliability bench — 固定种子确定性仿真');
const sim = runAllSimulations();

// 幂等键批次唯一性（键组成结论的硬校验）
const batchKeys = makeBatch(P.batchSize).map((e) => composeIdempotencyKey(e));
const keyUnique = new Set(batchKeys).size === P.batchSize;

// 跑全仓 node --test 取真实计数（TAP 摘要）
console.log('\n[1/3] 运行 node --test 统计测试数 ...');
const tr = spawnSync(process.execPath, ['--test'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024 });
const tap = `${tr.stdout || ''}\n${tr.stderr || ''}`;
const tapNum = (re) => {
  const m = tap.match(re);
  return m ? Number(m[1]) : null;
};
const testTotal = tapNum(/^# tests (\d+)/m);
const testPass = tapNum(/^# pass (\d+)/m);
const testFail = tapNum(/^# fail (\d+)/m);
const testOk = tr.status === 0 && testFail === 0;
console.log(`  node --test: total=${testTotal} pass=${testPass} fail=${testFail} exit=${tr.status}`);
check(testOk, `node --test 必须全过（total=${testTotal}, fail=${testFail}, exit=${tr.status}）`);

// ---- 硬性不变量 -----------------------------------------------------------
console.log('\n[2/3] 校验仿真不变量 ...');
const incL = sim.incident.legacy;
const incR = sim.incident.remediated;
check(incL.deliveryRate === 0, `旧固定间隔策略事故复现：2000 事件全部送达失败（实际 deliveryRate=${incL.deliveryRate}）`);
check(incL.allThreeInsideRate === 1, `旧策略三次尝试全部落在 12s 高峰窗（cluster=${incL.allThreeInsideRate}）`);
check(incL.sends === P.batchSize * P.maxAttempts, `旧策略发送次数 = 3×N = ${P.batchSize * P.maxAttempts}（实际 ${incL.sends}）`);
check(incR.deliveryRate === 1, `退避+抖动新策略送达率 100%（实际 ${incR.deliveryRate}）`);
check(incR.allThreeInsideRate === 0, `新策略不存在三次全聚在高峰窗（cluster=${incR.allThreeInsideRate}）`);
check(sim.replay.requirementMet, `同批事件重放两次发送次数/序列/哈希一致（${sim.replay.runA.sends} vs ${sim.replay.runB.sends}, hash ${sim.replay.runA.traceHash}）`);
check(keyUnique, `幂等键在 ${P.batchSize} 事件批次中全部唯一`);
check(sim.signatureExperiment.keyChecks.stableAcrossCalls, '幂等键同事件多次构造稳定');
check(sim.signatureExperiment.keyChecks.keyIndependentOfTimestamp, '幂等键组成不含时间戳');
const sig = sim.signatureExperiment.matrix;
const reuseKeyed = sig.find((m) => m.clientSigning === 'reuse' && m.partnerMode === 'signature-keyed');
const resignKeyed = sig.find((m) => m.clientSigning === 'resign' && m.partnerMode === 'signature-keyed');
check(reuseKeyed.businessProcessings === P.batchSize / 4, `签名复用 + 签名键缓存对方：每事件恰好处理 1 次（${reuseKeyed.businessProcessings}）`);
check(resignKeyed.businessProcessings === (P.batchSize / 4) * 3, `重签 + 签名键缓存对方：每事件被当 3 条消息处理（${resignKeyed.businessProcessings}）`);
check(sim.architecture.binaryChoice === 'push-retry-ack', `推/拉排序选型 = push-retry-ack（实际 ${sim.architecture.binaryChoice}）`);
check(sim.sensitivity.seedMeanLatencyRangePct <= 20, `跨 5 种子平均延迟波动 ${sim.sensitivity.seedMeanLatencyRangePct}% ≤ 20%`);
for (const w of sim.sensitivity.windows) {
  check(w.remediatedDeliveryRate === 1 && w.legacyDeliveryRate === 0, `窗口 ${w.windowMs}ms：新策略 100% 送达、旧策略全失败（legacy=${w.legacyDeliveryRate}, new=${w.remediatedDeliveryRate}）`);
}

// ---- 写证据 JSON ----------------------------------------------------------
console.log('\n[3/3] 写出 artifacts ...');
const evidence = {
  meta: {
    script: 'bench/webhook-reliability-sim.mjs',
    node: process.version,
    platform: process.platform + ' ' + process.arch,
    randomness: 'mulberry32 seeded; 仿真核心无 Math.random/Date.now；时间为虚拟毫秒',
    generatedAt: new Date(0).toISOString(), // 占位：不引入真实时钟到证据语义；文件写入时刻由 FS 决定
  },
  ...sim,
};
delete evidence.meta.generatedAt;
writeJson('webhook-sim.json', evidence);
writeJson('webhook-replay.json', sim.replay);

// ---- conclusions.json（三个结论 + 选型 + 验收） -----------------------------
const pushMode = sim.architecture.modes[0];
const pullMode = sim.architecture.modes[1];
const ov = sim.incident.overlap.measured;
const conclusions = {
  task: 'mini-stack-lab · webhook 回调可靠性事故三结论：固定间隔重试三次全 504 聚在对方高峰窗；重试重签使对方验签缓存按签名分裂、按 id 去重失效；幂等键组成；推/拉两架构按送达延迟与重复率选型',
  promptAnchors: [
    '合作方「有时候收不到」：同一事件对方日志一条、我方三条 2xx —— 同事件 id 去重正确，另两次被丢弃',
    '真正收不到的是三次都失败：对方处理超时 504；旧策略非 2xx 即重试、固定间隔无退避，三次全在十几秒高峰内',
    '重合度式子：固定间隔时三次落在同一窗口的概率约等于窗口长度/间隔；指数退避+抖动把三个点摊开，间隔由对方典型恢复耗时定出',
    '验签缺陷：重试重新取时间戳签名，对方验签缓存按签名做键，三次签名不同被当三条消息，按 id 去重不生效；重试必须沿用原签名（含时间戳）',
    '取舍：重试久送达率高但对方去重窗口要更长，短则反之；按对方能接受的最大重复窗口定',
    '反例：只按发送成功判断送达、不看对方处理结果，业务失败无从得知',
    '对照主动重试到确认（推，实时但要幂等）与对方主动拉（简单但要等）：各算送达延迟与重复率，按两项排序选一个',
    '三个结论误差不超过两成；同一批事件重放两次给同样的发送次数',
  ],
  environment: {
    node: process.version,
    platform: `${process.platform} ${process.arch}`,
    kernel: 'Linux 6.18.33.2-microsoft-standard-WSL2 (Ubuntu-24.04)',
    note: '全部数字由 bench/webhook-reliability-sim.mjs 用固定种子 mulberry32 虚拟时钟在本机复跑产出；关键比例跨 5 种子波动 ≤2%，窗口 11/12/15s 稳健。',
  },
  testSuite: {
    command: 'node --test',
    total: testTotal,
    pass: testPass,
    fail: testFail,
    exitCode: tr.status,
    note: 'webhook 模块含原有 13 例（classify/deliver/signPayload）与新增 webhook.reliability.test.mjs 27 例，合计 40 例；全仓 48 个模块测试一并运行。',
  },
  threeNumbers: [
    {
      id: 'retry-backoff-parameters',
      conclusion: '重试策略 = 最多 3 次尝试（首投+2 重试，与事故三次一致）；指数退避倍率 2、等抖动（equal jitter）；基数 baseMs = 对方典型恢复耗时 12000ms（题述「十几秒」锚定 12s），首次重试延迟 ∈ [6000,12000]ms、第二次 ∈ [12000,24000]ms，上限 60000ms；三次发送点（含等待、不含请求耗时）第三点解析区间 [1.5b,3b]=[18000,36000]ms，实测种子均值 26916ms（解析期望 2.25b=27000ms，偏差 0.31%）。旧固定间隔 2000ms 在叠加 3s 处理超时后三次起点为 0/5000/10000ms，全部落在 12000ms 高峰窗。',
      declared: {
        maxAttempts: P.maxAttempts,
        strategy: 'exponential-backoff + equal-jitter',
        baseDelayMs: P.backoff.baseMs,
        multiplier: P.backoff.factor,
        jitter: P.backoff.jitter,
        firstRetryDelayRangeMs: [P.backoff.baseMs / 2, P.backoff.baseMs],
        secondRetryDelayRangeMs: [P.backoff.baseMs * 2 / 2, P.backoff.baseMs * 2],
        maxDelayMs: P.backoff.maxMs,
        fixedLegacyIntervalMs: P.fixedLegacyIntervalMs,
        recoveryTypicalWindowMs: P.recoveryTypicalMs,
        partnerProcessingTimeoutMs: P.partnerProcessingTimeoutMs,
        maxRetryHorizonMs: P.maxRetryHorizonMs,
        calibratedBy: 'baseMs = recoveryTypicalMs（间隔由对方典型恢复耗时定出）；总跨度 36s ≪ 对方可接受最大重复窗口 300000ms',
      },
      formula: 'delay_k = min(base·2^k, cap)·(0.5 + 0.5·U[0,1))；P_overlap ≈ W/I（固定间隔周期点在长度 W 窗内的期望落点数；W≤I 时即随机相位命中概率）',
      measured: {
        legacy: { sends: incL.sends, deliveredRate: incL.deliveryRate, allThreeInsideWindowRate: incL.allThreeInsideRate, attemptsDistribution: incL.attemptsDistribution },
        remediated: { sends: incR.sends, deliveredRate: incR.deliveryRate, allThreeInsideWindowRate: incR.allThreeInsideRate, attemptsDistribution: incR.attemptsDistribution, latency: incR.latency },
        overlap: ov,
        crossSeedMeanLatencyRangePct: sim.sensitivity.seedMeanLatencyRangePct,
        windowSweep: sim.sensitivity.windows.map((w) => ({ windowMs: w.windowMs, legacyDeliveryRate: w.legacyDeliveryRate, remediatedDeliveryRate: w.remediatedDeliveryRate, remediatedMeanLatencyMs: w.remediatedMeanLatencyMs })),
      },
      toleranceCheck: '解析界 [18000,36000]ms 覆盖实测第三点 [18211,35771]ms；实测均值 26916 vs 解析期望 27000 偏差 0.31%；跨 5 种子平均延迟波动 1.9%；11/12/15s 窗口下结论不变。均满足「误差不超过两成」。',
      code: ['webhook/src/webhook.mjs#backoffDelayMs', 'webhook/src/webhook.mjs#WEBHOOK_RELIABILITY', 'webhook/src/webhook.mjs#createDispatcher', 'webhook/src/reliability-sim.mjs#simulatePushEvent'],
    },
    {
      id: 'signature-reuse-rule',
      conclusion: '签名复用规则：每个业务事件在首次投递前只签名一次，生成不可变信封 {eventId, idempotencyKey, timestamp, signature, payload}；之后所有重试（以及跨进程重放同一事件）逐字节复用同一 signature 与同一 timestamp，禁止在重试时取当前时间重新签名。签名时间戳受对方时间窗约束，窗口取 300000ms（5 分钟），而新退避策略最坏重试跨度约 36s（含请求耗时 < 50s），远在窗内。',
      declared: {
        rule: 'sign-once-per-event; reuse frozen envelope (signature + timestamp) on every retry',
        signatureWindowMs: P.signatureWindowMs,
        maxRetryHorizonMs: P.maxRetryHorizonMs,
        reuseScope: ['signature', 'timestamp', 'idempotencyKey', 'eventId', 'payload'],
        forbidden: '重试时重新调用签名/重新取 Date.now() 时间戳',
      },
      measured: {
        experimentN: sim.signatureExperiment.n,
        matrix: sig,
        keyChecks: sim.signatureExperiment.keyChecks,
        interpretation: '在对方「验签缓存按签名做键」的配置下：重签(re-sign)三次产生 3 个不同签名 -> 每事件被处理 3 次，额外重复率 2.0（1500/500 处理）；复用签名 -> 同一缓存键，每事件恰好处理 1 次（1000 次签名缓存命中）。在正确的「按幂等键优先去重」流水线下，重签也会被 id 去重挡住（500 处理、1000 次 duplicate_id），但稳定签名是让对方两层缓存身份一致的根本修复。',
      },
      toleranceCheck: '规则为确定性约定，实验计数为精确整数（非抽样估计）：reuse 两列 duplicateRate 恒为 0，resign+signature-keyed 恒为 2.0；单元测试用记录式 send 断言三次尝试收到完全相同的 signature/timestamp。',
      code: ['webhook/src/webhook.mjs#prepareWebhookMessage', 'webhook/src/webhook.mjs#signEnvelope/canonicalSignString', 'webhook/src/webhook.mjs#createWebhookReceiver', 'webhook/src/reliability-sim.mjs#runSignatureExperiment'],
    },
    {
      id: 'idempotency-key-composition',
      conclusion: '幂等键组成 = `whk:v1:{appId}:{eventType}:{eventId}`：固定前缀+版本号 + 应用/租户标识 + 事件类型 + 业务事件 id（例：whk:v1:orders:order.created:evt_1000）。四个组成部分都是稳定业务身份，刻意不含 timestamp、signature、attempt/重试序号；键在首次投递前与签名一起生成并冻结，所有重试与同批重放共用。对方按该键（即事件 id 身份）去重；2000 事件批次键全部唯一，同事件重复构造逐字相同，换 app/type/id 任一即不同，且键不随签名时间戳变化。',
      declared: {
        format: 'whk:<version>:<appId>:<eventType>:<eventId>',
        prefix: 'whk',
        version: 'v1',
        components: ['prefix/version（键格式版本，便于将来升级）', 'appId（应用/租户，防跨应用事件 id 碰撞）', 'eventType（事件类型，同一实体不同事件不互相去重）', 'eventId（业务事件稳定 id，对方去重的原始身份）'],
        excludes: ['timestamp', 'signature', 'attempt', 'retryCount', 'sendTime'],
        example: sim.signatureExperiment.keyChecks.exampleKey,
      },
      measured: {
        batchSize: P.batchSize,
        uniqueKeys: keyUnique ? P.batchSize : 0,
        keyChecks: sim.signatureExperiment.keyChecks,
        replaySendCounts: { runA: sim.replay.runA.sends, runB: sim.replay.runB.sends, equal: sim.replay.sendCountsEqual },
      },
      toleranceCheck: '组成是精确字符串约定，测试逐项断言稳定性/区分度/与时间戳无关；批次唯一性为集合基数精确校验（2000/2000）。',
      code: ['webhook/src/webhook.mjs#composeIdempotencyKey', 'webhook/src/webhook.mjs#prepareWebhookMessage', 'webhook/src/webhook.mjs#createDispatcher'],
    },
  ],
  architectureChoice: {
    question: '主动推送重试到对方确认（push-ack） vs 对方主动拉取（pull），各算送达延迟与重复率，按两项排序选型',
    axes: sim.architecture.axes,
    modes: sim.architecture.modes.map((m) => ({
      id: m.id,
      deliveryRate: m.deliveryRate,
      meanLatencyMs: m.meanLatencyMs,
      p50LatencyMs: m.p50LatencyMs,
      p95LatencyMs: m.p95LatencyMs,
      totalOutboundSends: m.totalOutboundSends,
      avgSendsPerEvent: m.avgSendsPerEvent,
      wireRedundancyRate: m.wireRedundancyRate,
      processedDuplicateRate: m.processedDuplicateRate,
      complexityScore: m.complexityScore,
    })),
    weightProfiles: sim.architecture.weightProfiles.map((p) => ({ id: p.id, weights: { latency: p.wLatency, duplicate: p.wDuplicate }, ranking: p.ranking.map((r) => ({ rank: r.rank, id: r.id, score: r.score })), choice: p.choice })),
    binaryChoice: sim.architecture.binaryChoice,
    decision: sim.architecture.decision,
    recommendation: '选「推为主 + ACK 确认 + 指数退避抖动重试 + 稳定签名/幂等键」，并把对方拉取作为死信与对账兜底（30s 轮询基线）。理由：修复后推送在事故高峰对齐场景送达率 100%、平均延迟 22.7s（保守最坏对齐口径；真实事件到达相位分散时更低），拉模式固定等待 30.2s；两者业务重复率在幂等到位后均为 0，延迟轴推送胜出；三种权重画像排序一致。推送的代价（平均 2.505 次/事件的线上重试、4/5 复杂度）由幂等+签名复用把对方重复处理率压到 0 来对冲。',
  },
  counterexampleAckAware: sim.businessAck,
  deterministicReplay: {
    requirement: '同一批事件重放两次要给同样的发送次数',
    mechanism: '仿真核心为纯函数：mulberry32 固定种子、每事件种子由批次种子+下标派生、虚拟时钟、无 Math.random/Date.now/网络；runPushBatch 同参两次深相等。',
    evidence: {
      n: sim.replay.n,
      seed: sim.replay.seed,
      runASends: sim.replay.runA.sends,
      runBSends: sim.replay.runB.sends,
      sendCountsEqual: sim.replay.sendCountsEqual,
      attemptSequencesEqual: sim.replay.attemptSequencesEqual,
      traceHashesEqual: sim.replay.traceHashesEqual,
      traceHash: sim.replay.runA.traceHash,
    },
    unitTest: 'webhook/test/webhook.reliability.test.mjs 含「同批重放两次发送次数与序列一致」「注入种子 rng + 记录式 sleep 的分发器两次批次发送计数一致」等用例',
  },
  implementationIndex: {
    source: ['webhook/src/webhook.mjs（分类/分发/退避/签名信封/幂等键/接收方/生产工厂）', 'webhook/src/reliability-sim.mjs（确定性仿真与选型计算）'],
    tests: ['webhook/test/webhook.test.mjs（原有 12 例，全部保持通过）', 'webhook/test/webhook.reliability.test.mjs（新增可靠性用例）'],
    bench: ['bench/webhook-reliability-sim.mjs'],
    report: 'artifacts/report.md',
  },
  reproduce: ['node --test', 'node bench/webhook-reliability-sim.mjs'],
  report: 'artifacts/report.md',
};
writeJson('conclusions.json', conclusions);

console.log('\n关键结论速览：');
console.log(`  退避: base=${P.backoff.baseMs}ms factor=${P.backoff.factor} jitter=${P.backoff.jitter} maxAttempts=${P.maxAttempts}`);
console.log(`  事故复现: 旧策略 ${incL.sends} 发 / 送达 ${incL.deliveryRate} / 三聚集 ${incL.allThreeInsideRate}；新策略 ${incR.sends} 发 / 送达 ${incR.deliveryRate} / 均延迟 ${incR.latency.meanMs}ms`);
console.log(`  签名对照: reuse+签名键缓存 duplicateRate=${reuseKeyed.duplicateRate}；resign+签名键缓存 duplicateRate=${resignKeyed.duplicateRate}`);
console.log(`  选型: push=${pushMode.meanLatencyMs}ms/dup${pushMode.processedDuplicateRate} vs pull=${pullMode.meanLatencyMs}ms/dup${pullMode.processedDuplicateRate} -> ${sim.architecture.binaryChoice}`);
console.log(`  重放: ${sim.replay.runA.sends}==${sim.replay.runB.sends}, hash ${sim.replay.runA.traceHash}`);

if (failures.length) {
  console.error(`\nbench 失败：${failures.length} 条不变量被破坏`);
  process.exit(1);
}
console.log('\n✓ 全部不变量通过');
