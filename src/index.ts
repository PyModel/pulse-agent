// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
export { VERSION } from "./version.js";
export { type RunProcessOptions, type RunProcessResult, runProcess } from "./core/executor.js";
export type {
  CIJob,
  CommitPushReason,
  CommitResult,
  ExecResult,
  FixContext,
  FixOutcome,
  GitSnapshot,
  JobResult,
  JobStatus,
  PushResult,
} from "./core/models.js";

export { RunReport, isCommittable, isPushable } from "./core/models.js";
export {
  DEFAULT_MAX_TEXT_BYTES,
  assertContainedDirectory,
  assertContainedRegularFile,
  isPathInsideRoot,
  readBoundedFile,
  readContainedRepoFile,
  resolveRealPathLexical,
  tryReadContainedRepoFile,
} from "./core/fs-guard.js";
export { redact, stripTerminalControl, which } from "./util.js";
export type {
  AgentDriver,
  AgentDriverSpec,
  AgentOutputParser,
  AgentPromptMode,
  DriverFailureCode,
  DriverResult,
  FixOptions,
} from "./drivers/types.js";
export { GenericCliDriver } from "./drivers/generic.js";
export {
  type AgentProbeResult,
  BUILTIN_PRESETS,
  type CustomAgentConfig,
  type ResolveDriverOptions,
  createDriver,
  isBuiltinAgent,
  isKnownAgent,
  isValidAgentName,
  listBuiltinAgents,
  listConfiguredAgents,
  parseAgentCmd,
  probeAgentBinary,
  resolveDriverSpec,
} from "./drivers/registry.js";
export type { PulseConfig } from "./core/config.js";
export { ConfigError, loadConfig } from "./core/config.js";
export {
  DoctorCheckSchema,
  DoctorOutputSchema,
  DryRunJobSchema,
  ErrorOutputSchema,
  GateVerdictOutputSchema,
  GenerateDryRunOutputSchema,
  GenerateOutputSchema,
  HistoryEntryOutputSchema,
  HistoryOutputSchema,
  PROTOCOL_SCHEMA_VERSION,
  PrOutputSchema,
  RunDeliverySchema,
  RunDryRunOutputSchema,
  type RunEvent,
  RunEventSchema,
  RunJobResultSchema,
  RunNoJobsOutputSchema,
  RunOutputSchema,
  formatValidatedJson,
} from "./core/protocol.js";
export {
  type GateVerdict,
  type HealthOptions,
  InputError as GateInputError,
  type PrViewState,
  type VerifiedGateVerdict,
  decide as decideGate,
  health as gateHealth,
  healthAsync as gateHealthAsync,
  policyChain as gatePolicyChain,
  policyChainAsync as gatePolicyChainAsync,
  roundHalfToEven1,
  setup as gateSetup,
  setupAsync as gateSetupAsync,
  validate as validateGate,
  verifyPr as verifyGatePr,
} from "./pr/gate-engine.js";
export {
  type Gate,
  type Snapshot as PrSnapshot,
  type StewardProgressEvent,
  type Target as PrTarget,
  isValidGitHubHost,
  isValidGitHubRepo,
  resolveGitHubHost,
} from "./pr/types.js";
export {
  type ParsedGitHubOrigin,
  type RepairPlan,
  matchesRepairJob,
  parseGitHubOrigin,
} from "./pr/repair.js";
export {
  type PulseMcpServerOptions,
  createPulseMcpServer,
  shutdownPulseMcpServer,
} from "./commands/mcp.js";
export {
  type GenerateDryRunResult,
  type GenerateOptions,
  type GenerateYamlResult,
  generateCiConfig,
} from "./commands/generate.js";
export { shouldUseAnsiColor } from "./commands/history.js";
export {
  IntegrateOutputSchema,
  buildMcpConfig,
  buildSelfContainedSkill,
  resolvePulseCliPath,
} from "./commands/integrate.js";
