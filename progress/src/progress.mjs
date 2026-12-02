
// 异步任务进度：阶段推进、百分比单调、断线续传
export function createProgress(totalSteps = 100, now = () => Date.now()) {
  let done = 0;
  let state = 'pending';
  let lastAt = now();
  let reason = null;
  const snap = () => ({
    state, percent: Math.floor((done / totalSteps) * 100),
    done, total: totalSteps, reason, idleMs: now() - lastAt,
  });
  return {
    advance(n = 1) {
      if (state === 'done' || state === 'failed') return snap();
      done = Math.min(totalSteps, done + n);
      lastAt = now();
      if (done >= totalSteps) state = 'done';
      else if (state === 'pending') state = 'running';
      return snap();
    },
    fail(r) { state = 'failed'; reason = r; return snap(); },
    snapshot: snap,
    resumeFrom(s) {
      if (s?.done >= 0 && s.done <= totalSteps) {
        done = s.done;
        state = done >= totalSteps ? 'done' : 'running';
      }
      return snap();
    },
  };
}

// 完成回调只触发一次
export function createNotifier() {
  const fired = new Set();
  return {
    once(key, fn) {
      if (fired.has(key)) return false;
      fired.add(key); fn();
      return true;
    },
    has(key) { return fired.has(key); },
  };
}
