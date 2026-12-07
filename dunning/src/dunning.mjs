
// 催收：逾期分级、通知节奏、挂起、核销
export function stage(daysPastDue) {
  if (daysPastDue <= 0) return { stage: "current" };
  if (daysPastDue <= 7) return { stage: "reminder" };
  if (daysPastDue <= 30) return { stage: "warning" };
  if (daysPastDue <= 90) return { stage: "suspend" };
  return { stage: "write_off" };
}

// 节奏：同一等级的通知间隔要递增，越往后越稀疏但越正式
export function nextNotice(stage, lastSentAt, { baseMs = 86400000 } = {}) {
  const mult = { reminder: 1, warning: 3, suspend: 7, write_off: 30 }[stage] ?? 1;
  return { due: lastSentAt + baseMs * mult };
}

// 挂起：挂起之后要停服务，但不能删数据，恢复要能还原
export function suspend(account) {
  return { ...account, status: "suspended", suspendedAt: account.now ?? 0, dataKept: true };
}

// 核销：核销是账面处理，不代表债务消失
export function writeOff(amount) {
  return { writtenOff: amount, recovered: false, note: "still_collectable" };
}
