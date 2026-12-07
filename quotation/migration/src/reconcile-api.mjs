
// 服务端核对接口：迁移脚本从数据库读，核对逻辑收敛在这一层，前端对比页只消费结果
import { reconcile } from './discount-model.mjs';

// 表读访问器：真实环境换成数据库查询，接口形状不变
// loadRows(side) => 带 quoteId、net（分）的行
export function createReconcileApi({ loadRows, toleranceCents = 1 } = {}) {
  return {
    // 全量核对：两边按单号分组求差
    async check() {
      const [oldRows, newRows] = await Promise.all([loadRows('old'), loadRows('new')]);
      return reconcile(oldRows, newRows, { toleranceCents });
    },
    // 单张单子逐笔核：给前端对比页定位到具体报价单
    async checkQuote(quoteId) {
      const [oldRows, newRows] = await Promise.all([loadRows('old', quoteId), loadRows('new', quoteId)]);
      const r = reconcile(oldRows, newRows, { toleranceCents });
      return { quoteId, ...r, mismatches: r.mismatches.filter((m) => m.quoteId === quoteId) };
    },
  };
}

// 前端对比页的视图模型：把分组差转成可展示的行
export function compareViewModel(report) {
  return {
    ok: report.ok,
    quoteCount: report.quoteCount,
    oldTotal: report.oldTotal,
    newTotal: report.newTotal,
    totalDiff: report.newTotal - report.oldTotal,
    rows: report.mismatches.map((m) => ({
      quoteId: m.quoteId,
      before: m.before,
      after: m.after,
      diff: m.diff,
      status: Math.abs(m.diff) <= 1 ? 'precision' : 'mismatch',
    })),
  };
}
