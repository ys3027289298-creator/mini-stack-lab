
// 余额：可用、冻结、流水、一致性
export function available(account) {
  return { value: Math.max(0, (account.total ?? 0) - (account.frozen ?? 0)) };
}

// 冻结：下单要冻结，冻结不能超过可用
export function freeze(account, amount) {
  if (amount <= 0) return { ok: false, reason: "bad_amount" };
  if (available(account).value < amount) return { ok: false, reason: "not_enough" };
  return { ok: true, account: { ...account, frozen: (account.frozen ?? 0) + amount } };
}

// 解冻：支付成功转扣减，失败只解冻
export function settle(account, amount, paid) {
  const frozen = Math.max(0, (account.frozen ?? 0) - amount);
  if (!paid) return { account: { ...account, frozen } };
  return { account: { ...account, frozen, total: Math.max(0, (account.total ?? 0) - amount) } };
}

// 一致：总额减冻结减已用应当等于流水累计
export function consistent(account, flowSum) {
  return { ok: (account.total ?? 0) === flowSum, diff: (account.total ?? 0) - flowSum };
}
