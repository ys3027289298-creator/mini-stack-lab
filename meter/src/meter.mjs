
// 计量：事件聚合、去重、迟到、快照
export function aggregate(events) {
  const m = new Map();
  for (const e of events) {
    const cur = m.get(e.key) ?? 0;
    m.set(e.key, cur + (e.qty ?? 1));
  }
  return [...m.entries()].map(([key, qty]) => ({ key, qty }));
}

// 去重：同一个事件可能被重试投递，靠事件标识去重
export function dedupe(events) {
  const seen = new Set();
  return events.filter((e) => {
    if (seen.has(e.id)) return false;
    seen.add(e.id);
    return true;
  });
}

// 迟到：超过窗口的事件不能计入当期，要落到补记，否则已经出账的数字会被改动
export function late(event, now, { windowMs = 3600000 } = {}) {
  const age = now - event.at;
  return { late: age > windowMs, age };
}

// 快照：出账之后要冻结一份用量，后续的补记只影响下期
export function snapshot(entries) {
  return { frozen: true, entries: entries.map((e) => ({ ...e })), total: entries.reduce((a, e) => a + e.qty, 0) };
}
