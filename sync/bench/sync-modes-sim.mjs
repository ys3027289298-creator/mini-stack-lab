// 三种多端购物车方案的确定性对照模型（无随机、无墙钟）。
// 运行：node sync/bench/sync-modes-sim.mjs
// 同一组设备事件，分别模拟：本地各存一份 / 实时推送 / 结算时合并（带墓碑）/
// 结算时合并但删除不标记（反例）/ 服务端 LWW + 本地缓存（本仓库采用）。
import { createServerCart, mergeCartStates } from '../src/sync.mjs';

// 脚本化事件：t 为逻辑秒，at 作为 LWW 时间戳
const events = [
  { t: 1, device: 'P', type: 'add', key: 'X', sku: 'X', qty: 1, priceCents: 3990 },
  { t: 2, device: 'P', type: 'add', key: 'Y', sku: 'Y', qty: 1, priceCents: 1990 },
  { t: 10, device: 'W', type: 'remove', key: 'X' },
  { t: 12, device: 'P', type: 'add', key: 'Z', sku: 'Z', qty: 1, priceCents: 5990 },
];
const CHECKOUT_T = 20; // 网页在 t=20 结算
const RTT_S = 0.2; // 实时通道双向延迟量级

const yuan = (c) => (c / 100).toFixed(2);
const sumLines = (lines) => lines.reduce((a, l) => a + l.priceCents * l.qty, 0);
const keysOf = (state) => Object.values(state).filter((e) => !e.deleted).map((e) => e.key).sort();

// 设备本地状态：add 写活信封，remove 按模式决定写墓碑还是物理删除
function localState(events, device, { tombstone }) {
  const state = {};
  for (const ev of events.filter((e) => e.device === device)) {
    if (ev.type === 'add') {
      state[ev.key] = { key: ev.key, sku: ev.sku, qty: ev.qty, priceCents: ev.priceCents, deleted: false, at: ev.t, node: device };
    } else if (ev.type === 'remove') {
      if (tombstone) state[ev.key] = { key: ev.key, deleted: true, at: ev.t, node: device };
      else delete state[ev.key]; // 物理删除：key 直接消失
    }
  }
  return state;
}

const P_local = localState(events, 'P', { tombstone: true });
const W_local_tomb = localState(events, 'W', { tombstone: true });
const W_local_phys = localState(events, 'W', { tombstone: false });

const rows = [];

// 1) 本地各存一份：没有任何跨端传播，网页只有自己的本地车（本次脚本里 W 没有加购）
const wOnlyLocal = W_local_phys;
rows.push({
  mode: '本地各存一份',
  webKeys: keysOf(wOnlyLocal),
  webTotal: sumLines(Object.values(wOnlyLocal).filter((e) => !e.deleted).map((e) => ({ ...e }))),
  xDeleted: 'na', // W 的本地车里从来没有 X，谈不上删除
  staleWindow: '永久不同步',
  offline: '支持且最快',
  deleteProp: '不跨端',
});

// 2) 实时同步：每个 mutation 立即写服务端并推给在线端（延迟 RTT 量级，远小于 20s）
const realtimeServer = createServerCart();
for (const ev of events) {
  if (ev.type === 'add') realtimeServer.upsertLine(ev, { at: ev.t, node: ev.device });
  else realtimeServer.removeLine(ev.key, { at: ev.t, node: ev.device });
}
rows.push({
  mode: '实时推送(WebSocket)',
  webKeys: realtimeServer.lines().map((l) => l.key).sort(),
  webTotal: sumLines(realtimeServer.lines()),
  xDeleted: realtimeServer.get('X')?.deleted === true,
  staleWindow: `约 ${RTT_S}s（单程 0.1s）`,
  offline: '需断线重连/队列',
  deleteProp: '墓碑即时传播',
});

// 3) 结算时合并 + 墓碑：两端各自本地写，t=20 网页结算时才做一次 LWW 合并
const mergedAtCheckout = mergeCartStates(P_local, W_local_tomb);
const mergedLines = Object.values(mergedAtCheckout).filter((e) => !e.deleted);
rows.push({
  mode: '结算时合并(带墓碑)',
  webKeys: mergedLines.map((e) => e.key).sort(),
  webTotal: sumLines(mergedLines),
  xDeleted: mergedAtCheckout.X?.deleted === true,
  staleWindow: '最长=两次同步间隔（本脚本 Z 滞后 8s）',
  offline: '支持',
  deleteProp: '结算合并时按时间传播',
});

// 4) 结算时合并但删除只做物理删除（反例）：W 本地没有 X key，
//    而逐 key 合并保留单边 key，P 的旧加购 X 原样进入结算车
const mergedNoTomb = mergeCartStates(P_local, W_local_phys);
const revivedLines = Object.values(mergedNoTomb).filter((e) => !e.deleted);
rows.push({
  mode: '结算时合并(删除无标记)',
  webKeys: revivedLines.map((e) => e.key).sort(),
  webTotal: sumLines(revivedLines),
  xDeleted: !mergedNoTomb.X || mergedNoTomb.X.deleted === true,
  staleWindow: '同结算合并',
  offline: '支持',
  deleteProp: '删除丢失，X 被旧副本带回',
});

// 5) 采用方案：服务端购物车为唯一事实源，本地缓存 + 写穿 + LWW + 墓碑
const chosen = createServerCart();
const phoneCache = mergeCartStates({}, {}); // 本地缓存初始为空
for (const ev of events) {
  if (ev.type === 'add') chosen.upsertLine(ev, { at: ev.t, node: ev.device });
  else chosen.removeLine(ev.key, { at: ev.t, node: ev.device });
}
// 网页 t=20 拉取（pull），缓存与服务端 LWW 合并
const webCache = mergeCartStates(phoneCache, chosen.state());
const chosenLines = Object.values(webCache).filter((e) => !e.deleted);
rows.push({
  mode: '服务端LWW+本地缓存(采用)',
  webKeys: chosenLines.map((e) => e.key).sort(),
  webTotal: sumLines(chosenLines),
  xDeleted: webCache.X?.deleted === true,
  staleWindow: '写穿约一个 RTT；离线走 pending 队列',
  offline: '本地缓存可写，恢复 flush',
  deleteProp: '墓碑随 LWW 收敛，不复活',
});

// 打印对照表
console.log('同一组事件：P  t=1 加 X(39.9)、t=2 加 Y(19.9)、t=12 加 Z(59.9)；W  t=10 删 X；W  t=20 结算\n');
const header = ['方案', '网页结算商品', '网页结算金额', 'X已删', '不一致窗口', '离线', '删除传播'];
const widths = [26, 16, 14, 6, 34, 18, 28];
const fmt = (cells) => cells.map((c, i) => String(c).padEnd(widths[i])).join('');
console.log(fmt(header));
console.log('-'.repeat(widths.reduce((a, b) => a + b, 0)));
for (const r of rows) {
  console.log(fmt([
    r.mode,
    r.webKeys.length ? r.webKeys.join(',') : '(空车)',
    `${r.webTotal}分 / ${yuan(r.webTotal)}元`,
    r.xDeleted === true ? '是' : r.xDeleted === false ? '否' : '无此车',
    r.staleWindow,
    r.offline,
    r.deleteProp,
  ]));
}

// 不变量断言：采用方案与带墓碑的结算合并都必须得到 {Y,Z}=7980 分且 X 已删；
// 本地各存一份网页空车；无墓碑合并复活 X=11970 分。
let failed = 0;
const expect = (name, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`); if (!cond) failed += 1; };
expect('本地各存一份：网页结算为空（题目现象）', rows[0].webTotal === 0 && rows[0].webKeys.length === 0);
expect('实时同步：网页见到 Y,Z，金额 7980 分', rows[1].webTotal === 7980 && rows[1].xDeleted === true);
expect('结算合并+墓碑：同样收敛到 Y,Z=7980', rows[2].webTotal === 7980 && rows[2].xDeleted === true);
expect('无墓碑合并：X 复活，金额 11970 分', rows[3].webTotal === 11970 && rows[3].xDeleted === false);
expect('采用方案：服务端 LWW+墓碑收敛到 Y,Z=7980', rows[4].webTotal === 7980 && rows[4].xDeleted === true);
process.exit(failed ? 1 : 0);
