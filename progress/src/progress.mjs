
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

// ---- 单调进度条：阶段内百分比、阶段间限幅跳变、时间兜底 ----

// 阶段划分：解析 → 索引 → 生成，权重和为 1
export const DEFAULT_STAGES = [
  { key: 'parse', weight: 0.2 },
  { key: 'index', weight: 0.3 },
  { key: 'generate', weight: 0.5 },
];

// 单次跳变上限（百分点）：按「用户能察觉的进度突变」的经验值取两成
export const MAX_JUMP = 20;

// 时间估算在任务完成前的显示上限（九成），避免长时间卡在 99%
export const TIME_CAP = 90;

// 纯函数：同一份任务状态重算两次，显示进度必须相同。
// 时钟不在这里面走，elapsedMs 由调用方注入。
export function rawPercent(state, stages = DEFAULT_STAGES) {
  if (state?.finished) return 100;
  let start = 0;
  let weight = 0;
  for (const s of stages) {
    if (s.key === state?.stage) { weight = s.weight; break; }
    start += s.weight;
  }
  const est = Math.max(state?.estimatedTotal ?? 0, 0);
  const ratio = est > 0 ? Math.min(1, (state?.done ?? 0) / est) : 0;
  let pct = (start + weight * ratio) * 100;
  const totalMs = state?.estimatedTotalMs ?? 0;
  if (totalMs > 0 && state?.elapsedMs != null) {
    // 工作量预估失真（如首阶段占九成时间）时按时间兜底，完成前夹到九成
    pct = Math.max(pct, Math.min(TIME_CAP, (state.elapsedMs / totalMs) * 100));
  }
  return Math.min(100, Math.max(0, pct));
}

// 带状态的跟踪器：预估总量只增不减，显示值取历史最大，单次上跳不超过 maxJump
export function createMonotonicProgress({ stages = DEFAULT_STAGES, maxJump = MAX_JUMP } = {}) {
  const estimates = new Map(); // 每个阶段的预估总量，只增不减
  let display = 0;             // 显示进度的历史最大值（浮点），对外取整
  let last = { stage: stages[0]?.key, done: 0 };
  let finished = false;

  const snap = () => ({
    state: finished ? 'done' : (display > 0 ? 'running' : 'pending'),
    percent: finished ? 100 : Math.floor(display),
    stage: last.stage,
    done: last.done ?? 0,
    estimatedTotal: estimates.get(last.stage) ?? 0,
  });

  return {
    update({ stage, done = 0, estimatedTotal, elapsedMs, estimatedTotalMs } = {}) {
      if (finished) return snap();
      if (stage != null) last.stage = stage;
      last.done = done;
      if (estimatedTotal != null) {
        // 处理中发现文件拆分等新工作量：预估只增不减
        const prev = estimates.get(last.stage) ?? 0;
        estimates.set(last.stage, Math.max(prev, estimatedTotal));
      }
      const raw = rawPercent({
        stage: last.stage, done,
        estimatedTotal: estimates.get(last.stage) ?? 0,
        elapsedMs, estimatedTotalMs,
      }, stages);
      // 单调 + 限幅：不低于历史值，单次上跳不超过 maxJump
      display = Math.max(display, Math.min(raw, display + maxJump));
      return snap();
    },
    finish() { finished = true; display = 100; return snap(); },
    snapshot: snap,
    resumeFrom(s) {
      // 断线续传：恢复显示高水位，保证重连后不倒退
      if (s?.percent >= 0 && s.percent <= 100) display = Math.max(display, s.percent);
      if (s?.stage != null) last.stage = s.stage;
      if (s?.done >= 0) last.done = s.done;
      if (s?.estimatedTotal > 0) {
        estimates.set(last.stage, Math.max(estimates.get(last.stage) ?? 0, s.estimatedTotal));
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
