
// 事件驱动状态同步：版本号守卫、尝试级幂等、乱序重放、对账
//
// 背景：状态通过消息在服务间传递，网络抖动会让早产生的消息晚到。
// 谁后到算谁会把状态改回几步前（已发货退回待发货），所以消费端
// 必须带版本判断，而不是按到达顺序处理。

// 版本号要全局唯一且单调，用时间戳加序列而不是简单自增：
// 主流程和补偿流程各自自增会撞号，时间戳把来源拉开，序列兜住同一毫秒。
export function createVersionClock({ now = () => Date.now() } = {}) {
  let lastTs = 0;
  let seq = 0;
  return {
    next() {
      const ts = now();
      if (ts < lastTs) {
        // 时钟回拨：沿用旧时间戳只推进序列，保证不产生更小的版本
        seq++;
      } else if (ts === lastTs) {
        seq++;
      } else {
        lastTs = ts;
        seq = 0;
      }
      return { ts: lastTs, seq };
    },
    // 数值化版本，方便直接比大小；序列占 1000 进制
    value() {
      const v = this.next();
      return v.ts * 1000 + v.seq;
    },
  };
}

// 数值化比较：仅当消息版本大于当前版本才应用，等于和小于一律拒绝
export function isNewer(incoming, current) {
  return incoming > current;
}

// 版本化状态存储：核心式子「只有版本号大于当前值的变更才应用」
export function createVersionedStore(initial = { state: null, version: 0 }) {
  let state = initial.state;
  let version = initial.version;
  const conflicts = [];
  return {
    get state() { return state; },
    get version() { return version; },
    apply({ state: next, version: v }) {
      if (v < version) {
        conflicts.push({ state: next, version: v, reason: 'stale' });
        return { ok: false, reason: 'stale', current: version, incoming: v };
      }
      if (v === version) {
        // 等号不能覆盖：补偿流程若和主流程撞计数规则，两条同号消息
        // 都会落到这里。拒绝并留痕，交给人工介入而不是静默回退。
        conflicts.push({ state: next, version: v, reason: 'same_version' });
        return { ok: false, reason: 'same_version', current: version, incoming: v };
      }
      state = next;
      version = v;
      return { ok: true, state, version };
    },
    // 卡住的订单：同号被拒后没有更新的版本进来，在这里暴露
    stuck() { return conflicts.filter((c) => c.reason === 'same_version'); },
    // 人工介入后用更高的版本解锁（运维核对真实状态后调用）
    override({ state: next, version: v }) {
      if (!(v > version)) return { ok: false, reason: 'not_advanced', current: version };
      state = next;
      version = v;
      conflicts.length = 0;
      return { ok: true, state, version };
    },
  };
}

// 旧的去重键：订单号加状态名。发货失败再发货时两次状态名相同，
// 第二次真实尝试会被当成重复消息丢掉。保留它做对照，新代码不要用。
export function legacyIdempotencyKey(orderId, stateName) {
  return `${orderId}#${stateName}`;
}

// 幂等键必须包含「这次尝试」的标识：发起方 + 时间 + 序号。
// 同一尝试的消息重投键相同（去重），不同尝试即使目标状态相同键也不同。
export function attemptKey({ orderId, originator, at, seq }) {
  return `${orderId}|${originator}|${at}|${seq}`;
}

// 消费端：先按尝试键去重，再走版本守卫。两层职责分开，
// 幂等管「同一条消息别处理两次」，版本管「旧变更别覆盖新状态」。
export function createConsumer(store, { now = () => Date.now() } = {}) {
  const seen = new Map();
  const log = [];
  return {
    handle(message) {
      const key = attemptKey(message);
      if (seen.has(key)) {
        return { ok: true, duplicate: true, result: seen.get(key) };
      }
      const result = store.apply({ state: message.state, version: message.version });
      seen.set(key, result);
      log.push({ key, at: now(), result });
      return { ok: result.ok, duplicate: false, result };
    },
    seenCount() { return seen.size; },
    log() { return [...log]; },
  };
}

// 同一串消息重放两次要给同样的最终状态：排序后逐条过守卫，
// 与到达顺序无关，天然确定性。
export function replay(store, messages) {
  const sorted = [...messages].sort((a, b) => a.version - b.version);
  const results = [];
  for (const m of sorted) results.push(store.apply({ state: m.state, version: m.version }));
  return { state: store.state, version: store.version, results };
}

// 定时对账：拿远端权威状态纠正本地。远端版本新才覆盖，
// 同版本但状态不同说明两边版本规则不一致，报警人工处理。
export function reconcile(local, remote) {
  if (remote.version > local.version) {
    return local.apply({ state: remote.state, version: remote.version });
  }
  if (remote.version === local.version && remote.state !== local.state) {
    return { ok: false, reason: 'divergent_same_version', local: local.state, remote: remote.state };
  }
  return { ok: true, reason: 'in_sync', state: local.state, version: local.version };
}

// 三种同步方式对照。naive 是反例：只按到达顺序处理，
// 网络抖动一次就会让状态跳回几步前，任何场景都不选。
export const STRATEGIES = [
  { key: 'event_versioned', name: '事件驱动加版本号', realtime: 5, complexity: 4, safe: true },
  { key: 'scheduled_reconcile', name: '定时对账纠正', realtime: 2, complexity: 2, safe: true },
  { key: 'arrival_order', name: '只按消息到达顺序', realtime: 5, complexity: 1, safe: false },
];

// 取舍：状态多的要用版本，状态少的可以用时间先后（定时对账即可）
export function pickStrategy({ stateCount, needRealtime }) {
  if (stateCount >= 5) return 'event_versioned';
  return needRealtime ? 'event_versioned' : 'scheduled_reconcile';
}

// 按实时性与实现复杂度排序：实时性高在前，复杂度低在前；
// 反例直接排除，不参与候选。
export function rankStrategies(weightRealtime = 0.5) {
  return STRATEGIES
    .filter((s) => s.safe)
    .map((s) => ({ ...s, score: s.realtime * weightRealtime + (6 - s.complexity) * (1 - weightRealtime) }))
    .sort((a, b) => b.score - a.score);
}
