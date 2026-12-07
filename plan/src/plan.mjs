
// 订阅计划：升降级、按比例折算、生效时点、试用
export function prorate(from, to, cycle) {
  const remain = Math.max(0, cycle.end - cycle.now);
  const total = Math.max(1, cycle.end - cycle.start);
  const ratio = remain / total;
  return { credit: Math.round(from * ratio), charge: Math.round(to * ratio), ratio };
}

// 生效：升级立即生效，降级下个周期生效，规则由计费方式定出
export function effectiveAt(kind, cycle) {
  return kind === "upgrade" ? { at: cycle.now, immediate: true } : { at: cycle.end, immediate: false };
}

// 试用：试用期内取消不收费，转正之后按整期收
export function trialCharge(cycle, { trialEndsAt }) {
  if (cycle.now <= trialEndsAt) return { amount: 0, inTrial: true };
  return { amount: 1, inTrial: false, note: "full_cycle" };
}

// 冲突：同一账号不能同时挂两个付费计划，升级要先把旧的停掉
export function conflict(plans) {
  const paid = plans.filter((p) => p.status === "active" && p.price > 0);
  return paid.length > 1 ? { ok: false, reason: "multiple_active", count: paid.length } : { ok: true };
}
