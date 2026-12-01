
// 订阅：周期计费、宽限期、续费失败、退款折算
export function nextPeriod(start, cycle) {
  const d = new Date(start);
  if (cycle === 'month') d.setUTCMonth(d.getUTCMonth() + 1);
  else if (cycle === 'year') d.setUTCFullYear(d.getUTCFullYear() + 1);
  else if (cycle === 'week') d.setUTCDate(d.getUTCDate() + 7);
  else return null;
  return d.getTime();
}

// 宽限期：续费失败后仍可用一段时间，长度由支付渠道的补扣窗口定出
export function createSubscription({ start, cycle, graceMs = 3 * 86400000 }) {
  let state = 'active';
  let periodEnd = nextPeriod(start, cycle);
  return {
    get state() { return state; },
    get periodEnd() { return periodEnd; },
    // 续费成功：推进一个周期
    renew(paidAt) {
      if (state !== 'active' && state !== 'grace') return { ok: false, reason: 'not_renewable' };
      periodEnd = nextPeriod(periodEnd, cycle);
      state = 'active';
      return { ok: true, periodEnd };
    },
    // 续费失败：进宽限期，超时才失效
    failPayment(now) {
      if (state !== 'active') return { ok: false, reason: 'not_active' };
      state = 'grace';
      return { ok: true, until: periodEnd + graceMs, graceMs };
    },
    check(now) {
      if (state === 'grace' && now > periodEnd + graceMs) { state = 'expired'; return 'expired'; }
      return state;
    },
    // 退款折算：剩余天数按比例
    refund(now) {
      const left = Math.max(0, periodEnd - now);
      const total = periodEnd - (periodEnd - (cycle === 'year' ? 365 : 30) * 86400000);
      return { leftMs: left, ratio: total > 0 ? Math.min(1, left / total) : 0 };
    },
  };
}
