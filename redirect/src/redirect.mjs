
// 重定向：白名单、循环检测、链追踪、开放跳转防护
export function isSafeTarget(target, allowed) {
  if (!target) return false;
  // 协议相对地址 //evil.com 会被浏览器当外链，必须拒
  if (target.startsWith('//')) return false;
  if (target.startsWith('/')) return true;
  try {
    const u = new URL(target);
    return allowed.some((h) => u.hostname === h || u.hostname.endsWith('.' + h));
  } catch { return false; }
}

// 循环：跳转链里出现重复的 URL 就是环
export function detectLoop(chain) {
  const seen = new Set();
  for (const u of chain) {
    if (seen.has(u)) return { loop: true, at: u };
    seen.add(u);
  }
  return { loop: false };
}

// 跳转次数上限：超过就不再跟，直接返回最后位置
export function follow(chain, { maxHops = 5 } = {}) {
  if (chain.length > maxHops) return { ok: false, reason: 'too_many_hops', stoppedAt: chain[maxHops] };
  const l = detectLoop(chain);
  if (l.loop) return { ok: false, reason: 'loop', at: l.at };
  return { ok: true, final: chain[chain.length - 1] };
}

// 状态码：301 永久会被浏览器缓存，业务跳转该用 302/307
export function statusFor({ permanent, preserveMethod }) {
  if (permanent) return 301;
  return preserveMethod ? 307 : 302;
}
