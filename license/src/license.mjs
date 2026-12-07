
// 许可：激活、绑定设备、迁移、失效
export function activate(lic, deviceId, { maxSeats = 1, now = 0 } = {}) {
  if (lic.expiresAt && now > lic.expiresAt) return { ok: false, reason: "expired" };
  const seats = lic.seats ?? [];
  if (seats.includes(deviceId)) return { ok: true, seats, existing: true };
  if (seats.length >= maxSeats) return { ok: false, reason: "no_seat", maxSeats };
  return { ok: true, seats: [...seats, deviceId], existing: false };
}

// 迁移：换设备要先把旧设备解绑，不能直接加新的
export function migrate(lic, fromDevice, toDevice, opts) {
  if (!(lic.seats ?? []).includes(fromDevice)) return { ok: false, reason: "not_bound" };
  const released = { ...lic, seats: lic.seats.filter((s) => s !== fromDevice) };
  return activate(released, toDevice, opts);
}

// 失效：到期或者被吊销之后所有设备都不能用
export function valid(lic, now) {
  if (lic.revoked) return { ok: false, reason: "revoked" };
  if (lic.expiresAt && now > lic.expiresAt) return { ok: false, reason: "expired" };
  return { ok: true };
}

// 心跳：在线校验的许可要定期续期，续期失败的宽限期由配置定出
export function grace(lastCheckAt, now, { graceMs = 86400000 } = {}) {
  const age = now - lastCheckAt;
  return { ok: age <= graceMs, age, left: Math.max(0, graceMs - age) };
}
