
// 拒付：证据收集、时限、状态、胜率
export function deadline(disputedAt, { days = 7 } = {}) {
  return { due: disputedAt + days * 86400000 };
}

// 证据：拒付要按原因准备证据，不同原因要的东西不同
export function requiredEvidence(reason) {
  const table = {
    fraud: ["授权记录", "IP 与设备", "历史交易"],
    product_not_received: ["物流签收", "配送轨迹"],
    duplicate: ["重复交易对照", "退款记录"],
  };
  return table[reason] ?? ["交易凭证"];
}

// 完整：证据齐了才能提交，缺一项就可能直接判负
export function complete(reason, provided) {
  const need = requiredEvidence(reason);
  const missing = need.filter((x) => !(provided ?? []).includes(x));
  return { ok: missing.length === 0, missing };
}

// 胜率：按原因统计历史胜率，低的要评估要不要直接认
export function expected(reason, history, { min = 0.3 } = {}) {
  const h = (history ?? {})[reason] ?? { win: 0, total: 0 };
  const rate = h.total ? h.win / h.total : null;
  return { rate, fight: rate === null ? true : rate >= min };
}
