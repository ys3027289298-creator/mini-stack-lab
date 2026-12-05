
// 钱包：可用与冻结、入账出账、并发安全、对账
export function createWallet({ now = () => Date.now() } = {}) {
  let available = 0, frozen = 0;
  const log = [];
  return {
    get balance() { return { available, frozen, total: available + frozen }; },
    // 入账：先记流水再改余额，两步顺序反了会丢账
    credit(amount, ref) {
      if (!(amount > 0)) return { ok: false, reason: 'bad_amount' };
      log.push({ at: now(), type: 'credit', amount, ref, balance: available + amount });
      available += amount;
      return { ok: true, available };
    },
    // 冻结：从可用挪到冻结，总额不变
    freeze(amount, ref) {
      if (!(amount > 0)) return { ok: false, reason: 'bad_amount' };
      if (available < amount) return { ok: false, reason: 'insufficient', available };
      available -= amount; frozen += amount;
      log.push({ at: now(), type: 'freeze', amount, ref, balance: available });
      return { ok: true, available, frozen };
    },
    // 解冻：冻结的回可用
    unfreeze(amount, ref) {
      if (!(amount > 0)) return { ok: false, reason: 'bad_amount' };
      if (frozen < amount) return { ok: false, reason: 'insufficient_frozen', frozen };
      frozen -= amount; available += amount;
      log.push({ at: now(), type: 'unfreeze', amount, ref, balance: available });
      return { ok: true, available, frozen };
    },
    // 结算：冻结的直接扣掉，不回可用
    settle(amount, ref) {
      if (!(amount > 0)) return { ok: false, reason: 'bad_amount' };
      if (frozen < amount) return { ok: false, reason: 'insufficient_frozen', frozen };
      frozen -= amount;
      log.push({ at: now(), type: 'settle', amount, ref, balance: available });
      return { ok: true, available, frozen };
    },
    // 幂等：同一个外部单号只处理一次
    applyOnce(ref, fn) {
      if (log.some((l) => l.ref === ref)) return { ok: true, replay: true };
      return fn();
    },
    history() { return [...log]; },
  };
}

// 对账：流水累加的结果必须等于当前余额，不等就说明中间出过错
export function reconcile(expected, actual) {
  const diff = actual - expected;
  return { ok: Math.abs(diff) < 0.005, diff, expected, actual };
}
