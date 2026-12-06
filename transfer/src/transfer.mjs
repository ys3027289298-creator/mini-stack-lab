
// 跨库转账：两边的写入结果必须相等，也就是同成同败
// 同一库内可以用事务；跨库靠「先记中间状态 → 分步写 → 失败补偿」
// 两阶段提交也能做到，但会长时间持锁、性能差，这里选中间状态加补偿

// 终态：中间状态只在 pending，离开 pending 之后不再改
// 补偿任务和正常流程可能同时到达，幂等的依据就是「是否已经是终态」
export const TERMINAL = new Set(['done', 'reverted']);

// 去重键：用户标识 + 一次操作的唯一号
// 唯一号必须客户端生成；服务端生成的话两次请求拿到两个号，去重直接失效
export function requestKey({ userId, opId } = {}) {
  if (!userId || !opId) return null;
  return `${userId}:${opId}`;
}

// 补偿扫描间隔由「用户能接受的到账延迟」定
// 记录在两次扫描之间才变脏，最坏要等 2 个间隔才被扫到，所以间隔取 A/2
export function scanIntervalFor(acceptableDelayMs) {
  if (!(acceptableDelayMs > 0)) throw new RangeError('acceptableDelayMs');
  return Math.floor(acceptableDelayMs / 2);
}

// 单个库里的账户。跨库场景下每个账户各自落在自己的库里
export function createAccount({ id, balance = 0, fault = () => null } = {}) {
  const applied = new Set();
  const log = [];
  const slot = (op, root, undo) => `${op}|${root}|${undo ? 'undo' : 'main'}`;
  return {
    id,
    get balance() { return balance; },
    // 每个写入按 (op, ref) 去重：重放一次不会二次动钱
    // 返回失败不代表没落账（超时时结果未知），调用方必须回查 has()
    apply({ op, root, amount, undo = false }) {
      if (!(amount > 0)) return { ok: false, reason: 'bad_amount' };
      if (op !== 'debit' && op !== 'credit') return { ok: false, reason: 'bad_op' };
      const ref = undo ? `${root}:undo` : root;
      if (applied.has(slot(op, root, undo))) return { ok: true, replay: true, balance };
      // 故障注入：模拟某次写入超时/失败
      const bad = fault({ op, root, amount, undo });
      if (bad) return { ok: false, reason: bad };
      if (op === 'debit' && balance < amount) return { ok: false, reason: 'insufficient' };
      balance += op === 'credit' ? amount : -amount;
      applied.add(slot(op, root, undo));
      log.push({ root, ref, op, amount, undo, at: log.length });
      return { ok: true, balance };
    },
    // 查账用这个，不能只看 apply 的返回值
    has(root, op, undo = false) {
      return applied.has(slot(op, root, undo));
    },
    lookup(root, undo = false) {
      return log.filter((e) => e.root === root && e.undo === undo);
    },
    ledger() { return [...log]; },
  };
}

export function createTransferBook({
  now = () => Date.now(),
  acceptableDelayMs = 120000,
  intervalMs = scanIntervalFor(acceptableDelayMs),
} = {}) {
  const records = new Map();
  const accounts = new Map();

  function remember(acct) {
    if (acct?.id) accounts.set(acct.id, acct);
  }

  function result(rec, replay = false) {
    return {
      ok: rec.state === 'done',
      state: rec.state,
      key: rec.key,
      amount: rec.amount,
      replay,
      ...(rec.lastReason ? { reason: rec.lastReason } : {}),
    };
  }

  function pending(rec, reason) {
    rec.lastReason = reason;
    rec.updatedAt = now();
    return { ok: false, pending: true, state: rec.state, key: rec.key, amount: rec.amount, reason };
  }

  // 对账式收尾：以两个库的实际记账为准，而不是相信 apply 的返回值
  // 超时可能已经落账，只看返回值就会回滚错边
  function settle(rec) {
    if (TERMINAL.has(rec.state)) return result(rec, true);
    const from = accounts.get(rec.fromId);
    const to = accounts.get(rec.toId);
    if (!from || !to) return pending(rec, 'store_unavailable');

    rec.attempts += 1;
    const payerDebited = from.has(rec.key, 'debit');
    const payeeCredited = to.has(rec.key, 'credit');

    // 两边都落了账：同成
    if (payerDebited && payeeCredited) {
      rec.state = 'done';
      rec.lastReason = null;
      rec.updatedAt = now();
      return result(rec);
    }

    // 只有付款方扣了：回滚付款方；回滚也可能失败，失败就留给补偿任务
    if (payerDebited && !payeeCredited) {
      if (!from.has(rec.key, 'credit', true)) {
        const rb = from.apply({ op: 'credit', root: rec.key, amount: rec.amount, undo: true });
        // 回滚的返回值同样不可信，回查一次
        if (!from.has(rec.key, 'credit', true)) {
          return pending(rec, rb.reason ?? 'compensation_failed');
        }
      }
      rec.state = 'reverted';
      rec.lastReason = rec.lastReason ?? 'credit_failed';
      rec.updatedAt = now();
      return result(rec);
    }

    // 只有收款方加了：回滚收款方
    if (!payerDebited && payeeCredited) {
      if (!to.has(rec.key, 'debit', true)) {
        const rb = to.apply({ op: 'debit', root: rec.key, amount: rec.amount, undo: true });
        if (!to.has(rec.key, 'debit', true)) {
          return pending(rec, rb.reason ?? 'compensation_failed');
        }
      }
      rec.state = 'reverted';
      rec.lastReason = rec.lastReason ?? 'debit_failed';
      rec.updatedAt = now();
      return result(rec);
    }

    // 两边都没落账：同败
    rec.state = 'reverted';
    rec.lastReason = rec.lastReason ?? 'nothing_applied';
    rec.updatedAt = now();
    return result(rec);
  }

  function execute(rec) {
    const from = accounts.get(rec.fromId);
    const to = accounts.get(rec.toId);
    const d = from.apply({ op: 'debit', root: rec.key, amount: rec.amount });
    // 付款方返回失败也不能假定没扣：先只尝试加，最终由 settle 按实际记账收尾
    if (d.ok) {
      to.apply({ op: 'credit', root: rec.key, amount: rec.amount });
    }
    if (!d.ok) rec.lastReason = d.reason;
    return settle(rec);
  }

  return {
    // 转账入口：同一个 key 重放返回同一个到账结果，不二次动钱
    transfer({ userId, opId, amount, from, to }) {
      if (!userId) return { ok: false, reason: 'missing_user' };
      if (!opId) return { ok: false, reason: 'missing_op_id' };
      if (!(amount > 0)) return { ok: false, reason: 'bad_amount' };
      if (!from?.id || !to?.id || from.id === to.id) return { ok: false, reason: 'bad_account' };
      remember(from); remember(to);

      const key = requestKey({ userId, opId });
      const seen = records.get(key);
      if (seen) {
        // 已到终态：原样返回，这就是「同一笔重放两次给同样结果」
        if (TERMINAL.has(seen.state)) return result(seen, true);
        // 还在中间状态：不重复走一遍流程，等补偿任务收尾
        return { ok: false, reason: 'in_flight', state: seen.state, key };
      }

      // 先写中间状态，再动两边的钱
      const rec = {
        key,
        userId,
        opId,
        amount: Number(amount),
        fromId: from.id,
        toId: to.id,
        state: 'pending',
        createdAt: now(),
        updatedAt: now(),
        attempts: 0,
        lastReason: null,
      };
      records.set(key, rec);
      return execute(rec);
    },

    // 补偿任务：扫描中间状态，按实际记账把每一笔推到终态
    // 可以反复跑，可以和正常流程同时跑，依据是终态检查
    sweep({ force = false, interval = intervalMs } = {}) {
      const actions = [];
      for (const rec of records.values()) {
        if (TERMINAL.has(rec.state)) continue;
        if (!force && now() - rec.createdAt < interval) continue;
        const r = settle(rec);
        actions.push({
          key: rec.key,
          state: rec.state,
          pending: !!r.pending,
          attempts: rec.attempts,
          ...(r.pending ? { reason: r.reason } : {}),
        });
      }
      return { at: now(), interval, actions };
    },

    status(key) {
      const rec = records.get(key);
      if (!rec) return null;
      return { ...rec, terminal: TERMINAL.has(rec.state) };
    },
    get pendingCount() {
      let n = 0;
      for (const r of records.values()) if (!TERMINAL.has(r.state)) n++;
      return n;
    },
    get size() { return records.size; },
  };
}

// 对账：必须逐笔比
// 只比总额时，两边各有一笔方向相反的单边账会互相抵消，查不出来
// 这里按每笔转账的净额比：付款方净流出应等于收款方净流入
export function reconcileTransfers(payerEntries, payeeEntries, { toleranceCents = 0 } = {}) {
  const netOf = (entries, positiveOp) => {
    const m = new Map();
    for (const e of entries) {
      const cents = Math.round(e.amount * 100) * (e.op === positiveOp ? 1 : -1);
      m.set(e.root, (m.get(e.root) ?? 0) + cents);
    }
    return m;
  };
  const payer = netOf(payerEntries, 'debit');
  const payee = netOf(payeeEntries, 'credit');
  const diffs = [];
  for (const key of new Set([...payer.keys(), ...payee.keys()])) {
    const a = payer.get(key) ?? 0;
    const b = payee.get(key) ?? 0;
    if (Math.abs(a - b) <= toleranceCents) continue;
    let type = 'amount';
    if (a > 0 && b === 0) type = 'missing_credit';
    if (a === 0 && b > 0) type = 'missing_debit';
    if (a < 0 && b === 0) type = 'extra_credit';
    if (a === 0 && b < 0) type = 'extra_debit';
    diffs.push({ key, type, payerCents: a, payeeCents: b });
  }
  return diffs;
}
