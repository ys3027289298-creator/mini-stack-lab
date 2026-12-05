
// 地址簿：默认地址唯一、地区校验、格式化、脱敏
export function setDefault(list, id) {
  if (!list.some((a) => a.id === id)) return { ok: false, reason: 'not_found' };
  return { ok: true, list: list.map((a) => ({ ...a, isDefault: a.id === id })) };
}

// 唯一性：任何时候只能有一个默认地址
export function defaultCount(list) {
  return list.filter((a) => a.isDefault).length;
}

// 地区：三级要能对上，不能出现「省对市不对」
export function regionOk(addr, regions) {
  const p = regions.find((r) => r.name === addr.province);
  if (!p) return { ok: false, reason: 'bad_province' };
  const c = (p.cities ?? []).find((x) => x.name === addr.city);
  if (!c) return { ok: false, reason: 'bad_city' };
  if (addr.district && !(c.districts ?? []).includes(addr.district)) {
    return { ok: false, reason: 'bad_district' };
  }
  return { ok: true };
}

// 格式化：拼接顺序固定，缺项不产生多余空格
export function format(addr) {
  return [addr.province, addr.city, addr.district, addr.detail]
    .filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}

// 脱敏：手机与详细门牌要遮住
export function mask(addr) {
  const phone = String(addr.phone ?? '').replace(/(\d{3})\d{4}(\d{4})/, '$1****$2');
  const detail = String(addr.detail ?? '').replace(/\d+/g, (m) => (m.length > 2 ? m.slice(0, 2) + '***' : m));
  return { ...addr, phone, detail };
}
