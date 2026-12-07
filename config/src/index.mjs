// config 模块统一出口：配置治理（失败安全默认值、生效值导出、显式继承、度量与重放）。
export {
  POLICY_RULE,
  stableStringify,
  defineKey,
  policyDefault,
  createRegistry,
} from './default-policy.mjs';
export {
  CATALOG_SPECS,
  createLegacyCatalogSpecs,
  createIncidentEnvironments,
  createDocGenerator,
  naiveEffectiveValues,
  INCIDENT_WINDOW_DAYS,
  NEW_ENV_DOC_COUNTS,
} from './incident-fixture.mjs';
export {
  createEnvironmentGraph,
  resolveEnvironment,
  loadEffective,
  replayEffective,
  assertReplayStable,
  mergeSources,
  propagationReport,
  toValueMap,
} from './environment-loader.mjs';
export {
  MAINTENANCE_DIFF_THRESHOLD,
  buildExportReport,
  diffEnvironments,
  diffMatrix,
  maintenanceScan,
  checkNewEnvironment,
  toJson,
  toCsv,
  createConfigExportApi,
} from './effective-export.mjs';
export {
  exposureFromDocs,
  dirtyExposure,
  cleanupDecision,
  riskSurface,
  monthlyRiskReport,
  isMonthlyDue,
  formatMonthlyReport,
} from './governance-metrics.mjs';
export {
  cfgValue,
  routeReimbursement,
  runBatch,
  financeExportRow,
  exportFinanceRows,
  detectBypassFromFinanceRows,
} from './approval-gate.mjs';
