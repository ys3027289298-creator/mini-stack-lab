
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setDefault, defaultCount, regionOk, format, mask } from '../src/address.mjs';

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
