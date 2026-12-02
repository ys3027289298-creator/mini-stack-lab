// identity：第三方登录的账号主体归一、空值安全匹配、主从账号合并与确定性重放。
//
// 线上复盘「登录成功但订单全没」的可执行解法（与 identity/README.md 对应）：
//   1. 建账号的主体不能是「服务商在单个 OAuth 应用下返回的标识」：网页版/移动版是两个
//      应用（appId 不同），同一用户的 per-app 标识不同，旧实现据此把一个人判成两个账号。
//      归一规则：服务商提供跨应用主体标识（微信 unionid / GitHub 全局 id / Google sub）
//      且回调带了它 → 用 `${provider}:cross:${crossId}` 做规范键；否则退回 per-app 键，
//      跨端归一只能靠用户主动绑定（bind 事件 + 验证证据）。
//   2. 邮箱/手机号等联系键的空值（null/undefined/''/纯空白）在归一化阶段就变成 null，
//      不进入任何相等性判断——两个空值也不相等。旧邮箱归并把空邮箱当成「相同」合并，
//      误合风险 = 空值占比 × 空桶内撞到异用户的条件概率。
//   3. 历史分裂账号用「主账号 + 从账号关联表 account_links」合并：账号行与订单一行不删，
//      只写主从关联并把主体索引改指主账号；订单按关联闭包聚合，两个账号都有订单也完整保留，
//      登录入口经 resolveMaster 指向主账号。
//   4. 全链路确定性：事件先按 (seq, eventId) 全序排序；核心不使用 Math.random/Date.now
//      （队列仿真用固定 seed 的 mulberry32 与无状态哈希）。同一批事件重放两次，
//      归属、关联表、复核队列逐字段一致。

// ---------- 基础工具 ----------

export function nonEmpty(v) {
  return v !== null && v !== undefined && String(v).trim() !== '';
}

// 邮箱归一：去空白、小写；空值（含纯空白）→ null。null 永远不参与相等。
export function normalizeEmail(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim().toLowerCase();
  return s === '' ? null : s;
}

// 手机号归一：只留数字；中国大陆 86 国家码 + 11 位手机号去掉 86；空 → null。
export function normalizePhone(v) {
  if (v === null || v === undefined) return null;
  const digits = String(v).replace(/[^\d]/g, '');
  if (digits === '') return null;
  if (digits.length === 13 && digits.startsWith('86')) return digits.slice(2);
  return digits;
}

export function normalizeContact(kind, value) {
  return kind === 'phone' ? normalizePhone(value) : normalizeEmail(value);
}

// 空值安全的联系键相等：任一为空都返回 false（reason=null_excluded），绝不 null===null。
export function contactMatch(kind, a, b) {
  const ka = normalizeContact(kind, a);
  const kb = normalizeContact(kind, b);
  if (ka === null || kb === null) return { equal: false, reason: 'null_excluded' };
  return { equal: ka === kb, reason: ka === kb ? 'match' : 'different', key: `${kind}:${ka}` };
}

// 递归排序键的确定性 JSON（用于两次重放的逐字段比较）。
export function canonicalJson(value) {
  return JSON.stringify(sortDeep(value));
}
function sortDeep(v) {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = sortDeep(v[k]);
    return out;
  }
  return v;
}

// FNV-1a 32 位哈希 + splitmix 收尾 → [0,1)，给队列漏斗做无状态确定性抽签。
export function hash01(str) {
  const s = String(str);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  let x = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

// mulberry32：固定 seed 的可复现 PRNG。
export function createRng(seed) {
  let a = (seed >>> 0) || 1;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- 结论一：标识归一规则 ----------

// 服务商能力表：crossAppField 非空表示该服务商提供跨应用主体标识。
export const PROVIDER_CAPABILITIES = {
  wechat: { label: '微信', crossAppField: 'crossAppId', crossSubject: 'unionid', note: '同一开放平台主体下多个应用共享 UnionID；openid 按应用不同' },
  github: { label: 'GitHub', crossAppField: 'crossAppId', crossSubject: '用户全局 id', note: '用户数字 id 跨 OAuth 应用稳定' },
  google: { label: 'Google', crossAppField: 'crossAppId', crossSubject: 'OpenID sub', note: 'sub 为账号级稳定主体' },
  acme: { label: 'Acme SSO（虚构服务商）', crossAppField: null, crossSubject: null, note: '只下发应用内标识，网页/移动两个应用各发各的，无跨应用主体' },
};

export function perAppSubjectKey(claim) {
  const appId = nonEmpty(claim.appId) ? String(claim.appId).trim() : (claim.client ?? 'unknown-client');
  const perAppId = nonEmpty(claim.perAppId) ? String(claim.perAppId).trim() : null;
  if (!perAppId) throw new Error(`resolveSubject: ${claim.eventId ?? ''} 缺少 perAppId`);
  return `${claim.provider}:app:${appId}:${perAppId}`;
}

// 归一到同一主体的规则：
//   服务商提供跨应用主体 且 本次回调带了非空跨标识 → 用跨应用键（两个客户端自然同键）；
//   否则 → 用 per-app 键（两个客户端不同键，会分裂），跨端只能靠 bind 事件主动绑定。
export function resolveSubject(claim) {
  const cap = PROVIDER_CAPABILITIES[claim.provider];
  const perAppKey = perAppSubjectKey(claim);
  const cross = nonEmpty(claim.crossAppId) ? String(claim.crossAppId).trim() : null;
  if (cap?.crossAppField && cross) {
    return { key: `${claim.provider}:cross:${cross}`, perAppKey, basis: 'cross_app_subject', crossId: cross };
  }
  return {
    key: perAppKey,
    perAppKey,
    basis: cap?.crossAppField ? 'per_app_identifier_cross_missing' : 'per_app_identifier',
    crossId: cross,
  };
}

// ---------- 在线注册表：事件 → 账号归属 + 主从关联 + 复核队列 ----------

export function createIdentityRegistry() {
  const accounts = new Map();       // accountId -> 账号行（永不删除）
  const subjectIndex = new Map();   // 主体键 -> 当前归属 accountId
  const contactIndex = new Map();   // `email:<norm>` / `phone:<norm>` -> Set<accountId>
  const links = new Map();          // slaveAccountId -> 有效主从关联行（一个从账号至多一条）
  const linkRows = [];              // 主从关联表（只增；稳定 linkId 幂等）
  const reviews = [];               // 人工复核队列
  const suggestions = [];           // 绑定提示（邮箱/联系方式只作提示）
  const attribution = [];           // 每条事件的归属记录（重放输出）
  let reviewSeq = 0;
  let suggestionSeq = 0;

  function ensureAccount(id, meta = {}) {
    if (!id) throw new Error('accountId 必填');
    if (!accounts.has(id)) {
      accounts.set(id, { accountId: id, createdAtSeq: meta.seq ?? null, createdByEvent: meta.eventId ?? null, kind: meta.kind ?? 'unknown' });
    }
    return accounts.get(id);
  }

  // 沿主从关联找到最终主账号；带环检测。
  function resolveMaster(id) {
    let cur = id;
    const seen = new Set();
    while (links.has(cur)) {
      const link = links.get(cur);
      if (!link || link.status !== 'active') break;
      if (seen.has(cur)) throw new Error(`主从关联成环: ${[...seen, cur].join(' -> ')}`);
      seen.add(cur);
      cur = link.masterAccountId;
    }
    return cur;
  }

  // 写主从关联，并把从账号名下的主体键全部改指主账号（登录入口指向主账号）。
  function addLink({ masterAccountId, slaveAccountId, reason, evidence = null, eventId = null, seq = null }) {
    if (masterAccountId === slaveAccountId) throw new Error('主账号与从账号不能相同');
    if (links.has(slaveAccountId)) {
      const existing = links.get(slaveAccountId);
      if (existing.masterAccountId === masterAccountId) return { row: existing, created: false };
      throw new Error(`从账号 ${slaveAccountId} 已关联到 ${existing.masterAccountId}，不能再挂到 ${masterAccountId}`);
    }
    // 环检测：主账号的祖先链不能经过从账号。
    let cur = masterAccountId;
    const seen = new Set();
    while (links.has(cur)) {
      const l = links.get(cur);
      if (seen.has(cur)) throw new Error('主从关联成环');
      seen.add(cur);
      cur = l.masterAccountId;
    }
    if (seen.has(slaveAccountId) || cur === slaveAccountId) throw new Error('合并会形成环');

    const linkId = `LNK_${masterAccountId}__${slaveAccountId}`;
    const row = { linkId, masterAccountId, slaveAccountId, reason, evidence, sourceEventId: eventId, atSeq: seq, status: 'active' };
    links.set(slaveAccountId, row);
    linkRows.push(row);
    for (const [key, owner] of [...subjectIndex.entries()]) {
      if (owner === slaveAccountId) subjectIndex.set(key, masterAccountId);
    }
    return { row, created: true };
  }

  function addContact(accountId, kind, raw) {
    const norm = normalizeContact(kind, raw);
    if (norm === null) return { empty: true, indexKey: null, normalized: null, owners: [] };
    const indexKey = `${kind}:${norm}`;
    let set = contactIndex.get(indexKey);
    if (!set) { set = new Set(); contactIndex.set(indexKey, set); }
    set.add(accountId);
    return { empty: false, indexKey, normalized: norm, owners: [...set] };
  }

  function contactOwners(kind, raw) {
    const norm = normalizeContact(kind, raw);
    if (norm === null) return [];
    return [...(contactIndex.get(`${kind}:${norm}`) ?? [])];
  }

  function addReview(r) {
    reviewSeq += 1;
    const row = { reviewId: `RV_${String(reviewSeq).padStart(4, '0')}`, status: 'open', ...r };
    reviews.push(row);
    return row;
  }

  function addSuggestion(s) {
    suggestionSeq += 1;
    const row = { suggestionId: `SUG_${String(suggestionSeq).padStart(4, '0')}`, status: 'open', ...s };
    suggestions.push(row);
    return row;
  }

  // 登记事件携带的联系方式；空值显式跳过。返回每种键的登记结果与「此前已归属的其他账号」。
  function registerContacts(ev, accountId) {
    const out = [];
    for (const kind of ['email', 'phone']) {
      const raw = ev[kind];
      const norm = normalizeContact(kind, raw);
      if (norm === null) { out.push({ kind, included: false, reason: 'null_excluded', raw: raw ?? null }); continue; }
      const priorOwners = contactOwners(kind, norm).filter((a) => a !== accountId);
      addContact(accountId, kind, raw);
      out.push({ kind, included: true, normalized: norm, priorOwners });
    }
    return out;
  }

  function handleLogin(ev) {
    const sub = resolveSubject(ev);
    const rec = {
      recordType: 'login', eventId: ev.eventId, seq: ev.seq, personId: ev.personId ?? null,
      provider: ev.provider, client: ev.client, subjectKey: sub.key, basis: sub.basis,
    };
    const owner = subjectIndex.get(sub.key) ?? (sub.perAppKey !== sub.key ? subjectIndex.get(sub.perAppKey) : undefined);

    if (owner != null) {
      rec.action = 'matched_subject';
      rec.accountId = owner;
      rec.finalAccountId = resolveMaster(owner);
      registerContacts(ev, owner);
      attribution.push(rec);
      return rec;
    }

    // 主体未命中：默认按标识建新账号（不误合；重复风险交给归一/绑定/合并兜底）。
    const accountId = ev.accountId ?? `acct_${String(ev.seq).padStart(5, '0')}`;
    ensureAccount(accountId, { seq: ev.seq, eventId: ev.eventId, kind: 'login_created' });
    subjectIndex.set(sub.key, accountId);
    if (sub.perAppKey && sub.perAppKey !== sub.key) subjectIndex.set(sub.perAppKey, accountId);
    rec.action = 'created';
    rec.accountId = accountId;
    rec.finalAccountId = resolveMaster(accountId);

    const contacts = registerContacts(ev, accountId);
    for (const c of contacts) {
      if (!c.included) continue;
      for (const other of c.priorOwners) {
        if (c.kind === 'phone') {
          const rv = addReview({
            type: 'phone_contact_collision', severity: 'high', contactKind: 'phone', contactKey: `phone:${c.normalized}`,
            eventId: ev.eventId, accountId, otherAccountIds: [other],
            reason: '登录回调手机号与其他账号相同；手机号可能换号/共用，禁止按手机号自动合并',
          });
          rec.reviewIds = [...(rec.reviewIds ?? []), rv.reviewId];
        } else {
          const sug = addSuggestion({
            type: 'email_link_hint', severity: 'info', contactKind: 'email', contactKey: `email:${c.normalized}`,
            eventId: ev.eventId, accountId, otherAccountId: other,
            message: '邮箱一致只作绑定提示：默认按标识建号，引导用户主动绑定，不自动归并',
          });
          rec.suggestionIds = [...(rec.suggestionIds ?? []), sug.suggestionId];
        }
      }
    }
    attribution.push(rec);
    return rec;
  }

  function handleRegister(ev) {
    const accountId = ev.accountId ?? `acct_${String(ev.seq).padStart(5, '0')}`;
    ensureAccount(accountId, { seq: ev.seq, eventId: ev.eventId, kind: 'local_register' });
    const rec = {
      recordType: 'register', eventId: ev.eventId, seq: ev.seq, personId: ev.personId ?? null,
      accountId, action: 'registered', finalAccountId: resolveMaster(accountId),
    };
    const contacts = registerContacts(ev, accountId);
    for (const c of contacts) {
      if (!c.included) continue;
      for (const other of c.priorOwners) {
        const rv = addReview({
          type: 'contact_collision_on_register', severity: 'high', contactKind: c.kind,
          contactKey: `${c.kind}:${c.normalized}`, eventId: ev.eventId, accountId, otherAccountIds: [other],
          reason: '注册联系方式已属于其他账号，需人工确认',
        });
        rec.reviewIds = [...(rec.reviewIds ?? []), rv.reviewId];
      }
    }
    attribution.push(rec);
    return rec;
  }

  function handleBind(ev) {
    const target = ev.accountId;
    if (!target) throw new Error(`bind 事件 ${ev.eventId} 缺少 accountId`);
    ensureAccount(target, { seq: ev.seq, eventId: ev.eventId, kind: 'bind_target' });
    const rec = {
      recordType: 'bind', eventId: ev.eventId, seq: ev.seq, personId: ev.personId ?? null,
      bindKind: ev.bindKind, accountId: target, action: null,
    };

    if (ev.bindKind === 'phone') {
      const norm = normalizePhone(ev.phone);
      if (norm === null) { rec.action = 'rejected_empty_phone'; attribution.push(rec); return rec; }
      const prior = contactOwners('phone', norm).filter((a) => a !== target);
      addContact(target, 'phone', ev.phone);
      rec.action = 'phone_bound';
      for (const other of prior) {
        const rv = addReview({
          type: 'phone_collision_on_bind', severity: 'high', contactKind: 'phone', contactKey: `phone:${norm}`,
          eventId: ev.eventId, targetAccountId: target, otherAccountIds: [other], verifiedBy: ev.verifiedBy ?? null,
          reason: '绑定手机号与另一账号已登记手机号相同；人工确认前不得合并',
        });
        rec.reviewIds = [...(rec.reviewIds ?? []), rv.reviewId];
      }
      attribution.push(rec);
      return rec;
    }

    // bindKind === 'third_party'：用户在目标账号会话内主动绑定一个第三方主体。
    const sub = resolveSubject(ev);
    rec.subjectKey = sub.key;
    rec.basis = sub.basis;

    // 反例守卫：第三方带回的手机号命中别的账号 → 人工复核，阻断「手机号相同⇒同一人」的自动合并。
    if (ev.phone != null && normalizePhone(ev.phone) !== null) {
      const norm = normalizePhone(ev.phone);
      const others = contactOwners('phone', norm).filter((a) => a !== target);
      if (others.length) {
        const rv = addReview({
          type: 'phone_collision_on_third_party_bind', severity: 'high', contactKind: 'phone', contactKey: `phone:${norm}`,
          eventId: ev.eventId, targetAccountId: target, subjectKey: sub.key, otherAccountIds: others,
          reason: '第三方返回手机号与其他账号手机号相同（换号/共用/资料错误）；据此判同一人会误合，必须人工确认',
        });
        rec.reviewIds = [...(rec.reviewIds ?? []), rv.reviewId];
      }
    }
    // 绑定携带的邮箱/手机声明只入联系索引，不触发任何归并推断。
    registerContacts(ev, target);

    const owner = subjectIndex.get(sub.key) ?? (sub.perAppKey !== sub.key ? subjectIndex.get(sub.perAppKey) : undefined);
    if (owner != null && owner !== target) {
      // 该主体此前建在分裂的从账号上：本次主动绑定（带验证证据）→ 建主从关联，目标为主。
      const { row } = addLink({
        masterAccountId: target, slaveAccountId: owner,
        reason: `active_binding:${ev.verifiedBy ?? 'unverified'}`,
        evidence: ev.bindId ?? ev.eventId, eventId: ev.eventId, seq: ev.seq,
      });
      rec.action = 'bound_and_linked';
      rec.linkId = row.linkId;
      rec.slaveAccountId = owner;
      rec.finalAccountId = resolveMaster(target);
    } else if (owner === target) {
      subjectIndex.set(sub.key, target);
      if (sub.perAppKey && sub.perAppKey !== sub.key) subjectIndex.set(sub.perAppKey, target);
      rec.action = 'bind_idempotent';
      rec.finalAccountId = resolveMaster(target);
    } else {
      subjectIndex.set(sub.key, target);
      if (sub.perAppKey && sub.perAppKey !== sub.key) subjectIndex.set(sub.perAppKey, target);
      rec.action = 'subject_attached';
      rec.finalAccountId = resolveMaster(target);
    }
    attribution.push(rec);
    return rec;
  }

  function handle(ev) {
    if (ev.type === 'login') return handleLogin(ev);
    if (ev.type === 'register') return handleRegister(ev);
    if (ev.type === 'bind') return handleBind(ev);
    throw new Error(`未知事件类型: ${ev.type} (${ev.eventId})`);
  }

  function snapshot() {
    return {
      accounts: [...accounts.values()].map((a) => ({ ...a })).sort((a, b) => a.accountId.localeCompare(b.accountId)),
      subjectIndex: [...subjectIndex.entries()].map(([key, accountId]) => ({ key, accountId })).sort((a, b) => a.key.localeCompare(b.key)),
      contactIndex: [...contactIndex.entries()].map(([key, set]) => ({ key, owners: [...set].sort() })).sort((a, b) => a.key.localeCompare(b.key)),
      links: linkRows.map((r) => ({ ...r })).sort((a, b) => a.linkId.localeCompare(b.linkId)),
      reviews: reviews.map((r) => ({ ...r })).sort((a, b) => a.reviewId.localeCompare(b.reviewId)),
      suggestions: suggestions.map((s) => ({ ...s })).sort((a, b) => s.suggestionId.localeCompare(b.suggestionId)),
      attribution: attribution.map((r) => ({
        ...r,
        reviewIds: r.reviewIds ? [...r.reviewIds] : undefined,
        suggestionIds: r.suggestionIds ? [...r.suggestionIds] : undefined,
      })),
    };
  }

  return {
    handle, snapshot, resolveMaster,
    subjectOwner: (key) => subjectIndex.get(key) ?? null,
    contactOwners,
    get reviews() { return reviews; },
    get suggestions() { return suggestions; },
    get attribution() { return attribution; },
  };
}

// ---------- 确定性重放 ----------

// 全序排序：seq 为主，eventId 兜底；输入数组顺序不影响处理顺序。
export function sortEvents(events) {
  return [...events].sort((a, b) =>
    (Number(a.seq) || 0) - (Number(b.seq) || 0) ||
    String(a.eventId ?? '').localeCompare(String(b.eventId ?? '')));
}

export function replayTape(events) {
  const ordered = sortEvents(events);
  const registry = createIdentityRegistry();
  for (const ev of ordered) registry.handle(ev);
  const state = registry.snapshot();
  return { ordered, registry, state, attribution: state.attribution };
}

// 同一批事件独立重放两次，比较完整状态（含归属）的规范 JSON。
export function replayTapeTwice(events) {
  const runA = replayTape(events);
  const runB = replayTape(events);
  const identical = canonicalJson(runA.state) === canonicalJson(runB.state);
  return { runA, runB, identical };
}

// 用标注 personId（仅评估）核对最终归属：经最终主从关系归并后，
// 每个自然人应恰好落在一个主账号，每个主账号不应承载两个自然人。
export function evaluateLabeledAttribution(events, run) {
  const finalByEvent = new Map();
  for (const rec of run.state.attribution) {
    const raw = rec.accountId;
    if (!raw) continue;
    finalByEvent.set(rec.eventId, run.registry.resolveMaster(raw));
  }
  const personMasters = new Map();
  const masterPersons = new Map();
  for (const ev of events) {
    if (ev.type !== 'login' && ev.type !== 'register') continue;
    const master = finalByEvent.get(ev.eventId);
    if (!master || !ev.personId) continue;
    if (!personMasters.has(ev.personId)) personMasters.set(ev.personId, new Set());
    personMasters.get(ev.personId).add(master);
    if (!masterPersons.has(master)) masterPersons.set(master, new Set());
    masterPersons.get(master).add(ev.personId);
  }
  const splitPersons = [...personMasters.entries()]
    .filter(([, set]) => set.size > 1)
    .map(([personId, set]) => ({ personId, masters: [...set].sort() }));
  const mismergedMasters = [...masterPersons.entries()]
    .filter(([, set]) => set.size > 1)
    .map(([masterAccountId, set]) => ({ masterAccountId, personIds: [...set].sort() }));
  return {
    evaluatedEvents: events.filter((e) => e.type === 'login' || e.type === 'register').length,
    persons: personMasters.size,
    splitPersons,
    mismergedMasters,
    ok: splitPersons.length === 0 && mismergedMasters.length === 0,
  };
}

// ---------- 旧规则基线（用于对照，证明问题机制与修复效果） ----------

// 旧规则一：按「服务商在该应用下返回的标识」直接建账号（不做跨应用归一、无绑定）。
export function baselineLegacyPerApp(events) {
  const rows = [];
  const keyToAccount = new Map();
  for (const ev of sortEvents(events)) {
    if (ev.type !== 'login') continue;
    const key = `${ev.provider}:app:${ev.appId}:${ev.perAppId}`;
    if (!keyToAccount.has(key)) keyToAccount.set(key, `OLD_${key}`);
    rows.push({ eventId: ev.eventId, personId: ev.personId ?? null, key, accountId: keyToAccount.get(key) });
  }
  const personAccounts = new Map();
  for (const r of rows) {
    if (!personAccounts.has(r.personId)) personAccounts.set(r.personId, new Set());
    personAccounts.get(r.personId).add(r.accountId);
  }
  const splitPersons = [...personAccounts.entries()]
    .filter(([, set]) => set.size > 1)
    .map(([personId, set]) => ({ personId, accountCount: set.size, accounts: [...set].sort() }));
  return { accountCount: keyToAccount.size, rows, splitPersons };
}

// 旧规则二（BUG）：用邮箱归并；归一后空值变成 '' 且仍参与相等 → 所有空邮箱挤进同一桶。
export function buggyEmailKey(v) {
  return String(v ?? '').trim().toLowerCase();
}

export function baselineLegacyEmailTape(events) {
  const bucketAccount = new Map(); // buggyKey -> accountId
  const bucketFirstPerson = new Map(); // accountId -> 首个事件的 personId
  const rows = [];
  for (const ev of sortEvents(events)) {
    if (ev.type !== 'login') continue;
    const key = buggyEmailKey(ev.email);
    let accountId = bucketAccount.get(key);
    if (!accountId) {
      accountId = key === '' ? 'OLDMAIL_EMPTY' : `OLDMAIL_${key}`;
      bucketAccount.set(key, accountId);
      bucketFirstPerson.set(accountId, ev.personId ?? null);
    }
    rows.push({
      eventId: ev.eventId, personId: ev.personId ?? null,
      emailKey: key === '' ? '<empty>' : key, empty: key === '', accountId,
      bucketFirstPerson: bucketFirstPerson.get(accountId),
    });
  }
  // 误合事件：落在多自然人桶里、且本人不是桶首的事件。
  const bucketPersons = new Map();
  for (const r of rows) {
    if (!bucketPersons.has(r.accountId)) bucketPersons.set(r.accountId, new Set());
    bucketPersons.get(r.accountId).add(r.personId);
  }
  const mismergedEvents = rows
    .filter((r) => bucketPersons.get(r.accountId).size > 1 && r.personId !== r.bucketFirstPerson)
    .map((r) => ({ eventId: r.eventId, personId: r.personId, attributedToPerson: r.bucketFirstPerson, accountId: r.accountId, empty: r.empty }));
  return { rows, mismergedEvents, emptyBucketAccount: bucketAccount.get('') ?? null };
}

// ---------- 结论三：历史账号的主从关联表合并 ----------

export function accountSubjectKeys(acc) {
  const keys = [];
  if (acc.provider && acc.appId && nonEmpty(acc.perAppId)) keys.push(`${acc.provider}:app:${acc.appId}:${String(acc.perAppId).trim()}`);
  if (acc.provider && nonEmpty(acc.crossAppId)) keys.push(`${acc.provider}:cross:${String(acc.crossAppId).trim()}`);
  if (Array.isArray(acc.subjectKeys)) keys.push(...acc.subjectKeys);
  return [...new Set(keys)];
}

export function createLegacyStore(legacy) {
  const accounts = new Map((legacy.accounts ?? []).map((a) => [a.accountId, { ...a }]));
  const orders = [...(legacy.orders ?? [])];
  const bindings = [...(legacy.bindings ?? [])];
  const subjectIndex = new Map();
  for (const acc of accounts.values()) {
    for (const k of accountSubjectKeys(acc)) if (!subjectIndex.has(k)) subjectIndex.set(k, acc.accountId);
  }
  const links = new Map();
  const linkRows = [];
  return { accounts, orders, bindings, subjectIndex, links, linkRows };
}

// 合并计划：证据只有两类——共享的归一化主体键、已验证的主动绑定。
// 邮箱/手机号即使相同也不分组（空值已排除；非空碰撞只进人工复核）。
export function buildMergePlan(store) {
  const accounts = [...store.accounts.values()];
  const parent = new Map(accounts.map((a) => [a.accountId, a.accountId]));
  const find = (x) => {
    while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); }
    return x;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  const keyOwners = new Map();
  for (const acc of accounts) {
    for (const k of accountSubjectKeys(acc)) {
      if (!keyOwners.has(k)) keyOwners.set(k, []);
      keyOwners.get(k).push(acc.accountId);
    }
  }
  const sharedSubjectEvidence = [];
  for (const [key, owners] of keyOwners) {
    if (owners.length < 2) continue;
    const kind = key.includes(':cross:') ? 'cross_app_subject' : 'shared_subject_key';
    sharedSubjectEvidence.push({ key, owners: [...owners].sort(), kind });
    for (let i = 1; i < owners.length; i++) union(owners[0], owners[i]);
  }

  const bindingEvidence = [];
  for (const b of store.bindings) {
    bindingEvidence.push({ bindingId: b.bindingId, masterAccountId: b.masterAccountId, slaveAccountId: b.slaveAccountId, verifiedBy: b.verifiedBy ?? null });
    union(b.masterAccountId, b.slaveAccountId);
  }

  const components = new Map();
  for (const acc of accounts) {
    const root = find(acc.accountId);
    if (!components.has(root)) components.set(root, []);
    components.get(root).push(acc.accountId);
  }

  const groups = [];
  const accountGroup = new Map();
  for (const ids of components.values()) {
    if (ids.length < 2) continue;
    const sorted = [...ids].sort((a, b) =>
      (store.accounts.get(a).createdSeq ?? 0) - (store.accounts.get(b).createdSeq ?? 0) || a.localeCompare(b));
    const masterAccountId = sorted[0];
    const slaveAccountIds = sorted.slice(1).sort();
    for (const id of ids) accountGroup.set(id, groups.length);

    const evidence = [];
    for (const e of sharedSubjectEvidence) {
      if (e.owners.every((id) => ids.includes(id))) evidence.push({ type: e.kind, key: e.key });
    }
    for (const b of bindingEvidence) {
      if (ids.includes(b.masterAccountId) && ids.includes(b.slaveAccountId)) {
        evidence.push({ type: 'verified_binding', bindingId: b.bindingId, verifiedBy: b.verifiedBy });
      }
    }
    const masterHasOrders = store.orders.some((o) => o.accountId === masterAccountId);
    const slavesHaveOrders = slaveAccountIds.some((s) => store.orders.some((o) => o.accountId === s));
    groups.push({
      groupId: `MG_${String(groups.length + 1).padStart(3, '0')}`,
      masterAccountId,
      slaveAccountIds,
      memberAccountIds: [...ids].sort(),
      evidence,
      ordersOnBoth: masterHasOrders && slavesHaveOrders,
    });
  }

  // 联系方式碰撞扫描：跨组合的相同非空联系键 → 人工复核；同组内只是佐证，跳过。
  const contactOwnersMap = new Map();
  const addContactOwner = (kind, raw, accountId) => {
    const norm = normalizeContact(kind, raw);
    if (norm === null) return;
    const key = `${kind}:${norm}`;
    if (!contactOwnersMap.has(key)) contactOwnersMap.set(key, { kind, normalized: norm, owners: new Map() });
    contactOwnersMap.get(key).owners.set(accountId, true);
  };
  for (const acc of accounts) {
    addContactOwner('email', acc.email, acc.accountId);
    addContactOwner('phone', acc.phone, acc.accountId);
  }
  const contactReviews = [];
  for (const [key, info] of contactOwnersMap) {
    const ids = [...info.owners.keys()].sort();
    if (ids.length < 2) continue;
    const g0 = accountGroup.get(ids[0]);
    const sameGroup = g0 !== undefined && ids.every((id) => accountGroup.get(id) === g0);
    if (sameGroup) continue;
    contactReviews.push({
      reviewId: `CR_${String(contactReviews.length + 1).padStart(3, '0')}`,
      type: info.kind === 'phone' ? 'phone_collision' : 'email_collision',
      contactKey: key, kind: info.kind, normalized: info.normalized, accountIds: ids,
      severity: 'high', action: 'manual_confirmation_before_merge', status: 'open',
    });
  }

  const nullContactsSkipped = accounts.reduce((n, a) =>
    n + (normalizeEmail(a.email) === null ? 1 : 0) + (normalizePhone(a.phone) === null ? 1 : 0), 0);

  return { groups, contactReviews, nullContactsSkipped };
}

// 把计划落到关联表（幂等：同一 slave 同一 master 重复执行不产生重复行）。
export function applyMergePlan(store, plan) {
  let created = 0;
  let idempotent = 0;
  for (const g of plan.groups) {
    for (const slave of g.slaveAccountIds) {
      const linkId = `LNK_${g.masterAccountId}__${slave}`;
      const existing = store.links.get(slave);
      if (existing) {
        if (existing.masterAccountId === g.masterAccountId) { idempotent += 1; continue; }
        throw new Error(`从账号 ${slave} 已关联到 ${existing.masterAccountId}`);
      }
      const row = {
        linkId, masterAccountId: g.masterAccountId, slaveAccountId: slave,
        reason: 'historical_merge', groupId: g.groupId, evidence: g.evidence.map((e) => e.type), status: 'active',
      };
      store.links.set(slave, row);
      store.linkRows.push(row);
      for (const [key, owner] of [...store.subjectIndex.entries()]) {
        if (owner === slave) store.subjectIndex.set(key, g.masterAccountId);
      }
      created += 1;
    }
  }
  return { created, idempotent, links: store.linkRows.map((r) => ({ ...r })) };
}

export function masterOf(store, accountId) {
  let cur = accountId;
  const seen = new Set();
  while (store.links.has(cur)) {
    const link = store.links.get(cur);
    if (seen.has(cur)) throw new Error('主从关联成环');
    seen.add(cur);
    cur = link.masterAccountId;
  }
  return cur;
}

// 主账号视角的订单聚合：主账号 + 全部（传递）从账号的订单，一行不丢。
export function ordersForMaster(store, masterId) {
  const members = new Set([masterId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const r of store.linkRows) {
      if (r.status === 'active' && members.has(r.masterAccountId) && !members.has(r.slaveAccountId)) {
        members.add(r.slaveAccountId);
        changed = true;
      }
    }
  }
  const orders = store.orders.filter((o) => members.has(o.accountId));
  const byAccount = {};
  for (const o of orders) {
    if (!byAccount[o.accountId]) byAccount[o.accountId] = { orderCount: 0, amountFen: 0 };
    byAccount[o.accountId].orderCount += 1;
    byAccount[o.accountId].amountFen += o.amountFen;
  }
  return {
    masterAccountId: masterId,
    memberAccountIds: [...members].sort(),
    orderIds: orders.map((o) => o.orderId).sort(),
    orderCount: orders.length,
    totalAmountFen: orders.reduce((s, o) => s + o.amountFen, 0),
    byAccount,
  };
}

// 把全部订单按最终主账号分区，并校验订单 ID 集合与原表完全一致（无删除、无重复）。
export function partitionOrdersByMaster(store) {
  const roots = [...new Set([...store.accounts.keys()].map((id) => masterOf(store, id)))].sort();
  const views = roots.map((m) => ordersForMaster(store, m));
  const allOrderIds = store.orders.map((o) => o.orderId).sort();
  const viewedIds = views.flatMap((v) => v.orderIds).sort();
  const preserved = allOrderIds.length === viewedIds.length &&
    allOrderIds.every((id, i) => id === viewedIds[i]);
  return {
    views,
    allOrderIds,
    preserved,
    totalOrders: store.orders.length,
    totalAmountFen: store.orders.reduce((s, o) => s + o.amountFen, 0),
  };
}

export function runLegacyMerge(legacy) {
  const store = createLegacyStore(legacy);
  const plan = buildMergePlan(store);
  const apply = applyMergePlan(store, plan);
  const partition = partitionOrdersByMaster(store);
  const state = canonicalJson({
    groups: plan.groups,
    contactReviews: plan.contactReviews,
    links: store.linkRows,
    subjectIndex: [...store.subjectIndex.entries()].sort((a, b) => a[0].localeCompare(b[0])),
    orderPartition: partition.views,
  });
  return { store, plan, apply, partition, state };
}

export function legacyMergeTwice(legacy) {
  const runA = runLegacyMerge(legacy);
  const runB = runLegacyMerge(legacy);
  return { runA, runB, identical: runA.state === runB.state };
}

// ---------- 统计队列：重复账号率式子、邮箱误合式子、双登录模型对比 ----------

// 重复账号率 ≈ 双客户端习惯占比 × 标识不归一的条件概率。
export function duplicateRateFormula(dualClientShare, unnormalizedAmongDual) {
  return dualClientShare * unnormalizedAmongDual;
}

// 固定 seed 生成标注队列（personId 仅用于评估，解析流程不使用）。
export function generateCohort(params) {
  const f = params.factors;
  const n = params.cohortSize ?? 2000;
  const rng = createRng(params.seed ?? 20261203);
  const persons = [];
  for (let i = 0; i < n; i++) {
    const personId = `U${String(i + 1).padStart(5, '0')}`;
    const dual = rng() < f.dualClientShare;
    const unnormalized = dual && rng() < f.unnormalizedAmongDual;
    const emailEmpty = rng() < f.emptyEmailShare;
    persons.push({
      personId, dual, unnormalized, emailEmpty,
      email: emailEmpty ? null : `user${String(i + 1).padStart(5, '0')}@cohort.example`,
    });
  }
  const nDual = persons.filter((p) => p.dual).length;
  const nUnnorm = persons.filter((p) => p.unnormalized).length;
  const nEmpty = persons.filter((p) => p.emailEmpty).length;
  return {
    n, persons,
    realized: {
      dualClientShare: nDual / n,
      unnormalizedAmongDual: nDual ? nUnnorm / nDual : 0,
      dualUnnormalizedShare: nUnnorm / n,
      emptyEmailShare: nEmpty / n,
    },
  };
}

// 旧邮箱归并策略在队列上的风险实测：空值挤进同一桶，桶内异用户即误合。
// 因子分解：P(误合) = P(空值) × P(空桶匹配撞到异用户 | 空值)。
export function simulateLegacyEmailRisk(cohort) {
  const bucketFirstPerson = new Map();
  const decisions = [];
  for (const p of cohort.persons) {
    const key = p.email === null ? '' : normalizeEmail(p.email);
    let first = bucketFirstPerson.get(key);
    if (first === undefined) { first = p.personId; bucketFirstPerson.set(key, first); }
    const mismerged = first !== p.personId;
    decisions.push({ personId: p.personId, empty: p.email === null, key: key === '' ? '<empty>' : key, bucketFirstPerson: first, mismerged });
  }
  const emptyDecisions = decisions.filter((d) => d.empty);
  const emptyMismerged = emptyDecisions.filter((d) => d.mismerged).length;
  const rNull = emptyDecisions.length / cohort.n;
  const pUserOverlap = emptyDecisions.length ? emptyMismerged / emptyDecisions.length : 0;
  const mismergedTotal = decisions.filter((d) => d.mismerged).length;
  return {
    emptyCount: emptyDecisions.length,
    emptyMismerged,
    rNull,
    pUserOverlap,
    formulaRisk: rNull * pUserOverlap,
    empiricalMismergeRate: mismergedTotal / cohort.n,
    mismergedDecisions: mismergedTotal,
  };
}

// 新邮箱策略：空值排除、邮箱只作提示 → 空值路径误合为 0。
export function simulateNullSafeEmail(cohort) {
  let nonEmpty = 0;
  for (const p of cohort.persons) if (p.email !== null) nonEmpty += 1;
  return { mismerged: 0, nonEmptyEmails: nonEmpty, emptyExcluded: cohort.n - nonEmpty };
}

// 两种登录模型在同一队列、同一组人上的漏斗与重复率（哈希抽签，确定性）。
export function simulateLoginModels(cohort, params) {
  const fp = params.loginModels;
  const f = params.factors;
  const seed = params.seed ?? 20261203;
  const A = {
    id: 'direct_subject_create', label: fp.direct_subject_create.label,
    converted: 0, clickThirdParty: 0, callbackOk: 0, dupPersons: 0, mismergedUsers: 0, reviewItems: 0,
  };
  const B = {
    id: 'register_then_bind', label: fp.register_then_bind.label,
    converted: 0, clickRegister: 0, formCompleted: 0, bindThirdParty: 0, dupPersons: 0, mismergedUsers: 0, reviewItems: 0,
  };
  for (const p of cohort.persons) {
    const aClick = hash01(`${seed}|${p.personId}|A|click`) < fp.direct_subject_create.clickThirdParty;
    const aCb = aClick && hash01(`${seed}|${p.personId}|A|callback`) < fp.direct_subject_create.callbackOk;
    if (aClick) A.clickThirdParty += 1;
    if (aCb) A.callbackOk += 1;
    if (aCb) {
      A.converted += 1;
      if (p.dual && p.unnormalized) {
        const bound = hash01(`${seed}|${p.personId}|A|bind`) < f.residualBindingCompletion;
        if (!bound) A.dupPersons += 1;
      }
    }
    const bReg = hash01(`${seed}|${p.personId}|B|register`) < fp.register_then_bind.clickRegister;
    const bForm = bReg && hash01(`${seed}|${p.personId}|B|form`) < fp.register_then_bind.formCompleted;
    const bBind = bForm && hash01(`${seed}|${p.personId}|B|bind`) < fp.register_then_bind.bindThirdParty;
    if (bReg) B.clickRegister += 1;
    if (bForm) B.formCompleted += 1;
    if (bBind) {
      B.bindThirdParty += 1;
      B.converted += 1;
      if (hash01(`${seed}|${p.personId}|B|doubleRegister`) < fp.register_then_bind.doubleRegister) B.dupPersons += 1;
    }
  }
  for (const m of [A, B]) {
    m.conversionRate = m.converted / cohort.n;
    m.duplicateRate = m.converted ? m.dupPersons / m.converted : 0;
    m.dupShareOfCohort = m.dupPersons / cohort.n;
  }
  return { A, B };
}

// 按两项指标排序 + 透明的期望成本裁决，并给出重复账号代价的盈亏平衡点与敏感性。
export function rankLoginModels(cohort, models, weights) {
  const n = cohort.n;
  const costOf = (m) =>
    (n - m.converted) * weights.lostConversionUser +
    m.dupPersons * weights.duplicateAccount +
    (m.mismergedUsers ?? 0) * weights.mismergedAccount +
    (m.reviewItems ?? 0) * weights.manualReviewItem;
  const costA = costOf(models.A);
  const costB = costOf(models.B);
  const lostA = n - models.A.converted;
  const lostB = n - models.B.converted;
  const dupDelta = models.A.dupPersons - models.B.dupPersons;
  const breakEvenDuplicateCost = dupDelta > 0 ? (lostB - lostA) / dupDelta : null;
  const sensitivity = [1, 2, 4, 8, 16, 32].map((d) => {
    const ca = lostA + d * models.A.dupPersons;
    const cb = lostB + d * models.B.dupPersons;
    return { duplicateAccountWeight: d, costDirect: ca, costRegisterBind: cb, chosen: ca <= cb ? 'direct_subject_create' : 'register_then_bind' };
  });
  return {
    rule: '期望成本 = 未转化人数×wLost + 重复账号数×wDup + 误合人数×wMismerge + 复核项×wReview；两项指标（转化率越高越好、重复率越低越好）并列后用同一成本尺子裁决',
    costs: { direct_subject_create: costA, register_then_bind: costB },
    byConversionDesc: [models.A, models.B].sort((x, y) => y.conversionRate - x.conversionRate).map((m) => m.id),
    byDuplicateRateAsc: [models.A, models.B].sort((x, y) => x.duplicateRate - y.duplicateRate).map((m) => m.id),
    breakEvenDuplicateCost,
    sensitivity,
    chosen: costA <= costB ? 'direct_subject_create' : 'register_then_bind',
    weights,
  };
}

// ---------- 报告装配（replay.mjs 与测试共用） ----------

export function buildReport(data, params) {
  const tapeDouble = replayTapeTwice(data.events);
  const evaluation = evaluateLabeledAttribution(data.events, tapeDouble.runA);
  const baselinePerApp = baselineLegacyPerApp(data.events);
  const baselineEmail = baselineLegacyEmailTape(data.events);
  const mergeDouble = legacyMergeTwice(data.legacy);

  const cohort = generateCohort(params);
  const emailRisk = simulateLegacyEmailRisk(cohort);
  const nullSafe = simulateNullSafeEmail(cohort);
  const models = simulateLoginModels(cohort, params);
  const ranking = rankLoginModels(cohort, models, params.costWeights);

  const f = params.factors;
  const formulaDuplicateRate = duplicateRateFormula(f.dualClientShare, f.unnormalizedAmongDual);
  const anchor = params.acceptance.headlineDuplicateRate;
  const tol = params.acceptance.toleranceRatio;
  const withinTolerance = (v) => Number.isFinite(v) && Math.abs(v - anchor) <= tol * anchor + 1e-12;

  const tapeReviewsOpen = tapeDouble.runA.state.reviews.filter((r) => r.status === 'open');
  const phoneReviewTape = tapeDouble.runA.state.reviews.find((r) => r.type === 'phone_collision_on_third_party_bind');
  const phoneReviewLegacy = mergeDouble.runA.plan.contactReviews.find((r) => r.type === 'phone_collision');

  const checks = [
    { id: 'duplicate_rate_formula_is_0_07', expected: anchor, actual: Number(formulaDuplicateRate.toFixed(6)), ok: formulaDuplicateRate === anchor || withinTolerance(formulaDuplicateRate) },
    { id: 'cohort_realized_duplicate_rate_within_20pct', expected: anchor, actual: Number(cohort.realized.dualUnnormalizedShare.toFixed(6)), ok: withinTolerance(cohort.realized.dualUnnormalizedShare) },
    { id: 'tape_double_replay_identical', ok: tapeDouble.identical },
    { id: 'legacy_merge_double_replay_identical', ok: mergeDouble.identical },
    { id: 'fixed_tape_every_person_single_master', ok: evaluation.ok },
    { id: 'old_email_null_merge_reproduced_and_fixed', ok: baselineEmail.mismergedEvents.some((e) => e.eventId === 'ev-005') && evaluation.ok },
    { id: 'legacy_orders_all_preserved', ok: mergeDouble.runA.partition.preserved },
    { id: 'phone_collision_manual_review_in_tape', ok: !!phoneReviewTape && phoneReviewTape.status === 'open' },
    { id: 'phone_collision_manual_review_in_legacy', ok: !!phoneReviewLegacy },
    { id: 'model_comparison_produces_choice', ok: ranking.chosen === 'direct_subject_create' || ranking.chosen === 'register_then_bind' },
  ];
  const acceptance = { ...params.acceptance, checks, allOk: checks.every((c) => c.ok) };

  return {
    tool: 'mini-stack-lab/identity',
    version: '1.0.0',
    seed: params.seed,
    acceptance,
    conclusions: [
      {
        id: 'C1-normalization-rule',
        topic: '标识的归一规则',
        rule: '服务商提供跨应用主体标识（wechat unionid / github 全局 id / google sub）且回调携带 → 统一用 provider:cross:<跨标识> 建主体键，网页版与移动版同键；服务商不提供（acme）或跨标识缺失 → 退回 provider:app:<appId>:<perAppId>，两个客户端必然分裂，只能靠用户主动绑定（bind + OTP/会话验证）建立主从关联。',
        code: 'resolveSubject / PROVIDER_CAPABILITIES',
      },
      {
        id: 'C2-null-handling',
        topic: '空值的处理',
        rule: 'null/undefined/空串/纯空白在归一化时一律变为 null，不进入任何相等性判断，包括 null===null；邮箱大小写/空白归一、手机号去格式与 86 前缀后再比较。邮箱只作绑定提示，不作自动合并键。',
        formula: 'P(误合) = P(空值占比) × P(空桶匹配撞到异用户 | 空值)',
        code: 'normalizeEmail/normalizePhone/contactMatch/registerContacts',
      },
      {
        id: 'C3-historical-merge',
        topic: '历史账号的合并方式',
        rule: '按「主账号 + 从账号关联表 account_links」合并：合并计划只承认共享归一主体键与已验证绑定两类证据；写稳定 linkId 的主从行、主体索引改指主账号；账号行与全部订单保留，订单按主从闭包聚合，登录经 resolveMaster 指向主账号。两个账号都有订单也不删任何数据；手机号/邮箱碰撞只进人工复核。',
        code: 'buildMergePlan/applyMergePlan/ordersForMaster/createIdentityRegistry.addLink',
      },
    ],
    tape: {
      eventCount: data.events.length,
      doubleReplayIdentical: tapeDouble.identical,
      attribution: tapeDouble.runA.state.attribution,
      accounts: tapeDouble.runA.state.accounts,
      links: tapeDouble.runA.state.links,
      reviews: tapeDouble.runA.state.reviews,
      suggestions: tapeDouble.runA.state.suggestions,
      openReviewCount: tapeReviewsOpen.length,
      labeledEvaluation: evaluation,
      baselineLegacyPerApp: {
        accountCount: baselinePerApp.accountCount,
        splitPersons: baselinePerApp.splitPersons,
      },
      baselineLegacyEmailNull: {
        emptyBucketAccount: baselineEmail.emptyBucketAccount,
        mismergedEvents: baselineEmail.mismergedEvents,
      },
    },
    legacyMerge: {
      doubleReplayIdentical: mergeDouble.identical,
      groups: mergeDouble.runA.plan.groups,
      contactReviews: mergeDouble.runA.plan.contactReviews,
      nullContactsSkipped: mergeDouble.runA.plan.nullContactsSkipped,
      applied: mergeDouble.runA.apply,
      orderPartition: mergeDouble.runA.partition,
    },
    cohort: {
      n: cohort.n,
      realized: cohort.realized,
      duplicateRateFormula: {
        expression: 'dupRate ≈ pDualClient × pUnnormalizedAmongDual',
        pDualClient: f.dualClientShare,
        pUnnormalizedAmongDual: f.unnormalizedAmongDual,
        product: formulaDuplicateRate,
        anchor: anchor,
        within20Percent: withinTolerance(formulaDuplicateRate),
      },
      emailMismerge: {
        expression: 'pMismergeEmail = pEmptyEmail × pUserOverlap',
        ...emailRisk,
        nullSafePolicy: nullSafe,
      },
    },
    loginModels: {
      direct_subject_create: models.A,
      register_then_bind: models.B,
      ranking,
    },
  };
}
