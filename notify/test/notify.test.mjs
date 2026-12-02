
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createCenter, dedupeKey, aggregationWindow, windowFor,
  estimateAggregatedCount, estimateByEntity, createPipeline,
  compareDedupeStrategies, createSenderDedupe, createReceiverDedupe, averageViewInterval,
} from '../src/notify.mjs';

function clock() { let t = 0; return { now: () => t, tick: (ms) => { t += ms; } }; }

test('推送一条', () => {
  const c = createCenter();
  assert.equal(c.push({ key: 'a', title: 'x' }).merged, false);
});
test('同 key 窗口内合并', () => {
  const cl = clock();
  const c = createCenter({ now: cl.now, mergeMs: 100 });
  c.push({ key: 'a', title: 'x' });
  cl.tick(50);
  assert.equal(c.push({ key: 'a', title: 'y' }).merged, true);
  assert.equal(c.all()[0].count, 2);
});
test('窗口外同 key 被拒', () => {
  const cl = clock();
  const c = createCenter({ now: cl.now, mergeMs: 100 });
  c.push({ key: 'a' });
  cl.tick(200);
  assert.equal(c.push({ key: 'a' }).reason, 'duplicate');
});
test('不同 key 独立', () => {
  const c = createCenter();
  c.push({ key: 'a' }); c.push({ key: 'b' });
  assert.equal(c.all().length, 2);
});
test('按通道过滤', () => {
  const c = createCenter();
  c.push({ channel: 'chat' }); c.push({ channel: 'system' });
  assert.equal(c.forChannel('chat').length, 1);
});
test('通道配额截断', () => {
  const c = createCenter();
  for (let i = 0; i < 5; i++) c.push({ channel: 'chat' });
  assert.equal(c.forChannel('chat', 2).length, 2);
});
test('未读数', () => {
  const c = createCenter();
  c.push({ channel: 'chat' }); c.push({ channel: 'chat' });
  assert.equal(c.unread('chat'), 2);
});
test('标记已读后未读减少', () => {
  const c = createCenter();
  const r = c.push({ channel: 'chat' });
  c.markRead(r.id);
  assert.equal(c.unread('chat'), 0);
});
test('清空通道', () => {
  const c = createCenter();
  c.push({ channel: 'chat' }); c.push({ channel: 'sys' });
  c.clear('chat');
  assert.equal(c.all().length, 1);
});

test('唯一键由业务类型加 id 加状态定出', () => {
  assert.equal(dedupeKey({ type: 'order', id: 'o1', status: 'paid' }), 'order:o1:paid');
});
test('状态不同键不同', () => {
  assert.notEqual(dedupeKey({ type: 'order', id: 'o1', status: 'paid' }), dedupeKey({ type: 'order', id: 'o1', status: 'shipped' }));
});
test('业务类型不同键不同', () => {
  assert.notEqual(dedupeKey({ type: 'order', id: 'o1', status: 'paid' }), dedupeKey({ type: 'refund', id: 'o1', status: 'paid' }));
});
test('缺项不给键', () => {
  assert.equal(dedupeKey({ type: 'order', id: 'o1' }), null);
  assert.equal(dedupeKey({ type: 'order', id: '', status: 'paid' }), null);
  assert.equal(dedupeKey({ type: 'order', id: null, status: 'paid' }), null);
});

test('聚合窗口跟随查看间隔', () => {
  assert.equal(aggregationWindow({ viewIntervalMs: 2 * 3600_000 }), 2 * 3600_000);
});
test('窗口有下限', () => {
  assert.equal(aggregationWindow({ viewIntervalMs: 60_000 }), 15 * 60_000);
});
test('窗口有上限', () => {
  assert.equal(aggregationWindow({ viewIntervalMs: 72 * 3600_000 }), 8 * 3600_000);
});
test('非法查看间隔退回下限', () => {
  assert.equal(aggregationWindow({ viewIntervalMs: 0 }), 15 * 60_000);
});

test('交易类不聚合', () => {
  assert.equal(windowFor('transactional', { viewIntervalMs: 3600_000 }), 0);
});
test('营销类强聚合', () => {
  assert.equal(windowFor('marketing', { viewIntervalMs: 3600_000 }), 3600_000 * 4);
});

test('聚合条数按事件数除以密度', () => {
  // 每小时 5 条、窗口 2 小时，一个窗口装 10 条 → 20 条事件合成 2 条
  assert.equal(estimateAggregatedCount({ events: 20, densityPerHour: 5, windowMs: 2 * 3600_000 }), 2);
});
test('除不尽向上取整', () => {
  // 6 条事件 / 每窗 4 条 = 1.5 → 至少要 2 个窗口
  assert.equal(estimateAggregatedCount({ events: 6, densityPerHour: 2, windowMs: 2 * 3600_000 }), 2);
});
test('按实体估算与实际条数误差不超过两成', () => {
  const H = 3600_000, M = 60_000;
  const events = [];
  // 三个订单，每个 3 个状态，且每单都带两个重试
  for (let o = 1; o <= 3; o++) {
    const b = (o - 1) * 2 * H;
    events.push({ type: 'order', id: `o${o}`, status: 'paid', at: b });
    events.push({ type: 'order', id: `o${o}`, status: 'paid', at: b + M });
    events.push({ type: 'order', id: `o${o}`, status: 'shipped', at: b + H });
    events.push({ type: 'order', id: `o${o}`, status: 'delivered', at: b + 5 * H });
  }
  // 三个物流单，每单 5 条集中在一小时内
  for (let l = 1; l <= 3; l++) {
    const b = (l - 1) * H;
    [0, 12, 25, 50, 75].forEach((d, i) => events.push({ type: 'shipping', id: `L${l}`, status: `hop${i}`, at: b + d * M }));
  }
  // 四条营销，每条 3 个触点
  for (let m = 1; m <= 4; m++) {
    const b = (m - 1) * H;
    [0, 30, 60].forEach((d, i) => events.push({ type: 'marketing', id: `m${m}`, status: `p${i}`, at: b + d * M }));
  }
  events.sort((a, b) => a.at - b.at);
  const cl = clock();
  const p = createPipeline({ now: cl.now, viewIntervalMs: H });
  for (const e of events) { cl.tick(Math.max(0, e.at - cl.now())); p.ingest(e); }
  p.flush();
  const est = estimateByEntity(events, { viewIntervalMs: H });
  assert.ok(Math.abs(est.total - p.all().length) / p.all().length <= 0.2, `est ${est.total} vs actual ${p.all().length}`);
});
test('不聚合则条数不变', () => {
  assert.equal(estimateAggregatedCount({ events: 5, densityPerHour: 0, windowMs: 0 }), 5);
  assert.equal(estimateAggregatedCount({ events: 5, densityPerHour: 5, windowMs: 0 }), 5);
});
test('没有事件则为零', () => {
  assert.equal(estimateAggregatedCount({ events: 0, densityPerHour: 5, windowMs: 3600_000 }), 0);
});
test('聚合不会少于一条', () => {
  assert.equal(estimateAggregatedCount({ events: 1, densityPerHour: 5, windowMs: 2 * 3600_000 }), 1);
});
test('业务别名归到交易类不聚合', () => {
  // 业务侧叫 order，不应落进 default 被聚合
  assert.equal(windowFor('order', { viewIntervalMs: 3600_000 }), 0);
  assert.equal(windowFor('payment', { viewIntervalMs: 3600_000 }), 0);
  assert.equal(windowFor('shipping', { viewIntervalMs: 3600_000 }), 3600_000);
});

test('多来源同一事件只出一条', () => {
  const p = createPipeline({ now: () => 0, viewIntervalMs: 3600_000 });
  const r1 = p.ingest({ type: 'order', id: 'o1', status: 'paid', title: '下单' });
  const r2 = p.ingest({ type: 'order', id: 'o1', status: 'paid' });
  const r3 = p.ingest({ type: 'order', id: 'o1', status: 'paid' });
  assert.equal(r1.emitted.length, 1);
  assert.equal(r2.duplicate, true);
  assert.equal(r3.duplicate, true);
  assert.equal(p.stats().duplicates, 2);
});
test('状态变化是新事件', () => {
  const p = createPipeline({ now: () => 0 });
  p.ingest({ type: 'order', id: 'o1', status: 'paid' });
  const r = p.ingest({ type: 'order', id: 'o1', status: 'shipped' });
  assert.equal(r.duplicate, false);
});
test('重试同键不重复投递', () => {
  const p = createPipeline({ now: () => 0 });
  p.ingest({ type: 'order', id: 'o1', status: 'paid' });
  const again = p.ingest({ type: 'order', id: 'o1', status: 'paid' });
  assert.equal(again.duplicate, true);
  assert.equal(p.all().length, 1);
});
test('交易类逐条即时', () => {
  const cl = clock();
  const p = createPipeline({ now: cl.now, viewIntervalMs: 3600_000 });
  const a = p.ingest({ type: 'transactional', id: 't1', status: 'ok' });
  const b = p.ingest({ type: 'transactional', id: 't2', status: 'ok' });
  assert.equal(a.emitted.length, 1);
  assert.equal(b.emitted.length, 1);
  assert.equal(p.pending(), 0);
});
test('物流窗口内合成一条', () => {
  const cl = clock();
  const p = createPipeline({ now: cl.now, viewIntervalMs: 3600_000, maxMs: 8 * 3600_000 });
  p.ingest({ type: 'logistics', id: 'o1', status: 'picked' });
  cl.tick(10 * 60_000);
  p.ingest({ type: 'logistics', id: 'o1', status: 'transit' });
  assert.equal(p.all().length, 0);
  cl.tick(10 * 60_000);
  p.ingest({ type: 'logistics', id: 'o1', status: 'arrived' });
  assert.equal(p.all().length, 0);
  cl.tick(40 * 60_000);
  const out = p.ingest({ type: 'logistics', id: 'o2', status: 'picked' });
  assert.equal(out.emitted.length, 1);
  assert.equal(out.emitted[0].count, 3);
  assert.equal(out.emitted[0].statuses.length, 3);
});
test('窗口边界到点即发', () => {
  const cl = clock();
  const p = createPipeline({ now: cl.now, viewIntervalMs: 3600_000, maxMs: 8 * 3600_000 });
  p.ingest({ type: 'logistics', id: 'o1', status: 'picked' });
  cl.tick(3600_000);
  p.ingest({ type: 'logistics', id: 'o1', status: 'transit' });
  assert.equal(p.all().length, 1);
  assert.equal(p.all()[0].status, 'picked');
  assert.equal(p.pending(), 1);
});
test('聚合按业务实体不按用户', () => {
  const cl = clock();
  const p = createPipeline({ now: cl.now, viewIntervalMs: 3600_000, maxMs: 8 * 3600_000 });
  p.ingest({ type: 'logistics', id: 'a', status: 'x', user: 'u1' });
  p.ingest({ type: 'logistics', id: 'b', status: 'x', user: 'u1' });
  assert.equal(p.pending(), 2);
  p.flush();
  assert.equal(p.all().length, 2);
  assert.equal(p.all()[0].bizId, 'a');
  assert.equal(p.all()[1].bizId, 'b');
});
test('同一串事件重放两次条数一致', () => {
  const events = [
    { type: 'transactional', id: 't1', status: 'paid' },
    { type: 'logistics', id: 'o1', status: 'picked' },
    { type: 'logistics', id: 'o1', status: 'transit' },
    { type: 'logistics', id: 'o1', status: 'arrived' },
    { type: 'marketing', id: 'm1', status: 'promo' },
  ];
  const run = () => {
    const cl = clock();
    const p = createPipeline({ now: cl.now, viewIntervalMs: 3600_000 });
    for (const e of events) { p.ingest(e); cl.tick(30 * 60_000); }
    p.flush();
    return { count: p.all().length, stats: p.stats() };
  };
  const first = run();
  const second = run();
  assert.equal(first.count, second.count);
  assert.deepEqual(first.stats, second.stats);
});
test('发送前集合去重挡住重复', () => {
  const cl = clock();
  const d = createSenderDedupe({ ttlMs: 3600_000, now: cl.now });
  assert.equal(d.check('k').send, true);
  assert.equal(d.check('k').reason, 'duplicate');
  cl.tick(3600_000);
  assert.equal(d.check('k').send, true);
});
test('接收端幂等丢弃已见键', () => {
  const d = createReceiverDedupe({ maxKeys: 2 });
  assert.equal(d.accept('a'), true);
  assert.equal(d.accept('a'), false);
  d.accept('b'); d.accept('c');
  assert.equal(d.size(), 2);
});
test('两种去重按重复率与状态量排序', () => {
  const rows = compareDedupeStrategies({ attempts: 10, unique: 8, retryState: 8 });
  assert.equal(rows[0].strategy, 'sender');
  assert.equal(rows[0].duplicateRate, 0);
  assert.equal(rows[0].stateKeys, 16);
  assert.equal(rows[1].duplicateRate, 0.2);
  assert.equal(rows[1].stateKeys, 8);
});

test('平均查看间隔由已读时间算出', () => {
  const H = 3600_000;
  assert.equal(averageViewInterval([0, 2 * H, 4 * H, 7 * H]), 7 * H / 3);
});
test('同一时刻的重复查看不计入', () => {
  assert.equal(averageViewInterval([0, 0, 3600_000]), 3600_000);
});
test('少于两次查看没有间隔', () => {
  assert.equal(averageViewInterval([100]), null);
  assert.equal(averageViewInterval([]), null);
});
test('没有查看记录时窗口退回下限', () => {
  assert.equal(aggregationWindow({ viewIntervalMs: averageViewInterval([]) }), 15 * 60_000);
});

test('按状态存储量排序时也可切换', () => {
  const rows = compareDedupeStrategies({ attempts: 10, unique: 8, retryState: 8, rankBy: 'stateKeys' });
  assert.equal(rows[0].strategy, 'receiver');
  assert.equal(rows[0].stateKeys, 8);
  assert.equal(rows[0].duplicateRate, 0.2);
});
test('无重试时两种策略重复率都是零', () => {
  const rows = compareDedupeStrategies({ attempts: 10, unique: 10 });
  assert.equal(rows[0].duplicateRate, 0);
  assert.equal(rows[1].duplicateRate, 0);
  assert.equal(rows[0].stateKeys, 10);
  assert.equal(rows[1].stateKeys, 10);
});
