
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIVITY_TYPES, isActivity, lastActivityAt, shouldAutoClose, autoCloseAt,
} from '../src/activity.mjs';

const HOUR = 3600000;
const IDLE = 72 * HOUR;

// 原题场景：承诺按静默 72h 关闭，客户第二天回复过一次
function incidentTicket() {
  const createdAt = Date.UTC(2026, 2, 2, 10); // 3 月 2 日 10:00
  return {
    id: 'T-1',
    createdAt,
    events: [
      { type: 'reply', at: createdAt + 26 * HOUR, by: 'customer' }, // 第二天 12:00 回复
    ],
  };
}

test('回复、状态变更、附件上传都算活动', () => {
  for (const type of ACTIVITY_TYPES) assert.equal(isActivity({ type, at: 1 }), true);
  assert.equal(ACTIVITY_TYPES.length, 3);
});

test('未知类型和脏时间戳不算活动，不会意外续命', () => {
  assert.equal(isActivity({ type: 'view', at: 1 }), false);
  assert.equal(isActivity({ type: 'reply', at: NaN }), false);
  assert.equal(isActivity(null), false);
});

test('最后活动时间被回复刷新，而不是停在创建时间', () => {
  const t = incidentTicket();
  assert.equal(lastActivityAt(t), t.createdAt + 26 * HOUR);
});

test('原题复现：按创建时间第三天会被误关，按最后活动则不会', () => {
  const t = incidentTicket();
  const thirdDay = t.createdAt + 71 * HOUR; // 刚过 72h 门槛前，且距回复仅 45h
  // 旧逻辑（now - 创建时间）在 t=72h 即关；新逻辑看最后活动
  const r = shouldAutoClose(t, thirdDay, { idleMs: IDLE });
  assert.equal(r.close, false);
  assert.equal(r.idleMs, 45 * HOUR);
  // 回复之后再静默满 72h 才关
  const later = t.createdAt + 26 * HOUR + IDLE + HOUR;
  assert.equal(shouldAutoClose(t, later, { idleMs: IDLE }).close, true);
});

test('附件上传和状态变更同样刷新关闭时刻', () => {
  const t = {
    createdAt: 1000,
    events: [
      { type: 'attachment', at: 1000 + 10 * HOUR },
      { type: 'status_change', at: 1000 + 20 * HOUR },
    ],
  };
  assert.equal(lastActivityAt(t), 1000 + 20 * HOUR);
});

test('自动关闭时刻：无活动则创建时间加阈值', () => {
  assert.equal(autoCloseAt({ createdAt: 1000, events: [] }, { idleMs: IDLE }), 1000 + IDLE);
});

test('自动关闭时刻随每次活动顺延', () => {
  const t = incidentTicket();
  assert.equal(autoCloseAt(t, { idleMs: IDLE }), t.createdAt + 26 * HOUR + IDLE);
});

test('活动前的空档已超阈值：在第一次续命机会之前就关闭', () => {
  const t = {
    createdAt: 0,
    events: [{ type: 'reply', at: IDLE + 10 * HOUR }],
  };
  assert.equal(autoCloseAt(t, { idleMs: IDLE }), IDLE);
});

test('同一串事件重放两次，关闭时刻完全一致（确定性）', () => {
  const t = {
    createdAt: Date.UTC(2026, 0, 1),
    events: [
      { type: 'reply', at: Date.UTC(2026, 0, 2) },
      { type: 'attachment', at: Date.UTC(2026, 0, 4) },
      { type: 'status_change', at: Date.UTC(2026, 0, 5) },
    ],
  };
  const first = autoCloseAt(t, { idleMs: IDLE });
  const shuffled = { ...t, events: [...t.events].reverse() };
  const second = autoCloseAt(shuffled, { idleMs: IDLE });
  assert.equal(first, second);
  assert.equal(first, Date.UTC(2026, 0, 5) + IDLE);
});
