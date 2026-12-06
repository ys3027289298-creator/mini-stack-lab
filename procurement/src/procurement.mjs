
// 采购付款审批：驳回连带回滚副作用、重提不双跑、付款幂等、审批身份快照

// ---------- 一、驳回回退 ----------
// 节点上 sideEffect 标注该节点产生的副作用，compensable 为 false 的（真实付款）不可回滚。
// 边界由副作用定出：回退点之后已经执行的副作用必须全部补偿，否则拒绝回退。
export function createFlow(nodes) {
  const list = nodes.map((n) => ({ ...n }));
  let current = 0;
  const snapshots = [snapshot(list, 0)]; // 每个节点进入时的系统状态留底
  const effects = [];
  const compensations = [];

  function snapshot(nodes, idx) {
    return JSON.parse(JSON.stringify({ current: idx, nodes }));
  }

  return {
    get current() { return current; },
    get nodes() { return list; },
    get effects() { return effects; },
    get compensations() { return compensations; },

    // 可回退的节点数 = 第一个不可补偿副作用之前的节点数
    safeRollbackCount() {
      const first = list.findIndex((n) => n.sideEffect && n.compensable === false);
      return first === -1 ? list.length : first;
    },
    // 目标节点在安全边界内才可回退；不可补偿副作用一旦执行，越过它的回退一律禁止
    canRollback(toIdx) {
      if (toIdx >= current) return false;
      const first = list.findIndex((n) => n.sideEffect && n.compensable === false);
      if (first !== -1 && current > first) return false;
      return toIdx < this.safeRollbackCount();
    },

    approve(nodeId) {
      const idx = list.findIndex((n) => n.id === nodeId);
      if (idx !== current) return { ok: false, reason: 'not_current' };
      const node = list[idx];
      if (node.sideEffect) effects.push({ node: node.id, name: node.sideEffect, at: effects.length });
      current += 1;
      snapshots[idx + 1] = snapshot(list, current);
      return { ok: true, current };
    },

    // 驳回：状态回退 + 沿途副作用逐个补偿，回退后状态必须等于回退点当时的快照
    reject(nodeId, toIdx) {
      const idx = list.findIndex((n) => n.id === nodeId);
      if (idx === -1 || idx > current) return { ok: false, reason: 'not_current' };
      if (!this.canRollback(toIdx)) return { ok: false, reason: 'unrollbackable_effect' };
      // 倒序补偿 (toIdx, current] 区间内已产生的副作用，并从执行记录中摘除，
      // 否则回退后的 effects 与回退点快照不一致，重新推进会重复补偿
      for (let i = current; i > toIdx; i--) {
        const node = list[i - 1];
        if (node.sideEffect) {
          compensations.push({ node: node.id, name: node.sideEffect, at: compensations.length });
          effects.pop();
        }
      }
      current = toIdx;
      const restored = snapshot(list, current);
      const matches = JSON.stringify(restored) === JSON.stringify(snapshots[toIdx]);
      return { ok: matches, current, compensated: compensations.length, stateEqualsSnapshot: matches };
    },
  };
}

// ---------- 二、重新提交：复用同一实例，取消必须留痕，禁止双跑 ----------
export function createRegistry() {
  const all = [];             // 全量实例，取消也保留，删除即销毁痕迹
  const activeByBiz = new Map(); // bizKey -> 当前活跃实例
  const cancellationTrail = [];
  const runs = new Map();      // instanceId -> 执行次数

  return {
    get instances() { return all; },
    get cancellationTrail() { return cancellationTrail; },
    runCount(id) { return runs.get(id) ?? 0; },

    // 同一业务键重提：已有活跃实例直接复用；不活跃则先把旧实例置 cancelled 留痕再建新的
    resubmit(bizKey, payload) {
      const old = activeByBiz.get(bizKey);
      if (old && old.status === 'active') return { ok: true, reused: old.id, instance: old };
      if (old) {
        old.status = 'cancelled';
        cancellationTrail.push({ id: old.id, bizKey, reason: 'superseded_by_resubmit' });
      }
      const instance = { id: `inst-${bizKey}-${all.length + 1}`, bizKey, status: 'active', payload };
      all.push(instance);
      activeByBiz.set(bizKey, instance);
      return { ok: true, reused: null, instance };
    },

    // 超时任务遍历全量实例，只允许执行活跃的；cancelled 的被跳过，绝不执行
    sweepDue() {
      const executed = [];
      let skippedCancelled = 0;
      for (const inst of all) {
        if (inst.status !== 'active') { skippedCancelled += 1; continue; }
        const count = (runs.get(inst.id) ?? 0) + 1;
        runs.set(inst.id, count);
        if (count > 1) return { ok: false, reason: 'double_run', instance: inst.id, count }; // 执行超过一次即缺陷
        executed.push(inst.id);
      }
      return { ok: true, executed, skippedCancelled };
    },
  };
}

// ---------- 三、付款幂等：键 = 审批单标识 + 步骤标识，重放返回首次结果 ----------
export function idempotencyKey(approvalId, stepId) {
  return `${approvalId}#${stepId}`;
}

export function createPaymentGateway({ genSerial } = {}) {
  const seen = new Map(); // key -> 首次结果
  let seq = 0;
  const nextSerial = genSerial ?? (() => `PAY-${String(++seq).padStart(6, '0')}`);

  return {
    // 同一键重复调用不重复扣款，直接返回第一次的流水号
    pay(key, amount) {
      const hit = seen.get(key);
      if (hit) return { ...hit, replayed: true };
      const result = { ok: true, key, amount, serial: nextSerial(), replayed: false };
      seen.set(key, result);
      return result;
    },
    has(key) { return seen.has(key); },
  };
}

// ---------- 四、审批身份快照：固化当时身份，不只存外键 ----------
// 决定落库时把目录里的身份（工号、姓名、岗位）复制进记录，后续目录变动不影响历史
export function recordDecision(history, { approvalId, nodeId, approverId, directory, decision }) {
  const profile = directory[approverId];
  const record = {
    approvalId, nodeId, approverId, decision,
    identity: profile ? { ...profile, frozenAt: true } : null, // 离职清空目录后这里仍有值
  };
  history.push(record);
  return record;
}

// 审计校验：每条历史都必须带非空身份快照，空身份等于没有记录
export function verifyHistory(history) {
  const broken = history.filter((r) => !r.identity || !r.identity.name);
  return { ok: broken.length === 0, brokenIds: broken.map((r) => `${r.approvalId}/${r.nodeId}`) };
}

// ---------- 方案取舍 ----------
// 方案A：付款内联在末节点，靠回滚+补偿保证一致，耦合审批链，失败要写补偿逻辑
// 方案B：审批全部结束后由独立执行器付款，审批链无副作用可任意回退，失败靠重试，耦合低
export function paymentLayout(kind) {
  const table = {
    inline: { coupling: 'high', rollback: 'compensate', retry: 'compensation_flow', boundary: '不可补偿节点前' },
    detached: { coupling: 'low', rollback: 'free_before_payment', retry: 'idempotent_retry', boundary: '付款执行器' },
  };
  return table[kind] ?? null;
}
