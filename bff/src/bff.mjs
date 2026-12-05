
// BFF 聚合：并行拉取、部分失败降级、超时熔断
export async function aggregate(sources, { timeoutMs = 50 } = {}) {
  const results = {};
  const errors = {};
  const settled = await Promise.allSettled(
    Object.entries(sources).map(([k, fn]) =>
      Promise.race([
        fn(),
        new Promise((_, rej) => setTimeout(() => rej(new Error(`timeout:${k}`)), timeoutMs)),
      ]).then((v) => ({ k, v }))
    )
  );
  for (const s of settled) {
    if (s.status === 'fulfilled') results[s.value.k] = s.value.v;
    else {
      const m = /timeout:(\w+)/.exec(s.reason?.message ?? '');
      errors[m ? m[1] : 'unknown'] = s.reason?.message ?? 'error';
    }
  }
  return { data: results, errors, ok: Object.keys(errors).length === 0 };
}

// 熔断：连续失败到阈值后短路，冷却期后放一个探测
export function createBreaker({ threshold = 3, cooldownMs = 100, now = () => Date.now() } = {}) {
  let fails = 0;
  let openedAt = 0;
  let state = 'closed';
  return {
    async run(fn) {
      if (state === 'open') {
        if (now() - openedAt < cooldownMs) return { shorted: true };
        state = 'half';
      }
      try {
        const v = await fn();
        fails = 0; state = 'closed';
        return { ok: true, value: v };
      } catch (err) {
        fails++;
        if (fails >= threshold) { state = 'open'; openedAt = now(); }
        throw err;
      }
    },
    get state() { return state; },
  };
}
