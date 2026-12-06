
// 审批流：节点推进、会签、或签、驳回回退
export function advance(flow, nodeId, decision, { mode = "any" } = {}) {
  const node = flow.nodes.find((n) => n.id === nodeId);
  if (!node) return { ok: false, reason: "no_node" };
  if (decision === "reject") {
    // 驳回回到上一节点，没有上一节点就整体终止
    const idx = flow.nodes.findIndex((n) => n.id === nodeId);
    if (idx === 0) return { ok: true, state: "terminated", current: null };
    return { ok: true, state: "running", current: flow.nodes[idx - 1].id };
  }
  const approved = new Set(node.approvedBy ?? []);
  approved.add(decision);
  if (mode === "all") {
    // 会签要所有人都签
    if (approved.size < (node.approvers ?? []).length) {
      return { ok: true, state: "running", current: nodeId, pending: (node.approvers ?? []).length - approved.size };
    }
  }
  const idx = flow.nodes.findIndex((n) => n.id === nodeId);
  const next = flow.nodes[idx + 1];
  return { ok: true, state: next ? "running" : "approved", current: next ? next.id : null };
}

// 或签：任一人通过即可，其他人自动作废
export function skipRest(node) {
  return { skipped: (node.approvers ?? []).filter((a) => a !== node.decidedBy) };
}

// 超时：节点停留超过时限要升级，时限按节点类型定
export function timeout(node, now, { defaultHours = 24 } = {}) {
  const hours = node.slaHours ?? defaultHours;
  const elapsed = (now - node.enteredAt) / 3600000;
  return { overdue: elapsed > hours, elapsed, hours };
}
