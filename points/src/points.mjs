
// 积分：获得与消耗、过期、等级换算、上限
export function earn(points, amount, { dailyCap = 1000 } = {}) {
  const can = Math.max(0, dailyCap - (points.todayEarned ?? 0));
  const got = Math.min(amount, can);
  if (got <= 0) return { ok: false, reason: 'capped', got: 0 };
  return { ok: true, got, capped: got < amount };
}

// 消耗：优先用最早过期的，避免积分白白过期
export function spend(buckets, amount) {
  if (amount <= 0) return { ok: false, reason: 'bad_amount' };
  const total = buckets.reduce((a, b) => a + b.points, 0);
  if (total < amount) return { ok: false, reason: 'insufficient', total };
  const sorted = [...buckets].sort((a, b) => a.expireAt - b.expireAt);
  let left = amount;
  const used = [];
  for (const b of sorted) {
    if (left <= 0) break;
    const take = Math.min(b.points, left);
    used.push({ bucket: b.id, used: take });
    left -= take;
  }
  return { ok: true, used, remainder: left };
}

// 过期：只清过期且未被冻结的
export function expire(buckets, now) {
  const gone = buckets.filter((b) => b.expireAt <= now && !b.frozen);
  return { expired: gone.reduce((a, b) => a + b.points, 0), ids: gone.map((b) => b.id) };
}

// 等级：按累计获得而不是当前余额算，否则花了积分会掉级
export function level(totalEarned, thresholds = [0, 100, 500, 2000]) {
  let lv = 0;
  for (let i = 0; i < thresholds.length; i++) if (totalEarned >= thresholds[i]) lv = i;
  const next = thresholds[lv + 1];
  return { level: lv, next, toNext: next === undefined ? 0 : next - totalEarned };
}

// ---- 账本：余额与累计获得分开记 ----
// 余额回答「现在还能用多少」，累计获得回答「历史上拿到了多少」。
// 累计获得只增不减，撤销记一条冲正，旧记录不动；这样累计永远是所有记录的和。
// 每一笔获得单独记有效期，消费按有效期升序扣，先到期先出。

// 每笔获得算到现在还剩多少：获得 - 冲正 - 已消费 - 已过期
export function lotsOf(entries) {
  const lots = new Map();
  for (const e of entries) {
    if (e.type === 'earn') {
      lots.set(e.id, { id: e.id, amount: e.amount, reversed: 0, spent: 0, expired: 0, at: e.at, expireAt: e.expireAt });
    }
  }
  for (const e of entries) {
    if (e.type === 'reverse') {
      const l = lots.get(e.lot);
      if (l) l.reversed += e.amount;
    } else if (e.type === 'expire') {
      const l = lots.get(e.lot);
      if (l) l.expired += e.amount;
    } else if (e.type === 'spend') {
      for (const a of e.allocations) {
        const l = lots.get(a.lot);
        if (l) l.spent += a.amount;
      }
    }
  }
  return [...lots.values()].map((l) => ({ ...l, remaining: l.amount - l.reversed - l.spent - l.expired }));
}

// 累计获得：正向记录减冲正记录；消费和过期都不算在这个口径里
export function totalEarned(entries) {
  let n = 0;
  for (const e of entries) {
    if (e.type === 'earn') n += e.amount;
    else if (e.type === 'reverse') n -= e.amount;
  }
  return n;
}

// 余额：把每笔获得算到现在的剩余，已到期还没落记录的部分先扣掉
export function balanceOf(entries, now) {
  const lots = lotsOf(entries);
  let net = 0;
  let expired = 0;
  for (const l of lots) {
    if (l.remaining > 0 && l.expireAt <= now) expired += l.remaining;
    else net += l.remaining;
  }
  // 冲正超过这笔已消费掉的部分时余额为负，可用按零报，欠账单独给
  return {
    available: Math.max(0, net),
    debt: Math.max(0, -net),
    expired,
    totalEarned: totalEarned(entries),
  };
}

export function createLedger({ now = () => Date.now(), thresholds = [0, 100, 500, 2000], validMs = 365 * 86400000 } = {}) {
  const entries = [];
  const seen = new Map();
  let seq = 0;
  const nextId = () => `p${++seq}`;
  const push = (e) => { entries.push(e); return e; };
  const replayOf = (ref) => (ref !== undefined && ref !== null && seen.has(ref) ? seen.get(ref) : null);
  const remember = (ref, e) => { if (ref !== undefined && ref !== null) seen.set(ref, e); return e; };
  return {
    get totalEarned() { return totalEarned(entries); },
    get balance() { return balanceOf(entries, now()); },
    get level() { return level(totalEarned(entries), thresholds); },
    // 获得：一笔一条记录，有效期跟着这一笔走
    earn(amount, { at = now(), expireAt, ref } = {}) {
      const prev = replayOf(ref);
      if (prev) return { ok: true, replay: true, entry: prev };
      if (!(amount > 0)) return { ok: false, reason: 'bad_amount' };
      const end = expireAt === undefined ? at + validMs : expireAt;
      if (!(end > at)) return { ok: false, reason: 'bad_expire' };
      const entry = remember(ref, push({ id: nextId(), type: 'earn', amount, at, expireAt: end, ref }));
      return { ok: true, entry, totalEarned: totalEarned(entries) };
    },
    // 消耗：只从还有效的记录里扣，按到期时间升序
    spend(amount, { at = now(), ref } = {}) {
      const prev = replayOf(ref);
      if (prev) return { ok: true, replay: true, entry: prev };
      if (!(amount > 0)) return { ok: false, reason: 'bad_amount' };
      const bal = balanceOf(entries, at);
      if (bal.available < amount) return { ok: false, reason: 'insufficient', available: bal.available };
      const buckets = lotsOf(entries)
        .filter((l) => l.remaining > 0 && l.expireAt > at)
        .sort((a, b) => a.expireAt - b.expireAt || a.at - b.at)
        .map((l) => ({ id: l.id, points: l.remaining, expireAt: l.expireAt }));
      const r = spend(buckets, amount);
      if (!r.ok) return r;
      const allocations = r.used.map((u) => ({ lot: u.bucket, amount: u.used }));
      const entry = remember(ref, push({ id: nextId(), type: 'spend', amount, at, allocations, ref }));
      return { ok: true, entry, available: balanceOf(entries, at).available };
    },
    // 过期：把到期未用的余额落成记录；已经落过的不再重复
    expire(at = now()) {
      const out = [];
      for (const l of lotsOf(entries)) {
        if (l.remaining > 0 && l.expireAt <= at) {
          out.push(push({ id: nextId(), type: 'expire', amount: l.remaining, lot: l.id, at }));
        }
      }
      return { ok: true, expired: out.reduce((a, e) => a + e.amount, 0), ids: out.map((e) => e.lot), entries: out };
    },
    // 冲正：撤销一笔获得时新记一条，不改原记录；金额不能超过这笔还没冲正的部分
    reverse(lotId, { amount, reason = '', at = now(), ref } = {}) {
      const prev = replayOf(ref);
      if (prev) return { ok: true, replay: true, entry: prev };
      const lot = entries.find((e) => e.type === 'earn' && e.id === lotId);
      if (!lot) return { ok: false, reason: 'not_found' };
      const reversed = entries.reduce((a, e) => a + (e.type === 'reverse' && e.lot === lotId ? e.amount : 0), 0);
      const left = lot.amount - reversed;
      const rev = amount === undefined ? left : amount;
      if (!(rev > 0)) return { ok: false, reason: 'bad_amount' };
      if (rev > left) return { ok: false, reason: 'exceeds', left };
      const entry = remember(ref, push({ id: nextId(), type: 'reverse', amount: rev, lot: lotId, reason, at, ref }));
      return { ok: true, entry, totalEarned: totalEarned(entries) };
    },
    lots(at = now()) {
      return lotsOf(entries).map((l) => ({ ...l, state: l.expireAt <= at ? 'expired' : 'live' }));
    },
    history() { return entries.map((e) => ({ ...e })); },
  };
}
