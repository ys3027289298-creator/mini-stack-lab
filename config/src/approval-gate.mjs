// 审批开关的业务消费层：报销单按生效配置路由，
// 并演示事故的关键性质——审批被关闭后，财务导出数据与正常数据同形、事后不可识别。

const APPROVAL_KEY = 'reimburse.approvalRequired';

// 同时接受普通 key -> value 映射和 loadEffective 产出的 entries 映射。
export function cfgValue(cfg, key) {
  if (cfg && typeof cfg === 'object' && !Array.isArray(cfg)) {
    const hit = cfg[key];
    if (hit && typeof hit === 'object' && !Array.isArray(hit) && 'value' in hit) {
      return hit.value;
    }
    return hit;
  }
  return undefined;
}

// 单张报销单路由。配置缺失或不是布尔时就地失败：
// 消费层不允许把「没配」静默当成「关闭审批」，那正是事故的一行默认值。
export function routeReimbursement(doc, cfg) {
  const required = cfgValue(cfg, APPROVAL_KEY);
  if (required === true) {
    return {
      docId: doc.docId,
      envId: doc.envId,
      route: 'pending_approval',
      state: 'pending',
      approvalRecords: [],
      bypassedApproval: false,
    };
  }
  if (required === false) {
    return {
      docId: doc.docId,
      envId: doc.envId,
      route: 'auto_approved',
      state: 'approved',
      approvalRecords: [],
      bypassedApproval: true,
    };
  }
  throw new Error(
    `routeReimbursement: ${APPROVAL_KEY} 必须显式为布尔值，实际收到 ${JSON.stringify(required)}`,
  );
}

// 批量路由并计数。
export function runBatch(docs, cfg) {
  const routed = docs.map((doc) => routeReimbursement(doc, cfg));
  return {
    routed,
    total: routed.length,
    autoApproved: routed.filter((item) => item.route === 'auto_approved').length,
    pending: routed.filter((item) => item.route === 'pending_approval').length,
    bypassed: routed.filter((item) => item.bypassedApproval).length,
  };
}

// 财务系统导出行：只有已批准的单据进入同步；
// 审批通过与开关关闭后的自动通过，产出的行字段完全一样。
export function financeExportRow(routed, doc) {
  if (routed.state !== 'approved') return null;
  return {
    doc_id: doc.docId,
    env: doc.envId,
    amount_cents: doc.amountCents,
    category: doc.category,
    expense_state: 'approved',
  };
}

export function exportFinanceRows(docs, batch) {
  return docs
    .map((doc, index) => financeExportRow(batch.routed[index], doc))
    .filter((row) => row !== null);
}

// 只凭财务导出数据判断有没有绕过审批：结论是无法判断。
// 识别只能回到配置生效值导出 + 审批日志，不能依赖财务数据本身。
export function detectBypassFromFinanceRows(rows) {
  const shapes = new Set((rows ?? []).map((row) => Object.keys(row).sort().join('|')));
  return {
    detectable: false,
    rowShapeCount: shapes.size,
    checkedRows: (rows ?? []).length,
    reason:
      '自动通过与审批通过的单据在财务导出中字段完全一致、数据同形（同为 approved 行）；' +
      '事后识别必须回查配置生效值与审批记录',
  };
}
