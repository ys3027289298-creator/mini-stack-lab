
// 钱包：三个余额、统一释放、带符号流水、存储层约束、对账
//
// 恒等式（每一时刻都成立）：
//   available = total - frozen
//   total     = total 桶所有流水的代数和（入账 +，扣减 -）
//   frozen    = frozen 桶所有流水的代数和（冻结 +，解冻/结算 -）
function nonNegative(v) { return v.available >= 0 && v.frozen >= 0 && v.total >= 0; }

export function createWallet({ now = () => Date.now() } = {}) {
  let available = 0, frozen = 0;
  const log = [];
  const holds = new Map(); // 订单号 -> { amount, state }

  const total = () => available + frozen;

  // 存储层约束：一次写入要么整笔提交，要么整笔不动。
  // 判据是提交后的三个值都不小于零；不满足就回滚，禁止 max(0, ...) 式的静默截断。
  function commit(next, records) {
    const after = {
      available: next.available,
      frozen: next.frozen,
      total: next.available + next.frozen,
    };
    if (!nonNegative(after)) return { ok: false, reason: 'negative_balance' };
    available = after.available;
    frozen = after.frozen;
    for (const r of records) log.push({ at: now(), ...r, balance: available });
    return { ok: true, available, frozen, total: total() };
  }

  // 下单冻结：按订单号记下冻结额，后续释放才有依据
  function hold(orderId, amount) {
    if (!(amount > 0)) return { ok: false, reason: 'bad_amount' };
    const prev = holds.get(orderId);
    if (prev) {
      return prev.amount === amount
        ? { ok: true, replay: true, available, frozen, total: total() }
        : { ok: false, reason: 'order_conflict' };
    }
    if (available < amount) return { ok: false, reason: 'insufficient', available };
    const r = commit(
      { available: available - amount, frozen: frozen + amount },
      [{ kind: 'freeze', bucket: 'frozen', amount: +amount, orderId }],
    );
    if (!r.ok) return r;
    holds.set(orderId, { amount, state: null });
    return { ...r, replay: false };
  }

  // 释放：唯一入口，入参只有订单号与成败。
  // ok = true  结算（支付成功）：冻结额直接扣掉，总额随之减少；
  // ok = false 解冻（支付失败 / 订单超时 / 退款）：冻结额回到可用。
  // 同一种处理重放两次只能生效一次，重复调用返回与首次相同的余额；
  // 成败相反的回调视为冲突，整笔不动，冻结不会被减第二次。
  function release(orderId, ok) {
    const h = holds.get(orderId);
    if (!h) return { ok: false, reason: 'unknown_order' };
    if (h.state !== null) {
      if (h.state === ok) {
        return { ok: true, replay: true, available, frozen, total: total() };
      }
      return { ok: false, reason: 'conflict', settled: h.state };
    }
    const amount = h.amount;
    const next = ok
      ? { available, frozen: frozen - amount }
      : { available: available + amount, frozen: frozen - amount };
    const records = [{ kind: ok ? 'settle' : 'unfreeze', bucket: 'frozen', amount: -amount, orderId }];
    if (ok) records.push({ kind: 'settle', bucket: 'total', amount: -amount, orderId });
    const r = commit(next, records);
    if (!r.ok) {
      // 冻结已被别的回调动过：本次释放作废，但订单保持未释放，可再试；
      // 同一订单只会被同一条路径释放一次，冻结不会被减第二次
      return r;
    }
    h.state = ok;
    return { ...r, replay: false };
  }

  return {
    // 展示固定顺序：可用在前，冻结其次，总额最后。前端三个数要同时出现
    get balance() { return { available, frozen, total: total() }; },
    view() { return { available, frozen, total: total() }; },
    display() {
      return [
        { key: 'available', label: '可用', value: available },
        { key: 'frozen', label: '冻结', value: frozen },
        { key: 'total', label: '总额', value: total() },
      ];
    },

    hold,
    release,

    // 入账：记一条正向流水，可用增加
    credit(amount, ref) {
      if (!(amount > 0)) return { ok: false, reason: 'bad_amount' };
      return commit(
        { available: available + amount, frozen },
        [{ kind: 'credit', bucket: 'total', amount: +amount, ref }],
      );
    },
    // 冻结：从可用挪到冻结，总额不变
    freeze(amount, ref) {
      if (!(amount > 0)) return { ok: false, reason: 'bad_amount' };
      if (available < amount) return { ok: false, reason: 'insufficient', available };
      return commit(
        { available: available - amount, frozen: frozen + amount },
        [{ kind: 'freeze', bucket: 'frozen', amount: +amount, ref }],
      );
    },
    // 解冻：冻结的回可用
    unfreeze(amount, ref) {
      if (!(amount > 0)) return { ok: false, reason: 'bad_amount' };
      if (frozen < amount) return { ok: false, reason: 'insufficient_frozen', frozen };
      return commit(
        { available: available + amount, frozen: frozen - amount },
        [{ kind: 'unfreeze', bucket: 'frozen', amount: -amount, ref }],
      );
    },
    // 结算：冻结的直接扣掉，不回可用
    settle(amount, ref) {
      if (!(amount > 0)) return { ok: false, reason: 'bad_amount' };
      if (frozen < amount) return { ok: false, reason: 'insufficient_frozen', frozen };
      return commit(
        { available, frozen: frozen - amount },
        [
          { kind: 'settle', bucket: 'frozen', amount: -amount, ref },
          { kind: 'settle', bucket: 'total', amount: -amount, ref },
        ],
      );
    },
    // 幂等：同一个外部单号只处理一次
    applyOnce(ref, fn) {
      if (log.some((l) => l.ref === ref)) return { ok: true, replay: true };
      return fn();
    },
    history() { return [...log]; },

    // 对账：总额与冻结分别等于各自桶里全部流水的代数和（负数要参与求和）
    reconcile() {
      const sum = (bucket) => log.filter((l) => l.bucket === bucket).reduce((a, l) => a + l.amount, 0);
      const totalFlows = sum('total');
      const frozenFlows = sum('frozen');
      const actualTotal = total();
      return {
        ok: Math.abs(totalFlows - actualTotal) < 0.005 && Math.abs(frozenFlows - frozen) < 0.005,
        total: { flows: totalFlows, actual: actualTotal, diff: actualTotal - totalFlows },
        frozen: { flows: frozenFlows, actual: frozen, diff: frozen - frozenFlows },
      };
    },
  };
}

// 数值对账：两边算出来的总额差在容差内算平（保留原接口）
export function reconcile(expected, actual) {
  const diff = actual - expected;
  return { ok: Math.abs(diff) < 0.005, diff, expected, actual };
}
