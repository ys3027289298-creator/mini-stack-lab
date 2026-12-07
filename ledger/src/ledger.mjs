
// 总账：借贷平衡、分录、余额、试算
export function entry(lines) {
  const debit = lines.filter((l) => l.side === "debit").reduce((a, l) => a + Math.round(l.amount * 100), 0);
  const credit = lines.filter((l) => l.side === "credit").reduce((a, l) => a + Math.round(l.amount * 100), 0);
  return { ok: debit === credit, debit, credit, diff: debit - credit };
}

// 余额：资产类是借方增加，负债类是贷方增加，方向由科目类型定出
export function balance(lines, type) {
  const d = lines.filter((l) => l.side === "debit").reduce((a, l) => a + l.amount, 0);
  const c = lines.filter((l) => l.side === "credit").reduce((a, l) => a + l.amount, 0);
  return type === "asset" || type === "expense" ? d - c : c - d;
}

// 试算：所有科目的借方合计要等于贷方合计，不等说明有遗漏
export function trial(accounts) {
  let d = 0, c = 0;
  for (const a of accounts) { d += a.debit ?? 0; c += a.credit ?? 0; }
  return { ok: Math.abs(d - c) < 0.005, debit: d, credit: c };
}

// 追加：分录只能追加不能修改，改账要用红字冲销
export function append(book, e) {
  if (!entry(e.lines).ok) return { ok: false, reason: "unbalanced" };
  return { ok: true, book: [...book, { ...e, seq: book.length + 1 }] };
}

// 校验的落点在数据层：任何一条记录入账前借方必须等于贷方，差额超过 0.01 就拒
// 只做在入口没用——批量导入、接口直调都绕得开界面校验
const TOL = 0.01;
export function check(lines) {
  return Math.abs(entry(lines).diff) <= TOL * 100; // diff 以分为单位
}

// 记账的唯一入口：手工、批量、接口都走这里
// 权限按职责（只有主管能记账）、期间回溯边界、数据层校验、汇率锁定都在这一步
export function post(book, e, ctx = {}) {
  if (ctx.role !== "supervisor") return { ok: false, reason: "forbidden" };
  if (e.period && ctx.currentPeriod && !withinLookback(e.period, ctx.currentPeriod)) {
    return { ok: false, reason: "period-out-of-range" };
  }
  // 汇率在业务发生时锁定到分录的 rate 列，精度 6 位，之后不随汇率表更新变化
  const lines = e.lines.map((l) =>
    l.currency && l.rate == null && ctx.rates?.[l.currency] != null
      ? { ...l, rate: lockRate(ctx.rates[l.currency]) }
      : l
  );
  if (!check(lines)) return { ok: false, reason: "unbalanced" };
  return append(book, { ...e, lines });
}

// 批量导入与手工录入同一条写库通路；一批里有一条不平就整批拒，不留半截
export function importBatch(book, entries, ctx = {}) {
  let b = book;
  for (const e of entries) {
    const r = post(b, e, ctx);
    if (!r.ok) return { ok: false, reason: r.reason, book };
    b = r.book;
  }
  return { ok: true, book: b };
}

// 红字冲销：相反方向 + 正数金额，原分录借 1000 就冲贷 1000
// 同方向加负数账面看着一样，统计时同一方向的金额会被加两次
export function reverse(e) {
  return {
    reversalOf: e.seq ?? null,
    period: e.period,
    lines: e.lines.map((l) => ({
      ...l,
      side: l.side === "debit" ? "credit" : "debit",
      amount: Math.abs(l.amount),
    })),
  };
}

// 期间：补记要归到发生的那一期，可回溯 12 个月内的任意一期，边界由审计追溯期定出
export function withinLookback(period, current, months = 12) {
  const [py, pm] = period.split("-").map(Number);
  const [cy, cm] = current.split("-").map(Number);
  const diff = (cy - py) * 12 + (cm - pm);
  return diff >= 0 && diff <= months;
}

// 汇率锁定：精度 6 位，锁在分录上不随更新变化
export function lockRate(rate) {
  return Math.round(rate * 1e6) / 1e6;
}

// 折算用分录上锁定的汇率，同一笔业务重算给同样的结果
export function convert(line) {
  const rate = line.rate ?? 1;
  return Math.round(line.amount * rate * 100) / 100;
}

// 科目编码 4 位主码 + 2 位子码；新增科目要同时登记汇总映射，缺一个就在报表里消失
export function addAccount(coa, code, name, group) {
  if (!/^\d{4}\d{2}$/.test(code)) return { ok: false, reason: "bad-code" };
  if (!group) return { ok: false, reason: "missing-mapping" };
  return {
    ok: true,
    coa: {
      accounts: { ...coa.accounts, [code]: name },
      mapping: { ...coa.mapping, [code]: group },
    },
  };
}

// 报表按映射汇总：科目和映射一起维护，科目和报表才能对上
export function report(book, coa) {
  const sums = {};
  for (const e of book) {
    for (const l of e.lines) {
      const group = coa.mapping[l.account];
      if (!group) continue; // 不在映射表里的科目不进报表
      const signed = l.side === "debit" ? convert(l) : -convert(l);
      sums[group] = (sums[group] ?? 0) + signed;
    }
  }
  return sums;
}

// 重放：同一批分录重放两次要给同样的余额
export function replay(book, account, type) {
  const lines = book.flatMap((e) => e.lines).filter((l) => l.account === account);
  return balance(lines.map((l) => ({ ...l, amount: convert(l) })), type);
}
