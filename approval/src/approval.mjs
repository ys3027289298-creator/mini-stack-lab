
// 审批流：节点推进、会签、或签、驳回回退
export function advance(flow, nodeId, decision, { mode = "any", submitterId = null } = {}) {
  const node = flow.nodes.find((n) => n.id === nodeId);
  if (!node) return { ok: false, reason: "no_node" };
  if (decision === "reject") {
    // 驳回回到上一节点，没有上一节点就整体终止
    const idx = flow.nodes.findIndex((n) => n.id === nodeId);
    if (idx === 0) return { ok: true, state: "terminated", current: null };
    return { ok: true, state: "running", current: flow.nodes[idx - 1].id };
  }
  // 自批禁止：决策人就是提交人时，即使链上只有他一个人也不放行
  if (submitterId != null && String(decision) === String(submitterId)) {
    return { ok: false, reason: "self_approval", node: nodeId, approver: decision };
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

/* ---------------- 自批禁止与上级补位 ---------------- */

// 自批判定：提交人与审批人的标识相同即禁止（严格按标识比较，不靠姓名）
export function checkSelfApproval({ submitterId, approverId } = {}) {
  if (submitterId == null || approverId == null || submitterId === "" || approverId === "") {
    return { ok: false, reason: "missing_actor" };
  }
  if (String(submitterId) === String(approverId)) {
    return { ok: false, reason: "self_approval", submitterId: String(submitterId), approverId: String(approverId) };
  }
  return { ok: true };
}

// 链路级检查：任一审批节点的审批人里包含提交人，都存在自批风险
export function checkChainSelfApproval(flow, submitterId) {
  const nodes = flow?.nodes ?? [];
  for (const node of nodes) {
    const hit = (node.approvers ?? []).find((a) => a != null && String(a) === String(submitterId));
    if (hit != null) return { ok: false, reason: "self_approval", nodeId: node.id, approverId: hit };
  }
  return { ok: true };
}

// 保证审批链独立于提交人：
// - 把提交人从所有审批位上剔除（自批不算数）；
// - 若组织架构里能找到直属上级（managerId 或 org.managers[submitterId]），
//   追加一个独立的“上级审批”节点，满足“至少拉一个上级进来”；
// - 找不到上级或上级就是提交人时，严格拒绝（no_superior_available / invalid_superior），
//   不能为了补流程而放行自批。
export function ensureSuperiorApprover(flow, { submitterId, managerId = null, managers = null } = {}) {
  if (submitterId == null || submitterId === "") {
    return { ok: false, reason: "missing_submitter", chain: flow?.nodes ?? [] };
  }
  const superior = managerId ?? managers?.[submitterId] ?? null;
  if (superior == null || superior === "") {
    return { ok: false, reason: "no_superior_available", chain: flow?.nodes ?? [] };
  }
  if (String(superior) === String(submitterId)) {
    return { ok: false, reason: "invalid_superior", chain: flow?.nodes ?? [] };
  }

  const nodes = (flow?.nodes ?? []).map((n) => ({
    ...n,
    approvers: (n.approvers ?? []).filter((a) => a != null && String(a) !== String(submitterId)),
  }));

  const alreadyApprover = nodes.some((n) => (n.approvers ?? []).some((a) => String(a) === String(superior)));
  let addedSuperior = false;
  if (!alreadyApprover) {
    nodes.push({ id: "superior_review", approvers: [superior], addedFor: String(submitterId) });
    addedSuperior = true;
  }

  const nextFlow = { ...(flow ?? {}), nodes };
  const guard = checkChainSelfApproval(nextFlow, submitterId);
  if (!guard.ok) return { ok: false, reason: guard.reason, chain: nodes };
  return { ok: true, flow: nextFlow, chain: nodes, addedSuperior, superiorId: String(superior) };
}
