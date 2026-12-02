
// 授权登录：state 防伪、PKCE、令牌交换、范围校验
export function createFlow({ now = () => Date.now(), ttlMs = 600000 } = {}) {
  const states = new Map();
  return {
    // state 一次一用，用完即删，防 CSRF
    issueState(redirect) {
      let h = 0x811c9dc5;
      const s = String(redirect) + now();
      for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
      const state = h.toString(16).padStart(8, '0');
      states.set(state, { redirect, expireAt: now() + ttlMs });
      return state;
    },
    consumeState(state) {
      const s = states.get(state);
      if (!s) return { ok: false, reason: 'unknown_state' };
      states.delete(state);
      if (s.expireAt <= now()) return { ok: false, reason: 'expired' };
      return { ok: true, redirect: s.redirect };
    },
    // PKCE：挑战是明文的派生，服务端只存挑战
    challenge(verifier) {
      let h = 0x811c9dc5;
      const s = String(verifier);
      for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
      return h.toString(16).padStart(8, '0');
    },
    verifyPkce(verifier, challenge) {
      return this.challenge(verifier) === challenge;
    },
  };
}

// 范围：申请的必须都在允许列表内，否则拒绝整个请求
export function checkScope(requested, allowed) {
  const req = String(requested ?? '').split(/\s+/).filter(Boolean);
  const bad = req.filter((s) => !allowed.includes(s));
  return { ok: bad.length === 0, granted: req.filter((s) => allowed.includes(s)), denied: bad };
}

// 令牌响应：缺失字段说明对方实现不合规
export function parseTokenResponse(body) {
  const issues = [];
  if (!body?.access_token) issues.push('no_access_token');
  if (body?.token_type !== 'Bearer') issues.push('bad_token_type');
  if (body?.expires_in !== undefined && typeof body.expires_in !== 'number') issues.push('bad_expires_in');
  return { ok: issues.length === 0, issues, expiresIn: body?.expires_in ?? 3600 };
}
