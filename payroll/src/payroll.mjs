
// 薪资：税前税后、社保基数、累计预扣
export function taxable(gross, { threshold = 5000, insurance = 0 } = {}) {
  return Math.max(0, gross - insurance - threshold);
}

// 速算扣除：按级距查表，税率和扣除数一起用
export function tax(taxableAmount, brackets) {
  // 升序浏览：找第一个上限不小于应税额的档位
  const asc = [...brackets].sort((x, y) => x.upTo - y.upTo);
  for (const b of asc) {
    if (taxableAmount > b.upTo) continue;
    return Math.max(0, taxableAmount * b.rate - b.deduct);
  }
  const last = asc[asc.length - 1];
  return Math.max(0, taxableAmount * last.rate - last.deduct);
}

// 社保基数：有上下限，工资超出按上限算
export function base(salary, { min, max }) {
  return Math.min(max, Math.max(min, salary));
}

// 实发：应发减社保减个税，最后取整到分
export function net(gross, insurance, taxAmount) {
  return Math.round((gross - insurance - taxAmount) * 100) / 100;
}

// 累计预扣：年度累计应纳税额减已缴，本月多退少补
export function cumulative(months, cumulativeTaxable, paid, brackets) {
  const due = tax(cumulativeTaxable, brackets);
  return { due, delta: Math.round((due - paid) * 100) / 100, months };
}
