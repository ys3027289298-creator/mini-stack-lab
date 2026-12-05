
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createVersionClock,
  isNewer,
  createVersionedStore,
  legacyIdempotencyKey,
  attemptKey,
  createConsumer,
  replay,
  reconcile,
  STRATEGIES,
  pickStrategy,
  rankStrategies,
} from '../src/event.mjs';

test('版本号随时间单调递增', () => {
  let t = 1000;
  const clock = createVersionClock({ now: () => t });
  const a = clock.value();
  t = 2000;
  const b = clock.value();
  assert.equal(b > a, true);
});

test('同一毫秒靠序列区分，不撞号', () => {
  let t = 1000;
  const clock = createVersionClock({ now: () => t });
  const a = clock.next();
  const b = clock.next();
  assert.equal(a.ts, b.ts);
  assert.equal(b.seq, a.seq + 1);
});

test('时钟回拨不产生更小的版本', () => {
  let t = 2000;
  const clock = createVersionClock({ now: () => t });
  const before = clock.value();
  t = 1500;
  const after = clock.value();
  assert.equal(after > before, true);
});

test('主流程和补偿流程各自发号也不会撞', () => {
  let t = 1000;
  const main = createVersionClock({ now: () => t });
  const comp = createVersionClock({ now: () => t });
  const v1 = main.value();
  t = 1001;
  const v2 = comp.value();
  assert.notEqual(v1, v2);
  assert.equal(v2 > v1, true);
});

test('只有版本号大于当前值才应用', () => {
  assert.equal(isNewer(2, 1), true);
  assert.equal(isNewer(1, 1), false);
  assert.equal(isNewer(1, 2), false);
});

test('后到的旧版本被拒绝，状态不回退', () => {
  const store = createVersionedStore();
  store.apply({ state: 'shipped', version: 20 });
  const r = store.apply({ state: 'warehouse_confirmed', version: 10 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'stale');
  assert.equal(store.state, 'shipped');
});

test('相同版本号也被拒绝，不会互相覆盖', () => {
  const store = createVersionedStore();
  store.apply({ state: 'paid', version: 10 });
  const r = store.apply({ state: 'paid_compensation', version: 10 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'same_version');
  assert.equal(store.state, 'paid');
});

test('同号冲突进入卡住列表，等待人工介入', () => {
  const store = createVersionedStore();
  store.apply({ state: 'paid', version: 10 });
  store.apply({ state: 'paid_compensation', version: 10 });
  assert.equal(store.stuck().length, 1);
  const r = store.override({ state: 'shipped', version: 11 });
  assert.equal(r.ok, true);
  assert.equal(store.state, 'shipped');
  assert.equal(store.stuck().length, 0);
});

test('人工解锁不能用不高于当前的版本', () => {
  const store = createVersionedStore();
  store.apply({ state: 'paid', version: 10 });
  assert.equal(store.override({ state: 'shipped', version: 10 }).ok, false);
});

test('旧幂等键把失败重试误判成重复', () => {
  const k1 = legacyIdempotencyKey('o1', 'shipped');
  const k2 = legacyIdempotencyKey('o1', 'shipped');
  assert.equal(k1, k2); // 两次不同尝试撞键，这正是线上丢消息的原因
});

test('尝试级幂等键：重试可区分，重投仍去重', () => {
  const first = attemptKey({ orderId: 'o1', originator: 'shipping', at: 1000, seq: 1 });
  const retry = attemptKey({ orderId: 'o1', originator: 'shipping', at: 2000, seq: 1 });
  const redeliver = attemptKey({ orderId: 'o1', originator: 'shipping', at: 1000, seq: 1 });
  assert.notEqual(first, retry);
  assert.equal(first, redeliver);
});

test('消费端：重投只处理一次', () => {
  const store = createVersionedStore();
  const c = createConsumer(store);
  const msg = { orderId: 'o1', originator: 'shipping', at: 1000, seq: 1, state: 'shipped', version: 20 };
  const r1 = c.handle(msg);
  const r2 = c.handle(msg);
  assert.equal(r1.duplicate, false);
  assert.equal(r2.duplicate, true);
  assert.equal(c.seenCount(), 1);
});

test('消费端：失败后再发货是两次尝试，都能进版本守卫', () => {
  const store = createVersionedStore();
  const c = createConsumer(store);
  c.handle({ orderId: 'o1', originator: 'shipping', at: 1000, seq: 1, state: 'shipped', version: 10 });
  const second = c.handle({ orderId: 'o1', originator: 'shipping', at: 2000, seq: 1, state: 'shipped', version: 11 });
  assert.equal(second.duplicate, false);
  assert.equal(store.version, 11);
});

test('消费端：旧版本乱序到达被守卫挡住', () => {
  const store = createVersionedStore();
  const c = createConsumer(store);
  c.handle({ orderId: 'o1', originator: 'shipping', at: 2000, seq: 1, state: 'shipped', version: 20 });
  const late = c.handle({ orderId: 'o1', originator: 'warehouse', at: 1000, seq: 1, state: 'warehouse_confirmed', version: 10 });
  assert.equal(late.result.reason, 'stale');
  assert.equal(store.state, 'shipped');
});

test('同一串消息乱序重放，最终状态一致', () => {
  const messages = [
    { orderId: 'o1', state: 'shipped', version: 20 },
    { orderId: 'o1', state: 'paid', version: 10 },
    { orderId: 'o1', state: 'warehouse_confirmed', version: 5 },
  ];
  const s1 = createVersionedStore();
  const s2 = createVersionedStore();
  const r1 = replay(s1, messages);
  const r2 = replay(s2, [...messages].reverse());
  assert.deepEqual({ state: r1.state, version: r1.version }, { state: r2.state, version: r2.version });
  assert.equal(r1.state, 'shipped');
});

test('对账：远端版本更新则纠正本地', () => {
  const local = createVersionedStore();
  local.apply({ state: 'paid', version: 10 });
  const r = reconcile(local, { state: 'shipped', version: 20 });
  assert.equal(r.ok, true);
  assert.equal(local.state, 'shipped');
});

test('对账：同版本状态不一致报警，不擅自覆盖', () => {
  const local = createVersionedStore();
  local.apply({ state: 'paid', version: 10 });
  const r = reconcile(local, { state: 'shipped', version: 10 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'divergent_same_version');
  assert.equal(local.state, 'paid');
});

test('对账：已是一致直接返回', () => {
  const local = createVersionedStore();
  local.apply({ state: 'shipped', version: 20 });
  const r = reconcile(local, { state: 'shipped', version: 20 });
  assert.equal(r.reason, 'in_sync');
});

test('状态多的选版本号，状态少且不要实时选对账', () => {
  assert.equal(pickStrategy({ stateCount: 8, needRealtime: false }), 'event_versioned');
  assert.equal(pickStrategy({ stateCount: 2, needRealtime: false }), 'scheduled_reconcile');
  assert.equal(pickStrategy({ stateCount: 2, needRealtime: true }), 'event_versioned');
});

test('策略排序不含到达顺序这个反例', () => {
  const ranked = rankStrategies();
  assert.equal(ranked.some((s) => s.key === 'arrival_order'), false);
  assert.equal(ranked.every((s) => s.safe), true);
});

test('看重实时性时事件驱动排在对账前面', () => {
  const ranked = rankStrategies(0.9);
  assert.equal(ranked[0].key, 'event_versioned');
});

test('反例策略被标记为不安全', () => {
  const naive = STRATEGIES.find((s) => s.key === 'arrival_order');
  assert.equal(naive.safe, false);
});
