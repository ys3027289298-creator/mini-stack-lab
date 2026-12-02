
// 审计日志（整改版）：
// 1. 必记字段含批准人/批准时间/批准依据，批准人从审批系统回查，禁止执行人自填
// 2. SHA-256 链式防篡改：本条哈希 = H(前一条哈希 + 本条内容)，只追加不可改
// 3. 独立写入：本地先落 outbox，业务事务回滚带不走日志；投递失败补偿重试，不阻塞业务
import { createHash } from 'node:crypto';

// 整改项一：必记字段。执行人与批准人是两个角色，批准三件套不可由执行人填写
export const REQUIRED_FIELDS = Object.freeze([
  'seq',          // 链内序号
  'at',           // 事件发生时间
  'actor',        // 执行人（谁执行的）
  'action',       // 操作类型
  'target',       // 操作对象
  'detail',       // 事件明细（读操作只放摘要）
  'approver',     // 批准人（审批系统回查）
  'approvedAt',   // 批准时间
  'approvalRef',  // 批准依据（审批单号/策略号）
  'prev',         // 前一条哈希
  'hash',         // 本条哈希
]);

// 读操作只记摘要，关键操作记全量；按「需要追溯的事件类型」决定粒度
const READ_ACTIONS = Object.freeze(['read', 'query', 'export', 'search', 'list', 'view']);
const GENESIS = '0'.repeat(64);

const sha256 = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

// 规范化序列化：键排序，保证同一条记录重放两次字节一致（确定性审计链的前提）
function canonical(obj) {
  if (obj === null || typeof obj !== 'object') return JSON.stringify(obj);
  if (Array.isArray(obj)) return `[${obj.map(canonical).join(',')}]`;
  return `{${Object.keys(obj).sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
    .join(',')}}`;
}

const freeze = (v) => {
  if (v && typeof v === 'object') {
    for (const k of Object.keys(v)) freeze(v[k]);
    return Object.freeze(v);
  }
  return v;
};

// 审批系统回查：只接受系统侧返回，不接受调用方自带的 approver
async function resolveApproval(approvalResolver, ev) {
  const snapshot = await approvalResolver({
    action: ev.action, target: ev.target, actor: ev.actor, approvalRef: ev.approvalRef,
  });
  if (!snapshot || typeof snapshot !== 'object') {
    throw new Error('approval_unavailable');
  }
  const { approver, approvedAt, approvalRef } = snapshot;
  if (!approver || !approvedAt || !approvalRef) {
    throw new Error('approval_fields_incomplete');
  }
  // 职责分离：批准人不能是执行人本人
  if (approver === ev.actor) throw new Error('self_approval_forbidden');
  return { approver, approvedAt, approvalRef };
}

// needsApproval: 哪些操作必须带批准链路，默认关键写操作都要
export function createAuditChain({
  now = () => Date.now(),
  approvalResolver,              // 审批系统回查函数（必填）
  needsApproval = (e) => !READ_ACTIONS.includes(String(e.action).split('.')[0]),
  deliver,                       // 向审计存储的独立投递；不给则只落本地 outbox
  maxAttempts = 5,
  retryDelay = (n) => 10 * 2 ** n,
} = {}) {
  const records = [];
  const outbox = [];             // 本地先落盘的独立写入点（实际部署为独立库/独立磁盘）
  const deadLetter = [];         // 补偿耗尽后的死信，等人工介入，不能静默丢
  let head = GENESIS;
  let mutex = Promise.resolve(); // 串行化：同一时刻只能有一条在封链，顺序即链序
  let seq = 0;

  // 重放工具：给定上一条哈希和一条规范化记录，重算本条哈希
  function seal(prev, body) {
    return sha256(prev + body);
  }

  async function append(ev) {
    // 关键路径上的校验在串行锁外先做，失败直接拒绝、不产生半条链
    if (!ev || !ev.actor || !ev.action || !ev.target) {
      throw new Error('missing_core_field');
    }
    const requireApproval = needsApproval(ev);
    if (requireApproval && typeof approvalResolver !== 'function') {
      throw new Error('approval_resolver_required');
    }
    let approval = null;
    if (requireApproval) approval = await resolveApproval(approvalResolver, ev);

    // 串行封链：await 链保证顺序与哈希链一致，乱序 resolve 也不会乱链
    const task = mutex.then(() => {
      seq += 1;
      const isRead = READ_ACTIONS.includes(String(ev.action).split('.')[0]);
      const data = {
        seq,
        at: now(),
        actor: ev.actor,
        action: ev.action,
        target: ev.target,
        // 读操作只记摘要：detail 降级为摘要字段，控制存储量
        detail: isRead ? summarize(ev.detail) : (ev.detail ?? null),
        approver: approval ? approval.approver : null,
        approvedAt: approval ? approval.approvedAt : null,
        approvalRef: approval ? approval.approvalRef : null,
      };
      const body = canonical(data);
      const prev = head;
      const hash = seal(prev, body);
      const record = freeze({ seq, body, prev, hash });
      records.push(record);
      head = hash;
      // 独立写入：outbox 与业务库不同库不同事务，业务回滚带不走这条
      outbox.push(record);
      if (deliver) scheduleDelivery(record);
      return record;
    });
    mutex = task.catch(() => {});
    return task;
  }

  // 写失败不阻塞业务：后台指数退避补偿，重试用同一条不可变记录，链不受影响
  function scheduleDelivery(record) {
    let attempt = 0;
    const attemptDelivery = async () => {
      try {
        await deliver(record);
        removeFromOutbox(record.seq);
      } catch (err) {
        attempt += 1;
        if (attempt >= maxAttempts) {
          deadLetter.push(freeze({ record, lastError: String(err && err.message || err), attempts: attempt }));
          removeFromOutbox(record.seq);
          return;
        }
        setTimeout(attemptDelivery, retryDelay(attempt)).unref?.();
      }
    };
    // 不 await：append 在 outbox 落定后即返回，投递在业务请求之外完成
    setTimeout(attemptDelivery, 0).unref?.();
  }
  const removeFromOutbox = (s) => {
    const i = outbox.findIndex((r) => r.seq === s);
    if (i >= 0) outbox.splice(i, 1);
  };

  // 从头重算：第一个对不上的位置就是篡改点；链外锚点（定期外存 head）可查出「整条重算」式造假
  function verify(entries = records) {
    let prev = GENESIS;
    for (const e of entries) {
      if (e.prev !== prev) return { ok: false, at: e.seq, reason: 'prev_mismatch' };
      const want = seal(prev, e.body);
      if (e.hash !== want) return { ok: false, at: e.seq, reason: 'hash_mismatch' };
      prev = e.hash;
    }
    return { ok: true, count: entries.length, head: prev };
  }

  return {
    append,
    verify,
    // 同一批操作重放两次：从创世哈希起对同样的 body 序列重新封链，必须得到同样的链
    replay(entries) {
      let prev = GENESIS;
      const rebuilt = entries.map((e) => {
        const hash = seal(prev, e.body);
        const r = freeze({ seq: JSON.parse(e.body).seq, body: e.body, prev, hash });
        prev = hash;
        return r;
      });
      return { records: rebuilt, head: prev, verify: () => verify(rebuilt) };
    },
    // 校验频率由「审计要求的可发现时限」推出：要求越快发现，查得越勤
    // 上限取时限的一半（间隔内最多再积累一个周期的数据），再夹到 [1min, 24h]
    get pending() { return outbox.length; },
    get deadLetter() { return deadLetter.slice(); },
    get head() { return head; },
    get records() { return records.slice(); },
    async drained() { while (outbox.length) await new Promise((r) => setTimeout(r, 5)); },
  };
}

// 读操作摘要：只留可追溯的骨架，不记全量载荷
function summarize(detail) {
  if (!detail || typeof detail !== 'object') return detail ?? null;
  const keys = Object.keys(detail);
  return { _summary: true, fields: keys.slice(0, 10), fieldCount: keys.length };
}

// 整改项二配套：可发现时限 -> 校验周期。discoveryWindowMs 为合规要求的最长发现时间
export function verificationInterval(discoveryWindowMs, { minMs = 60_000, maxMs = 86_400_000 } = {}) {
  const half = Math.floor(discoveryWindowMs / 2);
  return Math.min(maxMs, Math.max(minMs, half));
}

// 周期性校验器：到点从头重算，失败回调给出第一个对不上的篡改点
export function startVerifier(chain, intervalMs, onResult) {
  const timer = setInterval(() => {
    onResult(chain.verify());
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
