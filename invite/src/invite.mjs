
// 邀请：关系绑定、层级限制、防自邀、奖励发放
export function bind(inviter, invitee, { maxDepth = 3, now = () => Date.now() } = {}) {
  if (inviter === invitee) return { ok: false, reason: 'self_invite' };
  if (!inviter || !invitee) return { ok: false, reason: 'missing' };
  return { ok: true, inviter, invitee, at: now() };
}

// 层级：往上数，超过上限的不再计入奖励
export function chain(relations, user, { maxDepth = 3 } = {}) {
  const byInvitee = new Map(relations.map((r) => [r.invitee, r.inviter]));
  const out = [];
  let cur = user;
  for (let i = 0; i < maxDepth; i++) {
    const up = byInvitee.get(cur);
    if (!up) break;
    out.push(up);
    cur = up;
  }
  return out;
}

// 防环：B 邀请 A 之后，A 不能再邀请 B，否则层级无限
export function wouldCycle(relations, inviter, invitee) {
  // 要看被邀请者的上级链里有没有邀请者：
  // 如果 invitee 已经是 inviter 的下级，再邀请就成环。
  const up = chain(relations, invitee, { maxDepth: 100 });
  return up.includes(inviter) ? { cycle: true } : { cycle: false };
}

// 奖励：按层级递减，比例由「每层的贡献度」定出
export function reward(amount, depth, { rates = [0.1, 0.05, 0.02] } = {}) {
  const r = rates[depth];
  if (r === undefined) return { amount: 0, rate: 0, skipped: true };
  return { amount: Math.round(amount * r * 100) / 100, rate: r, skipped: false };
}

// 唯一绑定：一个人只能被邀请一次，重复绑定要忽略而不是覆盖
export function once(relations, invitee) {
  return relations.some((r) => r.invitee === invitee) ? { ok: false, reason: 'already_bound' } : { ok: true };
}

// 计入订单：已完成、未退款、且过了售后窗口才计入
// 式子：计入订单数 = |{ o : o.completed 且 !o.refunded 且 now >= o.completedAt + 售后窗口 }|
// 只看「有没有下单」会被最小单+秒退款刷穿，必须看完成态
export function qualifyingOrders(orders, { now = () => Date.now(), afterSalesDays = 7 } = {}) {
  const t = now();
  const windowMs = afterSalesDays * 86400000;
  return orders.filter((o) => o.completed && !o.refunded && t >= o.completedAt + windowMs);
}

// 设备指纹：机型 + 系统版本 + 屏幕参数合成，稳定性由这三项的组合唯一性定出
export function fingerprint({ model, os, screen }) {
  return [model, os, screen].join('|');
}

// 同设备多账号合并计算奖励上限，上限取值按正常家庭共用设备的情况定出
export function deviceRewarded(ledger, deviceId) {
  return ledger.filter((e) => e.deviceId === deviceId).length;
}

// 发放：每笔写一条流水；总量硬顶由财务审批额度定死，到顶停发
// 取舍：条件严则刷不动，但真实用户也可能被设备上限误伤
export function issue(ledger, entry, { budgetCap, perDeviceCap = 3, now = () => Date.now() } = {}) {
  const used = ledger.reduce((s, e) => s + e.amount, 0);
  if (used + entry.amount > budgetCap) return { ok: false, reason: 'budget_exhausted', used, cap: budgetCap };
  const onDevice = deviceRewarded(ledger, entry.deviceId);
  if (onDevice >= perDeviceCap) return { ok: false, reason: 'device_cap', onDevice };
  ledger.push({ ...entry, at: entry.at ?? now() });
  return { ok: true, used: used + entry.amount };
}
