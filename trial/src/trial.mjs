
// 试用：时长计算、转正、延长、取消
export function endsAt(startedAt, { days = 14 } = {}) {
  return startedAt + days * 86400000;
}

// 转正：试用期内转正按天折算首期，不是按整期
export function convert(trial, now, cycle) {
  const left = Math.max(0, trial.endsAt - now);
  const total = Math.max(1, trial.endsAt - trial.startedAt);
  return { chargeNow: left > 0, creditDays: Math.ceil(left / 86400000), ratio: left / total };
}

// 延长：同一账号只能延长一次，否则会被当成长期免费
export function extend(trial, days, { maxExtensions = 1 } = {}) {
  const used = trial.extensions ?? 0;
  if (used >= maxExtensions) return { ok: false, reason: "over_limit" };
  return { ok: true, endsAt: trial.endsAt + days * 86400000, extensions: used + 1 };
}

// 取消：试用期内取消不产生欠费，但要把试用标记为用掉，防止重复注册
export function cancel(trial) {
  return { status: "canceled", consumed: true, billed: 0 };
}
