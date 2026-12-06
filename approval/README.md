# approval

审批流模块：节点推进、会签（全员）、或签（任一人）、驳回回退、超时升级，
以及审计整改新增的**自批禁止与上级补位**。

`node --test` 跑自检（根目录 `npm test` 跑全部模块）。

## 自批规则

- `checkSelfApproval({ submitterId, approverId })`：提交人与审批人标识相同即
  `{ ok:false, reason:'self_approval' }`（按字符串标识比较，数字/字符串等价）；
  缺少标识返回 `missing_actor`，不默认放行。
- `checkChainSelfApproval(flow, submitterId)`：检查整条链任一节点的审批人是否含提交人。
- `ensureSuperiorApprover(flow, { submitterId, managerId?, managers? })`：
  把提交人从所有审批位剔除，并把直属上级追加为独立的 `superior_review` 节点
  （“至少拉一个上级进来”）；上级本就在链上则不重复加。
  找不到上级返回 `no_superior_available`，上级就是提交人返回 `invalid_superior`——
  从严拒绝，不为补流程而放行自批。
- `advance(flow, nodeId, decision, { mode, submitterId })`：传入 `submitterId` 后，
  决策人等于提交人时返回 `self_approval`；不传该参数时保持原有行为（向后兼容）。
  驳回路径不受自批拦截影响。

报销提交侧的接入在 `reimburse` 模块的 `submitClaim`（`ctx.submitterId/approverId`），
跨模块直接复用本文件的 `checkSelfApproval`。

## 自检

- `test/approval.test.mjs`：原有推进/会签/或签/驳回/超时用例。
- `test/self-approval.test.mjs`：自批判定、上级补位、无上级拒绝、advance 拦截。
