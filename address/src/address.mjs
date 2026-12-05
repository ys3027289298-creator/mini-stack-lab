
// 地址簿：默认地址唯一、地区校验、格式化、脱敏
export function setDefault(list, id) {
  if (!list.some((a) => a.id === id)) return { ok: false, reason: 'not_found' };
  return { ok: true, list: list.map((a) => ({ ...a, isDefault: a.id === id })) };
}

// 唯一性：任何时候只能有一个默认地址
export function defaultCount(list) {
  return list.filter((a) => a.isDefault).length;
}

// 地区：三级要能对上，不能出现「省对市不对」
export function regionOk(addr, regions) {
  const p = regions.find((r) => r.name === addr.province);
  if (!p) return { ok: false, reason: 'bad_province' };
  const c = (p.cities ?? []).find((x) => x.name === addr.city);
  if (!c) return { ok: false, reason: 'bad_city' };
  if (addr.district && !(c.districts ?? []).includes(addr.district)) {
    return { ok: false, reason: 'bad_district' };
  }
  return { ok: true };
}

// 格式化：拼接顺序固定，缺项不产生多余空格
export function format(addr) {
  return [addr.province, addr.city, addr.district, addr.detail]
    .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}

// 脱敏：手机与详细门牌要遮住
export function mask(addr) {
  const phone = String(addr.phone ?? '').replace(/(\d{3})\d{4}(\d{4})/, '$1****$2');
  const detail = String(addr.detail ?? '').replace(/\d+/g, (m) => (m.length > 2 ? m.slice(0, 2) + '***' : m));
  return { ...addr, phone, detail };
}

// ---- 出错概率：n 个独立步骤，单步失败率 p，整体失败率 1-(1-p)^n ----
// 步骤越多越容易出问题；p 很小时近似 np（np <= 0.22 时相对误差不超过两成）
export function failureProbability(n, p) {
  if (n < 1 || !(p >= 0 && p <= 1)) return NaN;
  return 1 - (1 - p) ** n;
}

// ---- 存储层：按用户隔离的地址表，写入可注入失败，用来复现中途失败 ----
// failSteps 指定必失败的步骤（确定性复现）；failRate 给概率讨论用
export function createAddressStore({ failRate = 0, failSteps = [], random = Math.random } = {}) {
  const rows = new Map(); // key: userId -> 地址数组
  const fail = (op) => failSteps.includes(op) || random() < failRate;
  return {
    seed(userId, list) { rows.set(userId, list.map((a) => ({ ...a }))); },
    all(userId) { return (rows.get(userId) ?? []).map((a) => ({ ...a })); },
    // 步骤一：清掉该用户全部默认标记
    clearDefaults(userId) {
      if (fail('clearDefaults')) return { ok: false, reason: 'clear_failed' };
      for (const a of rows.get(userId) ?? []) a.isDefault = false;
      return { ok: true };
    },
    // 步骤二：把目标地址设上
    markDefault(userId, id) {
      if (fail('markDefault')) return { ok: false, reason: 'mark_failed' };
      const target = (rows.get(userId) ?? []).find((a) => a.id === id);
      if (!target) return { ok: false, reason: 'not_found' };
      target.isDefault = true;
      return { ok: true };
    },
  };
}

// ---- 旧实现：先清后设，两步不在一个事务里 ----
// 第一步成功、第二步失败 => 一个默认都没有；反过来或并发交错 => 可能出现两个默认
export async function unsafeSetDefault(store, userId, id) {
  const r1 = await store.clearDefaults(userId);
  if (!r1.ok) return r1;
  return store.markDefault(userId, id);
}

// ---- 事务：在快照上 staged 修改，commit 一次性落库，失败整体回滚 ----
// 多步并成一步：事务边界 = 清空 + 设值 + 缓存失效，要么全成要么全不成
export function createTransaction(store) {
  return {
    async run(userId, id, work) {
      const snapshot = store.all(userId);
      const stage = snapshot.map((a) => ({ ...a }));
      await work(stage, id);
      // commit 是一次原子落库；落库失败则快照原样保留，等价于回滚
      store.seed(userId, stage);
      return { ok: true, stage };
    },
  };
}

// ---- 用户行锁：默认地址属于谁，锁就加在谁那一行（按 userId 串行化）----
function createUserLocks() {
  const tails = new Map(); // userId -> 队尾 promise 链
  return async function withUserLock(userId, critical) {
    const prev = tails.get(userId) ?? Promise.resolve();
    let release;
    const gate = new Promise((res) => { release = res; });
    const myTurn = prev.then(() => gate);
    tails.set(userId, myTurn);
    await prev;
    try {
      return await critical();
    } finally {
      release();
      // 身后没有排队者才回收这一行的锁，否则留给后来者继续串
      if (tails.get(userId) === myTurn) tails.delete(userId);
    }
  };
}

// ---- 地址服务：事务 + 用户行锁 + 读缓存 ----
// 三个数：事务边界（清空+设值+失效为一个原子单位）、锁粒度（userId 一行）、
// 缓存失效范围（只删 default:{userId} 这一个键，不波及其它用户）
export function createAddressService(store, { now = () => Date.now() } = {}) {
  const withUserLock = createUserLocks();
  const cache = new Map(); // key: `default:${userId}` -> 地址快照
  return {
    cacheKey: (userId) => `default:${userId}`,
    // 详情页读缓存：未命中回源并回填
    getDefault(userId) {
      const key = this.cacheKey(userId);
      if (cache.has(key)) return { ...cache.get(key), fromCache: true };
      const hit = store.all(userId).find((a) => a.isDefault) ?? null;
      if (hit) cache.set(key, { ...hit });
      return hit ? { ...hit, fromCache: false } : null;
    },
    // 设默认：行锁内开事务，提交后连带失效该用户的读缓存
    async setDefault(userId, id) {
      return withUserLock(userId, async () => {
        const tx = createTransaction(store);
        const r = await tx.run(userId, id, (stage, targetId) => {
          if (!stage.some((a) => a.id === targetId)) {
            const e = new Error('not_found'); e.code = 'not_found'; throw e;
          }
          for (const a of stage) a.isDefault = a.id === targetId;
        }).catch((e) => ({ ok: false, reason: e.code ?? 'tx_failed' }));
        if (!r?.ok) return r;
        cache.delete(this.cacheKey(userId)); // 写操作连带失效相关读缓存
        return { ok: true, at: now() };
      });
    },
  };
}

// ---- 对照方案：默认地址单独存一张表，每用户唯一一行（DB 上即 UNIQUE(userId)）----
// 设默认退化为一次 upsert，没有「先清后设」两步，结构上就不可能出现两条默认
export function createDefaultPointerStore() {
  const pointers = new Map(); // userId -> addressId，每用户至多一条
  return {
    // 单条语句的 upsert，原子完成；UNIQUE 约束兜底，并发两次写入也只会留一行
    upsert(userId, addressId) {
      pointers.set(userId, addressId);
      return { ok: true };
    },
    get(userId) {
      return pointers.has(userId) ? { userId, addressId: pointers.get(userId) } : null;
    },
    size: () => pointers.size,
  };
}

// ---- 确定性并发重放：同一串请求按 FIFO 串行执行，重放两次结果必须相同 ----
export function createSerialRunner() {
  const queue = [];
  return {
    submit(task) {
      const prev = queue.at(-1) ?? Promise.resolve();
      const next = prev.then(task);
      queue.push(next.catch(() => {}));
      return next;
    },
    whenDrained() { return Promise.all(queue); },
  };
}
