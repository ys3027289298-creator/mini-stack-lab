
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  setDefault, defaultCount, regionOk, format, mask,
  failureProbability, createAddressStore, unsafeSetDefault,
  createAddressService, createDefaultPointerStore, createSerialRunner,
} from '../src/address.mjs';

const list = [{ id: 1, isDefault: true }, { id: 2, isDefault: false }];
test('设默认成功', () => {
  assert.equal(setDefault(list, 2).ok, true);
});
test('设默认后只有一个', () => {
  const r = setDefault(list, 2);
  assert.equal(defaultCount(r.list), 1);
});
test('新的默认是原来那个', () => {
  const r = setDefault(list, 2);
  assert.equal(r.list.find((a) => a.isDefault).id, 2);
});
test('不存在的地址被拒', () => {
  assert.equal(setDefault(list, 9).reason, 'not_found');
});
const regions = [{ name: '浙江省', cities: [{ name: '杭州市', districts: ['西湖区'] }] }];
test('地区匹配', () => {
  assert.equal(regionOk({ province: '浙江省', city: '杭州市', district: '西湖区' }, regions).ok, true);
});
test('省不对', () => {
  assert.equal(regionOk({ province: '江苏省', city: '杭州市' }, regions).reason, 'bad_province');
});
test('市不对', () => {
  assert.equal(regionOk({ province: '浙江省', city: '宁波市' }, regions).reason, 'bad_city');
});
test('区不对', () => {
  assert.equal(regionOk({ province: '浙江省', city: '杭州市', district: '滨江区' }, regions).reason, 'bad_district');
});
test('格式化拼接', () => {
  assert.equal(format({ province: '浙江省', city: '杭州市', detail: 'X 路 1 号' }), '浙江省 杭州市 X 路 1 号');
});
test('缺项不产生多余空格', () => {
  assert.equal(format({ province: '浙江省', detail: 'X' }), '浙江省 X');
});
test('手机脱敏', () => {
  assert.ok(mask({ phone: '13812345678' }).phone.includes('****'));
});
test('门牌号脱敏', () => {
  assert.ok(mask({ detail: '文一西路 100 号' }).detail.includes('***'));
});

// ---- 非原子两步：中间失败留下坏状态 ----
test('旧实现：清空成功但设值失败 => 一个默认都没有', async () => {
  const store = createAddressStore({ failSteps: ['markDefault'] });
  store.seed('u1', [{ id: 1, isDefault: true }, { id: 2, isDefault: false }]);
  const r = await unsafeSetDefault(store, 'u1', 2);
  assert.equal(r.ok, false);
  assert.equal(defaultCount(store.all('u1')), 0);
});

test('旧实现：第一步失败 => 旧默认原样保留（没有设上也没有清掉）', async () => {
  const store = createAddressStore({ failSteps: ['clearDefaults'] });
  store.seed('u1', [{ id: 1, isDefault: true }, { id: 2, isDefault: false }]);
  const r = await unsafeSetDefault(store, 'u1', 2);
  assert.equal(r.ok, false);
  assert.equal(defaultCount(store.all('u1')), 1);
  assert.equal(store.all('u1').find((a) => a.isDefault).id, 1);
});

// ---- 并发：两个请求同时设不同地址，事务之间互相看不见对方的清空 ----
// 用 barrier 把四个步骤固定成 clear-A / clear-B / mark-A / mark-B 的交错
function makeAsyncStore(syncStore, barrier) {
  return {
    all: (u) => syncStore.all(u),
    seed: (u, l) => syncStore.seed(u, l),
    async clearDefaults(u) { await barrier('clear'); return syncStore.clearDefaults(u); },
    async markDefault(u, id) { await barrier('mark'); return syncStore.markDefault(u, id); },
  };
}
test('旧实现并发交错 => 两个地址都成了默认', async () => {
  const phases = { clear: 0, mark: 0 };
  const waiters = {};
  const barrier = async (name) => {
    phases[name] += 1;
    if (phases[name] === 1) {
      await new Promise((res) => { waiters[name] = res; }); // 第一个到的等第二个
    } else {
      waiters[name]?.(); // 两个都到了，一起放行
    }
  };
  const asyncStore = makeAsyncStore(createAddressStore(), barrier);
  asyncStore.seed('u1', [{ id: 1, isDefault: true }, { id: 2, isDefault: false }]);
  await Promise.all([unsafeSetDefault(asyncStore, 'u1', 1), unsafeSetDefault(asyncStore, 'u1', 2)]);
  assert.equal(defaultCount(asyncStore.all('u1')), 2);
});

test('服务版：行锁串行化同一用户，并发后恰好一个默认且为最后提交者', async () => {
  const store = createAddressStore();
  store.seed('u1', [{ id: 1, isDefault: true }, { id: 2, isDefault: false }]);
  const svc = createAddressService(store);
  const results = await Promise.all([
    svc.setDefault('u1', 1).then(() => 1),
    svc.setDefault('u1', 2).then(() => 2),
  ]);
  assert.equal(defaultCount(store.all('u1')), 1);
  assert.equal(store.all('u1').find((a) => a.isDefault).id, results.at(-1));
});

test('行锁粒度是用户行：u2 的设置不被 u1 阻塞，两边各自唯一', async () => {
  const store = createAddressStore();
  store.seed('u1', [{ id: 1, isDefault: true }]);
  store.seed('u2', [{ id: 10, isDefault: true }, { id: 20, isDefault: false }]);
  const svc = createAddressService(store);
  const [r1, r2] = await Promise.all([svc.setDefault('u1', 1), svc.setDefault('u2', 20)]);
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(store.all('u1').find((a) => a.isDefault).id, 1);
  assert.equal(store.all('u2').find((a) => a.isDefault).id, 20);
});

test('事务回滚：目标不存在时原数据一字不动', async () => {
  const store = createAddressStore();
  store.seed('u1', [{ id: 1, isDefault: true }, { id: 2, isDefault: false }]);
  const svc = createAddressService(store);
  const r = await svc.setDefault('u1', 99);
  assert.equal(r.reason, 'not_found');
  assert.equal(store.all('u1').find((a) => a.isDefault).id, 1);
});

// ---- 缓存：详情页读到旧默认，是因为写后没有失效 ----
test('设默认后连带失效读缓存，详情页立刻看到新默认', async () => {
  const store = createAddressStore();
  store.seed('u1', [{ id: 1, isDefault: true }, { id: 2, isDefault: false }]);
  const svc = createAddressService(store);
  const first = svc.getDefault('u1');
  assert.equal(first.id, 1);
  assert.equal(svc.getDefault('u1').fromCache, true); // 第二次命中缓存
  await svc.setDefault('u1', 2);
  const after = svc.getDefault('u1');
  assert.equal(after.id, 2);
  assert.equal(after.fromCache, false); // 失效后回源重建，不再是旧值
});

test('缓存失效范围只限本用户：u1 写默认不冲掉 u2 的缓存', async () => {
  const store = createAddressStore();
  store.seed('u1', [{ id: 1, isDefault: true }]);
  store.seed('u2', [{ id: 10, isDefault: true }]);
  const svc = createAddressService(store);
  svc.getDefault('u1');
  svc.getDefault('u2');
  await svc.setDefault('u1', 1);
  assert.equal(svc.getDefault('u2').fromCache, true);
});

// ---- 对照：单独的默认地址表，每用户唯一一行，结构上不可能有两条默认 ----
test('指针表：并发两次 upsert 也只留一行，指向最后一次', () => {
  const ptr = createDefaultPointerStore();
  ptr.upsert('u1', 1);
  ptr.upsert('u1', 2);
  assert.equal(ptr.size(), 1);
  assert.equal(ptr.get('u1').addressId, 2);
});

// ---- 出错概率：1-(1-p)^n，事务把 n 步并成 1 步 ----
test('失败率随步骤数上升，单步即 n=1 时等于 p', () => {
  assert.ok(Math.abs(failureProbability(1, 0.1) - 0.1) < 1e-12);
  assert.ok(failureProbability(2, 0.1) > failureProbability(1, 0.1));
  assert.ok(failureProbability(3, 0.1) > failureProbability(2, 0.1));
});

test('p 很小时 np 近似相对误差不超过两成；p 大了近似就越界', () => {
  for (const [n, p] of [[2, 0.01], [3, 0.01], [2, 0.05]]) {
    const exact = failureProbability(n, p);
    assert.ok(Math.abs(n * p - exact) / exact <= 0.2);
  }
  const [n, p] = [2, 0.5];
  const exact = failureProbability(n, p);
  assert.ok(Math.abs(n * p - exact) / exact > 0.2); // 0.25 真值，np=1，误差三倍
});

test('事务把两步并成一步：同 p 下失败率从 1-(1-p)^2 降回 p', () => {
  const p = 0.05;
  assert.ok(Math.abs(failureProbability(1, p) - p) < 1e-12);
  assert.ok(failureProbability(2, p) > p);
});

// ---- 确定性：同一串并发设置重放两次，默认地址必须相同 ----
test('同一串请求重放两次得到同样的默认地址', async () => {
  async function replay() {
    const store = createAddressStore();
    store.seed('u1', [{ id: 1, isDefault: true }, { id: 2, isDefault: false }, { id: 3, isDefault: false }]);
    const svc = createAddressService(store);
    const runner = createSerialRunner();
    const order = [2, 3, 1, 3, 2];
    await Promise.all(order.map((id) => runner.submit(() => svc.setDefault('u1', id))));
    await runner.whenDrained();
    return store.all('u1').find((a) => a.isDefault).id;
  }
  assert.equal(await replay(), await replay());
  assert.equal(await replay(), 2); // 串行顺序固定，末位提交者恒为 2
});

