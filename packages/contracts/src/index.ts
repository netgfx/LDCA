import { z } from "zod";
import {
  DaemonMemoryConfigSchema,
  WorkspaceMemoryConfigSchema,
  type ResolvedMemoryConfig,
} from "./memory.js";
export * from "./memory.js";
export * from "./questions.js";

/**
 * Canonical task lifecycle states shared across local SQLite, CLI,
 * and future Cloudflare Durable Objects / Dynamic Workflows.
 */
export const TASK_STATES = [
  "received",
  "ignored",
  "queued",
  "provisioning",
  "running",
  "verifying",
  "waiting_for_response",
  "awaiting_review",
  "completed",
  "failed",
  "cancelled",
  "dead_letter",
] as const;

export const TaskStateSchema = z.enum(TASK_STATES);
export type TaskState = z.infer<typeof TaskStateSchema>;

export const AGENT_IDS = [
  "demo-builder",
  "claude-code",
  "gemini-cli",
  "codex-cli",
  "antigravity-cli",
  "copilot-cli",
  "openai-compatible",
] as const;

export const ALLOWED_CREDENTIAL_ENV_KEYS = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "LDCA_CODEX_AUTH_JSON",
  "LDCA_GEMINI_OAUTH_JSON",
  "LDCA_GEMINI_ACCOUNTS_JSON",
  "COPILOT_GITHUB_TOKEN",
  "GEMINI_API_KEY",
] as const;
export type AllowedCredentialEnvKey = (typeof ALLOWED_CREDENTIAL_ENV_KEYS)[number];

export const AgentIdSchema = z.enum(AGENT_IDS);
export type AgentId = z.infer<typeof AgentIdSchema>;

export const THINKING_EFFORTS = [
  "none",
  "low",
  "medium",
  "high",
  "max",
] as const;

export const ThinkingEffortSchema = z.enum(THINKING_EFFORTS);
export type ThinkingEffort = z.infer<typeof ThinkingEffortSchema>;

export const ResourceRefSchema = z.union([
  z.string().min(1),
  z.object({
    path: z.string().min(1),
    name: z.string().min(1).optional(),
    enabled: z.boolean().default(true),
  }),
]);
export type ResourceRef = z.infer<typeof ResourceRefSchema>;

export interface ResolvedResource {
  name: string;
  path: string;
  content: string;
}

export const McpAuthSchema = z.object({
  strategy: z.enum(["none", "api-key", "bearer", "oauth"]).default("none"),
  envVar: z.string().min(1).optional(),
  headerName: z.string().min(1).optional(),
  scheme: z.string().min(1).optional(),
  ttlSec: z.number().int().positive().optional(),
  refreshSkewSec: z.number().int().nonnegative().default(30),
  tokenUrl: z.string().url().optional(),
  clientIdEnv: z.string().min(1).optional(),
  clientSecretEnv: z.string().min(1).optional(),
  scope: z.string().min(1).optional(),
  loginHint: z.string().min(1).optional(),
});
export type McpAuth = z.infer<typeof McpAuthSchema>;

export const McpServerConfigSchema = z.object({
  name: z.string().min(1),
  enabled: z.boolean().default(true),
  mode: z.enum(["gateway", "direct"]).default("gateway"),
  transport: z.enum(["http", "sse", "stdio"]).default("http"),
  url: z.string().url().optional(),
  headers: z.record(z.string(), z.string()).default({}),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).default([]),
  cwd: z.string().min(1).optional(),
  env: z.record(z.string(), z.string()).default({}),
  allowedTools: z.array(z.string().min(1)).default([]),
  auth: McpAuthSchema.default({}),
});
export type McpServerConfig = z.infer<typeof McpServerConfigSchema>;

export const McpFileRefSchema = z.object({
  path: z.string().min(1),
  name: z.string().min(1).optional(),
  enabled: z.boolean().default(true),
  mode: z.enum(["gateway", "direct"]).optional(),
  auth: McpAuthSchema.optional(),
});
export type McpFileRef = z.infer<typeof McpFileRefSchema>;

export const McpEntrySchema = z.union([
  z.string().min(1),
  McpFileRefSchema,
  McpServerConfigSchema,
]);
export type McpEntry = z.infer<typeof McpEntrySchema>;

export const AgentProfileSchema = z.object({
  adapter: AgentIdSchema.optional(),
  enabled: z.boolean().default(true),
  model: z.string().min(1).optional(),
  /** Optional custom API base URL (e.g. OpenRouter, vLLM, Ollama, LM Studio) for openai-compatible or codex-cli gateway-proxy. */
  baseUrl: z.string().url().optional(),
  thinkingEffort: ThinkingEffortSchema.optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().positive().optional(),
  maxTurns: z.number().int().positive().optional(),
  systemPrompt: z.string().optional(),
  systemPromptFile: z.string().min(1).optional(),
  extraArgs: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  guardrails: z.array(ResourceRefSchema).default([]),
  skills: z.array(ResourceRefSchema).default([]),
  mcps: z.array(z.string().min(1)).optional(),
});
export type AgentProfile = z.infer<typeof AgentProfileSchema>;

export interface ResolvedAgentProfile {
  name: string;
  adapter: AgentId;
  enabled: boolean;
  model?: string;
  baseUrl?: string;
  thinkingEffort?: ThinkingEffort;
  temperature?: number;
  maxTokens?: number;
  maxTurns?: number;
  systemPrompt?: string;
  extraArgs: string[];
  env: Record<string, string>;
  guardrails: ResolvedResource[];
  skills: ResolvedResource[];
  /** Explicit MCP name filter; undefined inherits all enabled MCPs. */
  mcps?: string[];
}

export const ViewportSchema = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

export const VisualConfigSchema = z.object({
  enabled: z.boolean().default(true),
  browserPath: z.string().min(1).optional(),
  desktopViewport: ViewportSchema.default({ width: 1280, height: 800 }),
  narrowViewport: ViewportSchema.default({ width: 720, height: 800 }),
});
export type VisualConfig = z.infer<typeof VisualConfigSchema>;

export const SandboxConfigSchema = z.object({
  runtime: z.enum(["podman", "docker"]).default("podman"),
  cpus: z.number().positive().default(1),
  memoryMb: z.number().int().min(128).default(512),
  pidsLimit: z.number().int().min(32).default(128),
  timeoutSec: z.number().int().min(10).default(180),
  egressAllowlist: z.array(z.string()).default([
    "api.anthropic.com",
    "generativelanguage.googleapis.com",
    "api.openai.com",
  ]),
});
export type SandboxConfig = z.infer<typeof SandboxConfigSchema>;

export const VerifyConfigSchema = z.object({
  kind: z.enum(["html-artifact", "none"]).default("html-artifact"),
  requiredFile: z.string().default("ldca-stack-overview.html"),
  requiredTerms: z
    .array(z.string())
    .default(["LDCA", "Podman", "Hono", "Dynamic Workers"]),
  visual: z.boolean().default(true),
});
export type VerifyConfig = z.infer<typeof VerifyConfigSchema>;

export const AGENT_EVENT_SOURCES = [
  "trigger",
  "gateway",
  "runtime",
  "agent",
  "egress",
  "mcp",
  "verifier",
] as const;

export const AGENT_ALLOWED_EVENT_KINDS = [
  "info",
  "tool_call",
  "tool_result",
  "error",
  "exit",
] as const;

export const PRIORITY_MIN = 0;
export const PRIORITY_MAX = 9;
export const PrioritySchema = z.number().int().min(PRIORITY_MIN).max(PRIORITY_MAX);
export const LabelPrioritiesSchema = z.record(z.string().min(1), PrioritySchema);
export type LabelPriorities = z.infer<typeof LabelPrioritiesSchema>;

/** Lower number = higher urgency (0 highest, 9 lowest). */
export const DEFAULT_LABEL_PRIORITIES: Record<string, number> = {
  "production-bug": 0,
  "prod-bug": 0,
  p0: 0,
  sev0: 0,
  critical: 0,
  outage: 0,
  incident: 0,
  hotfix: 0,
  bug: 1,
  p1: 1,
  sev1: 1,
  security: 1,
  regression: 1,
  blocker: 1,
  high: 2,
  urgent: 2,
  p2: 2,
  performance: 2,
  enhancement: 3,
  feature: 3,
  p3: 3,
  docs: 7,
  documentation: 7,
  refactor: 7,
  chore: 7,
  "tech-debt": 7,
  low: 9,
  "nice-to-have": 9,
  backlog: 9,
  p4: 9,
};

export const AuthModeSchema = z.enum(["subscription", "gateway-proxy"]);
export type AuthMode = z.infer<typeof AuthModeSchema>;

export const FactoryDefaultsSchema = z.object({
  agent: z.string().min(1).default("demo-builder"),
  authMode: AuthModeSchema.default("subscription"),
  priority: PrioritySchema.default(5),
  sandbox: SandboxConfigSchema.default({}),
  verify: VerifyConfigSchema.default({}),
});
export type FactoryDefaults = z.infer<typeof FactoryDefaultsSchema>;

export const RawTriggerEventSchema = z.object({
  id: z.string().min(1),
  source: z.string().min(1), // e.g. "fs:inbox", "webhook:github", "cli:manual"
  receivedAt: z.string().datetime(),
  payload: z.record(z.string(), z.unknown()),
  dedupeSeed: z.string().optional(),
});
export type RawTriggerEvent = z.infer<typeof RawTriggerEventSchema>;

export const TriggerRuleSchema = z.object({
  id: z.string().min(1),
  enabled: z.boolean().default(true),
  source: z.string().min(1),
  match: z.record(z.string(), z.unknown()).default({}),
  dedupeField: z.string().optional(),
  cooldownMs: z.number().int().nonnegative().default(0),
  priority: PrioritySchema.default(5),
  defaultAgent: z.string().min(1).default("demo-builder"),
  allowedAgents: z.array(z.string().min(1)).optional(),
  promptTemplate: z.string().min(1).optional(),
  approvalRequired: z.boolean().default(false),
});
export type TriggerRule = z.infer<typeof TriggerRuleSchema>;

export const TaskEnvelopeSchema = z.object({
  id: z.string().min(1),
  idempotencyKey: z.string().min(1),
  title: z.string().min(1),
  prompt: z.string().min(1),
  trigger: z.object({
    source: z.string().min(1),
    ruleId: z.string().min(1),
  }),
  agent: z.string().min(1).default("demo-builder"),
  authMode: AuthModeSchema.default("subscription"),
  sandbox: SandboxConfigSchema.default({}),
  verify: VerifyConfigSchema.default({}),
  approvalRequired: z.boolean().default(false),
  priority: PrioritySchema.default(5),
  createdAt: z.string().datetime(),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
export type TaskEnvelope = z.infer<typeof TaskEnvelopeSchema>;

/** Optional overrides accepted by POST /tasks/:id/restart (control API & UI BFF). */
export const TaskRestartRequestSchema = z
  .object({
    agent: z.string().min(1).optional(),
    priority: PrioritySchema.optional(),
    approvalRequired: z.boolean().optional(),
    verify: VerifyConfigSchema.optional(),
    title: z.string().min(1).optional(),
    prompt: z.string().min(1).optional(),
    idempotencyKey: z.string().min(1).optional(),
    useLatestConfig: z.boolean().default(true),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type TaskRestartRequest = z.infer<typeof TaskRestartRequestSchema>;

/** Builds a fresh immutable TaskEnvelope that re-runs a prior task with optional overrides. */
export function buildRestartTaskEnvelope(params: {
  source: StoredTaskRecord;
  overrides: TaskRestartRequest;
  newTaskId: string;
  nowMs: number;
  resolvedDefaults?: Pick<FactoryDefaults, "authMode" | "sandbox">;
}): TaskEnvelope {
  const { source, overrides, newTaskId, nowMs, resolvedDefaults } = params;
  const srcEnv = source.envelope;
  const srcMeta =
    srcEnv.metadata && typeof srcEnv.metadata === "object" && !Array.isArray(srcEnv.metadata)
      ? srcEnv.metadata
      : {};
  const restartRootTaskId =
    typeof srcMeta.restartRootTaskId === "string" && srcMeta.restartRootTaskId
      ? srcMeta.restartRootTaskId
      : source.id;
  const originalTrigger =
    srcMeta.originalTrigger && typeof srcMeta.originalTrigger === "object"
      ? srcMeta.originalTrigger
      : srcEnv.trigger;
  const useLatest = overrides.useLatestConfig !== false;
  return TaskEnvelopeSchema.parse({
    id: newTaskId,
    idempotencyKey: overrides.idempotencyKey?.trim() || `restart:${newTaskId}`,
    title: overrides.title?.trim() || srcEnv.title,
    prompt: overrides.prompt?.trim() || srcEnv.prompt,
    trigger: { source: "api:restart", ruleId: srcEnv.trigger.ruleId },
    agent: overrides.agent?.trim() || srcEnv.agent,
    authMode: useLatest && resolvedDefaults ? resolvedDefaults.authMode : srcEnv.authMode,
    sandbox: useLatest && resolvedDefaults ? resolvedDefaults.sandbox : srcEnv.sandbox,
    verify: overrides.verify ?? srcEnv.verify,
    approvalRequired:
      overrides.approvalRequired !== undefined
        ? overrides.approvalRequired
        : srcEnv.approvalRequired,
    priority: overrides.priority !== undefined ? overrides.priority : source.priority ?? srcEnv.priority,
    createdAt: new Date(nowMs).toISOString(),
    metadata: {
      ...srcMeta,
      ...(overrides.metadata ?? {}),
      restartedFromTaskId: source.id,
      restartRootTaskId,
      originalTrigger,
    },
  });
}

export const AgentEventSchema = z.object({
  ts: z.string().datetime(),
  taskId: z.string().min(1),
  source: z.enum(AGENT_EVENT_SOURCES),
  kind: z.enum([
    "state",
    "info",
    "tool_call",
    "tool_result",
    "artifact",
    "egress_allow",
    "egress_block",
    "mcp_call",
    "verify_pass",
    "verify_fail",
    "question_asked",
    "question_answered",
    "error",
    "exit",
  ]),
  message: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type AgentEvent = z.infer<typeof AgentEventSchema>;

export const ArtifactUploadSchema = z.object({
  filename: z.string().min(1).max(240),
  contentBase64: z.string().min(1),
  contentType: z.string().default("application/octet-stream"),
  preservePath: z.boolean().optional(),
});
export type ArtifactUpload = z.infer<typeof ArtifactUploadSchema>;

export const VerificationResultSchema = z.object({
  passed: z.boolean(),
  checks: z.array(
    z.object({
      name: z.string(),
      passed: z.boolean(),
      detail: z.string(),
    })
  ),
  rawLogs: z.string(),
  durationMs: z.number().nonnegative(),
});
export type VerificationResult = z.infer<typeof VerificationResultSchema>;

export const VisualValidationResultSchema = z.object({
  passed: z.boolean(),
  engine: z.string(),
  browserPath: z.string(),
  checks: z.array(
    z.object({
      name: z.string(),
      passed: z.boolean(),
      detail: z.string(),
    })
  ),
  screenshots: z.array(z.string()),
  durationMs: z.number().nonnegative(),
});
export type VisualValidationResult = z.infer<typeof VisualValidationResultSchema>;

export const RunManifestSchema = z.object({
  taskId: z.string(),
  title: z.string(),
  state: TaskStateSchema,
  agent: z.string().min(1),
  runtime: z.string(),
  image: z.string(),
  hostPlatform: z.string(),
  trigger: z.object({
    source: z.string(),
    ruleId: z.string(),
  }),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime(),
  durationMs: z.number().nonnegative(),
  exitCode: z.number().int(),
  egress: z.object({
    allowed: z.number().int().nonnegative(),
    blocked: z.number().int().nonnegative(),
  }),
  artifacts: z.array(
    z.object({
      filename: z.string(),
      bytes: z.number().int().nonnegative(),
      sha256: z.string(),
      contentType: z.string(),
    })
  ),
  verification: z.object({
    passed: z.boolean(),
    checksPassed: z.number().int().nonnegative(),
    checksTotal: z.number().int().nonnegative(),
    visual: z
      .object({
        passed: z.boolean(),
        engine: z.string(),
        checksPassed: z.number().int().nonnegative(),
        checksTotal: z.number().int().nonnegative(),
        screenshots: z.array(z.string()),
      })
      .optional(),
  }),
});
export type RunManifest = z.infer<typeof RunManifestSchema>;

/** Unified config file shape for config/factory.yaml (or .json) */
export const FactoryConfigSchema = z.object({
  version: z.number().int().default(1),
  gateway: z
    .object({
      host: z.string().default("127.0.0.1"),
      port: z.number().int().default(4310),
      hooksHost: z.string().default("127.0.0.1"),
      hooksPort: z.number().int().default(4311),
      brokerPort: z.number().int().default(4312),
    })
    .default({}),
  runtime: z
    .object({
      preferred: z.enum(["podman", "docker"]).default("podman"),
      image: z.string().default("localhost/ldca-base:local"),
      network: z.string().default("ldca-net"),
      cacheVolume: z.string().default("ldca-cache"),
    })
    .default({}),
  paths: z
    .object({
      stateDir: z.string().default(".ldca"),
      inboxDir: z.string().default("inbox"),
      outputDir: z.string().default("output"),
      rulesFile: z.string().optional(),
    })
    .default({}),
  defaults: FactoryDefaultsSchema.default({}),
  labelPriorities: LabelPrioritiesSchema.default({}),
  visual: VisualConfigSchema.default({}),
  agents: z.record(z.string().min(1), AgentProfileSchema).default({}),
  guardrails: z.array(ResourceRefSchema).default([]),
  skills: z.array(ResourceRefSchema).default([]),
  mcps: z.array(McpEntrySchema).default([]),
  rules: z.array(TriggerRuleSchema).optional(),
});
export type FactoryConfig = z.infer<typeof FactoryConfigSchema>;

export interface McpAuthStatus {
  name: string;
  mode: "gateway" | "direct";
  transport: "http" | "sse" | "stdio";
  strategy: McpAuth["strategy"];
  status: "none" | "valid" | "expired" | "missing";
  expiresAt: string | null;
  source?: "cache" | "env" | "oauth";
  loginHint?: string;
}

export interface ResolvedFactoryConfig {
  configPath: string;
  baseDir: string;
  version: number;
  gateway: FactoryConfig["gateway"];
  runtime: FactoryConfig["runtime"];
  paths: {
    stateDir: string;
    inboxDir: string;
    outputDir: string;
    rulesFile?: string;
  };
  defaults: FactoryDefaults;
  labelPriorities: Record<string, number>;
  visual: VisualConfig;
  agents: Record<string, ResolvedAgentProfile>;
  guardrails: ResolvedResource[];
  skills: ResolvedResource[];
  mcps: McpServerConfig[];
  rules: TriggerRule[];
  memory?: ResolvedMemoryConfig;
}

/** Agnostic adapter seams (local today, Cloudflare Dynamic Workers / Sandboxes later). */
export interface HostProbe {
  os: NodeJS.Platform;
  arch: string;
  runtimeBin: "podman" | "docker";
  runtimeVersion: string;
  rootless: boolean;
  cgroupVersion: string;
  selinuxEnforcing: boolean;
  gatewayHost: string;
}

export interface ContainerRunSpec {
  task: TaskEnvelope;
  image: string;
  network: string;
  cacheVolume: string;
  gatewayUrl: string;
  taskToken: string;
  hostProbe: HostProbe;
  env?: Record<string, string>;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
}

export interface ContainerRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface RuntimeAdapter {
  probe(): Promise<HostProbe>;
  ensureNetwork(name: string): Promise<void>;
  ensureVolume(name: string): Promise<void>;
  buildImage(tag: string, contextDir: string, containerfile: string): Promise<void>;
  runAgentContainer(spec: ContainerRunSpec): Promise<ContainerRunResult>;
  runVerifierContainer(params: {
    image: string;
    task: TaskEnvelope;
    artifactContent: string;
  }): Promise<VerificationResult>;
}

export interface AgentAdapter {
  id: AgentId;
  description: string;
  requiresApiKey: boolean;
  buildContainerEnv(task: TaskEnvelope, profile?: ResolvedAgentProfile): Record<string, string>;
  buildCliCommand(task: TaskEnvelope, profile?: ResolvedAgentProfile): string[];
}

export interface TriggerEvaluation {
  matched: boolean;
  reason: string;
  ruleId?: string;
  envelope?: TaskEnvelope;
}

const RESERVED_WIN_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const SAFE_REL_SEG_RE = /^[a-zA-Z0-9._+@()[\] -]+$/;

/**
 * Validates and normalizes a relative POSIX artifact path (e.g. "uncommitted/docs/PROJECT_SUMMARY.md").
 * Rejects traversal, absolute paths, drive letters, control chars, ADS/wildcards, and reserved names.
 */
export function sanitizeArtifactRelPath(raw: string): string {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 240) {
    throw new Error(`Invalid artifact relative path: ${raw}`);
  }
  if (/[\0-\x1f\x7f]/.test(raw)) {
    throw new Error(`Invalid control character in artifact path: ${raw}`);
  }
  const normalized = raw.replaceAll("\\", "/");
  if (normalized.startsWith("/") || normalized.endsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    throw new Error(`Artifact path must be relative: ${raw}`);
  }
  const parts = normalized.split("/");
  if (parts.length > 10) {
    throw new Error(`Artifact path depth exceeds limit: ${raw}`);
  }
  const cleanParts: string[] = [];
  for (const part of parts) {
    if (!part || part === "." || part === "..") {
      throw new Error(`Invalid segment in artifact path: ${raw}`);
    }
    if (!SAFE_REL_SEG_RE.test(part) || /[. ]$/.test(part) || RESERVED_WIN_NAMES.test(part)) {
      throw new Error(`Unsafe segment in artifact path: ${raw}`);
    }
    cleanParts.push(part);
  }
  return cleanParts.join("/");
}

/** Check allowed filename to prevent path traversal when staging artifacts. */
export function sanitizeArtifactFilename(raw: string): string {
  const base = raw.replaceAll("\\", "/").split("/").pop() ?? "";
  const clean = base.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/^\.+/, "");
  if (!clean || clean === "." || clean === "..") {
    throw new Error(`Invalid artifact filename: ${raw}`);
  }
  return clean;
}

// --- Phase 1: Async Multi-Workspace Ports (Cloudflare DO / R2 / Secrets Store parity) ---

export const DEFAULT_WORKSPACE_ID = "ws_default";
export const SHARED_AUTH_SCOPE = "shared";

export const WORKSPACE_STATUSES = [
  "active",
  "paused",
  "pending_trust",
  "unavailable",
  "config_error",
  "detaching",
] as const;
export type WorkspaceStatus = (typeof WORKSPACE_STATUSES)[number];

export interface WorkspaceRecord {
  id: string;
  slug: string;
  inputDir: string;
  inputKey: string;
  /** Run logs, manifest, patch.diff, bundles, screenshots (defaults to ~/.ldca/runs). */
  outputDir: string;
  /** Optional custom destination for the actual requested work (git worktree checkouts & deliverable files). */
  workOutputDir?: string | null;
  configPath: string;
  activeConfigHash: string | null;
  approvedCapsJson: string;
  status: WorkspaceStatus;
  statusDetail: string | null;
  maxConcurrent: number;
  weight: number;
  vtime: number;
}

export interface StoredTaskRecord {
  id: string;
  workspaceId: string;
  configHash: string;
  idempotencyKey: string;
  state: TaskState;
  envelope: TaskEnvelope;
  priority: number;
  queuedMs: number;
  notBeforeMs: number;
  attempts: number;
  maxAttempts: number;
  leaseOwner: string | null;
  leaseEpoch: number;
  leaseExpiresMs: number | null;
  cancelRequestedMs: number | null;
  failureClass: string | null;
  updatedAt: string;
}

export interface AcceptEventParams {
  dedupeKey: string;
  cooldownMs: number;
  nowMs: number;
  envelope: TaskEnvelope;
  configHash?: string;
  maxAttempts?: number;
  delivery?: {
    hookId: string;
    deliveryId: string;
    bodySha256: string;
  };
}

export interface AcceptEventResult {
  accepted: boolean;
  duplicateDelivery?: boolean;
  existingTaskId?: string | null;
  task?: StoredTaskRecord;
  reason: string;
}

export interface TransitionTaskParams {
  taskId: string;
  leaseEpoch: number;
  allowedFrom: TaskState[];
  toState: TaskState;
  message?: string;
  requireNotCancelled?: boolean;
  failureClass?: string | null;
  notBeforeMs?: number;
}

export interface StoredArtifactRecord {
  id: number;
  workspaceId: string;
  taskId: string;
  attempt: number;
  filename: string;
  contentType: string;
  blobKey: string;
  bytes: number;
  sha256: string;
  sealed: boolean;
  createdAt: string;
}

export interface BlobPutResult {
  blobKey: string;
  bytes: number;
  sha256: string;
}

/** Binary artifact storage port (local filesystem blobs today, R2 in Cloudflare mode). */
export interface BlobStore {
  put(workspaceId: string, content: Uint8Array): Promise<BlobPutResult>;
  get(blobKey: string): Promise<Uint8Array | null>;
  has(blobKey: string): Promise<boolean>;
  delete(blobKey: string): Promise<boolean>;
}

export interface StoredAuthSessionRecord {
  scope: string; // "shared" | workspaceId
  name: string;
  strategy: "api-key" | "bearer" | "oauth";
  bindingHash: string;
  version: number;
  secretEnc: string;
  refreshTokenEnc: string | null;
  tokenType: string | null;
  metadataJson: string | null;
  issuedAt: string;
  expiresAt: string | null;
}

export interface AuthVaultStore {
  getSession(scope: string, name: string): Promise<StoredAuthSessionRecord | null>;
  upsertSession(
    session: Omit<StoredAuthSessionRecord, "version">
  ): Promise<{ version: number }>;
  compareAndDelete(scope: string, name: string, expectedVersion: number): Promise<boolean>;
  deleteSession(scope: string, name: string): Promise<boolean>;
  listSessions(scope?: string): Promise<StoredAuthSessionRecord[]>;
  hasGrant(name: string, workspaceId: string): Promise<boolean>;
  grant(name: string, workspaceId: string): Promise<void>;
  revokeGrant(name: string, workspaceId: string): Promise<boolean>;
}

export interface SecretProvider {
  get(name: string): Promise<string | undefined>;
}

export interface KeyProvider {
  getMasterKey(): Promise<Uint8Array>;
}

/** Per-workspace transactional state port (SQLite today, one SQLite DO per workspace on Cloudflare). */
export interface WorkspaceStore {
  readonly workspaceId: string;
  acceptEvent(params: AcceptEventParams): Promise<AcceptEventResult>;
  enqueueTask(
    envelope: TaskEnvelope,
    opts?: { configHash?: string; maxAttempts?: number; nowMs?: number }
  ): Promise<StoredTaskRecord>;
  getTask(taskId: string): Promise<StoredTaskRecord | null>;
  listTasks(opts?: { limit?: number; state?: TaskState }): Promise<StoredTaskRecord[]>;
  claimNextTask(
    workerId: string,
    opts?: { nowMs?: number; leaseDurationMs?: number }
  ): Promise<StoredTaskRecord | null>;
  heartbeatTask(
    taskId: string,
    leaseEpoch: number,
    opts?: { nowMs?: number; leaseDurationMs?: number }
  ): Promise<boolean>;
  transitionTask(params: TransitionTaskParams): Promise<boolean>;
  requestCancel(taskId: string, opts?: { nowMs?: number; message?: string }): Promise<StoredTaskRecord | null>;
  appendEvent(event: AgentEvent, opts?: { attempt?: number }): Promise<void>;
  listEvents(taskId: string): Promise<AgentEvent[]>;
  mintToken(taskId: string, opts?: { attempt?: number; ttlMs?: number; nowMs?: number }): Promise<string>;
  verifyToken(
    token: string,
    nowMs?: number
  ): Promise<{ taskId: string; workspaceId: string; attempt: number } | null>;
  revokeTokens(taskId: string): Promise<void>;
  upsertArtifact(params: {
    taskId: string;
    attempt: number;
    filename: string;
    contentType: string;
    blobKey: string;
    bytes: number;
    sha256: string;
  }): Promise<StoredArtifactRecord>;
  sealArtifacts(taskId: string, attempt: number): Promise<number>;
  listArtifacts(taskId: string, attempt?: number): Promise<StoredArtifactRecord[]>;
  recordInboxFile(params: {
    relPath: string;
    sha256: string;
    status: "accepted" | "ignored" | "quarantined";
    error?: string | null;
  }): Promise<void>;
  saveConfigSnapshot(hash: string, resolvedJson: string): Promise<void>;
  getConfigSnapshot(hash: string): Promise<string | null>;
  transaction<T>(fn: () => Promise<T> | T): Promise<T>;
}

export interface WorkspaceRegistryStore {
  upsertWorkspace(ws: WorkspaceRecord): Promise<void>;
  getWorkspace(id: string): Promise<WorkspaceRecord | null>;
  getWorkspaceBySlug(slug: string): Promise<WorkspaceRecord | null>;
  listWorkspaces(): Promise<WorkspaceRecord[]>;
  deleteWorkspace(id: string): Promise<boolean>;
}

// --- Phase 2: Strict Daemon vs Workspace Config Split & Trust Capabilities ---

export const DaemonCeilingsSchema = z
  .object({
    cpus: z.number().positive().default(4),
    memoryMb: z.number().int().min(128).default(4096),
    pidsLimit: z.number().int().min(32).default(512),
    timeoutSec: z.number().int().min(10).default(900),
    maxConcurrentPerWorkspace: z.number().int().min(1).default(4),
  })
  .strict();
export type DaemonCeilings = z.infer<typeof DaemonCeilingsSchema>;

export const DaemonGrantsSchema = z
  .object({
    egressAllowlist: z
      .array(z.string().min(1))
      .default([
        "api.anthropic.com",
        "generativelanguage.googleapis.com",
        "api.openai.com",
      ]),
    allowSubscriptionAuth: z.boolean().default(true),
  })
  .strict();
export type DaemonGrants = z.infer<typeof DaemonGrantsSchema>;

export const GitModeSchema = z.enum(["worktree", "isolated-ref"]);
export type GitMode = z.infer<typeof GitModeSchema>;

export const DaemonConfigSchema = z
  .object({
    version: z.literal(1).default(1),
    gateway: z
      .object({
        controlHost: z.string().default("127.0.0.1"),
        controlPort: z.number().int().default(4310),
        hooksHost: z.string().default("127.0.0.1"),
        hooksPort: z.number().int().default(4311),
        brokerPort: z.number().int().default(4312),
      })
      .strict()
      .default({}),
    runtime: z
      .object({
        preferred: z.enum(["podman", "docker"]).default("podman"),
        gitMode: GitModeSchema.default("worktree"),
        images: z
          .record(z.string().min(1), z.string().min(1))
          .default({ default: "localhost/ldca-base:local" }),
        network: z.string().default("ldca-net"),
      })
      .strict()
      .default({}),
    visual: VisualConfigSchema.strict().default({}),
    concurrency: z
      .object({
        maxGlobal: z.number().int().min(1).default(2),
        maxVisual: z.number().int().min(1).default(1),
        maxMemoryMb: z.number().int().min(256).default(4096),
      })
      .strict()
      .default({}),
    ceilings: DaemonCeilingsSchema.default({}),
    grants: DaemonGrantsSchema.default({}),
    allowedExtraArgs: z.record(AgentIdSchema, z.array(z.string().min(1))).default({}),
    defaults: FactoryDefaultsSchema.strict().default({}),
    labelPriorities: LabelPrioritiesSchema.default({}),
    guardrails: z.array(ResourceRefSchema).default([]),
    mcps: z.array(McpEntrySchema).default([]),
    memory: DaemonMemoryConfigSchema.default({}),
  })
  .strict();
export type DaemonConfig = z.infer<typeof DaemonConfigSchema>;

/** Workspace MCP auth intentionally omits host envVar / clientIdEnv / clientSecretEnv / tokenUrl. */
export const WorkspaceMcpAuthSchema = z
  .object({
    strategy: z.enum(["none", "api-key", "bearer"]).default("none"),
    headerName: z.string().min(1).optional(),
    scheme: z.string().min(1).optional(),
    ttlSec: z.number().int().positive().optional(),
    loginHint: z.string().min(1).optional(),
  })
  .strict();
export type WorkspaceMcpAuth = z.infer<typeof WorkspaceMcpAuthSchema>;

export const WorkspaceMcpUseSchema = z
  .object({
    use: z.string().min(1),
    enabled: z.boolean().default(true),
    allowedTools: z.array(z.string().min(1)).optional(),
  })
  .strict();

export const WorkspaceMcpInlineSchema = z
  .object({
    name: z.string().min(1),
    enabled: z.boolean().default(true),
    mode: z.enum(["gateway", "direct"]).default("gateway"),
    transport: z.enum(["http", "sse", "stdio"]).default("http"),
    url: z.string().url().optional(),
    headers: z.record(z.string(), z.string()).default({}),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).default([]),
    cwd: z.string().min(1).optional(),
    env: z.record(z.string(), z.string()).default({}),
    allowedTools: z.array(z.string().min(1)).default([]),
    auth: WorkspaceMcpAuthSchema.default({}),
  })
  .strict();

export const WorkspaceMcpFileRefSchema = z
  .object({
    path: z.string().min(1),
    name: z.string().min(1).optional(),
    enabled: z.boolean().default(true),
    mode: z.enum(["gateway", "direct"]).optional(),
    auth: WorkspaceMcpAuthSchema.optional(),
  })
  .strict();

export const WorkspaceMcpEntrySchema = z.union([
  z.string().min(1),
  WorkspaceMcpUseSchema,
  WorkspaceMcpFileRefSchema,
  WorkspaceMcpInlineSchema,
]);
export type WorkspaceMcpEntry = z.infer<typeof WorkspaceMcpEntrySchema>;

export const WorkspaceSandboxSchema = z
  .object({
    cpus: z.number().positive().optional(),
    memoryMb: z.number().int().min(128).optional(),
    pidsLimit: z.number().int().min(32).optional(),
    timeoutSec: z.number().int().min(10).optional(),
    egressAllowlist: z.array(z.string().min(1)).optional(),
  })
  .strict();

export const WorkspaceVerifySchema = z
  .object({
    kind: z.enum(["html-artifact", "none"]).optional(),
    requiredFile: z.string().min(1).optional(),
    requiredTerms: z.array(z.string()).optional(),
    visual: z.boolean().optional(),
  })
  .strict();

export const WorkspaceAgentProfileSchema = z
  .object({
    adapter: AgentIdSchema.optional(),
    imageAlias: z.string().min(1).optional(),
    enabled: z.boolean().default(true),
    model: z.string().min(1).optional(),
    baseUrl: z.string().url().optional(),
    thinkingEffort: ThinkingEffortSchema.optional(),
    temperature: z.number().min(0).max(2).optional(),
    maxTokens: z.number().int().positive().optional(),
    maxTurns: z.number().int().positive().optional(),
    systemPrompt: z.string().optional(),
    systemPromptFile: z.string().min(1).optional(),
    extraArgs: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).default({}),
    guardrails: z.array(ResourceRefSchema).default([]),
    skills: z.array(ResourceRefSchema).default([]),
    mcps: z.array(z.string().min(1)).optional(),
  })
  .strict();
export type WorkspaceAgentProfile = z.infer<typeof WorkspaceAgentProfileSchema>;

export const WorkspaceHookConfigSchema = z
  .object({
    source: z.string().min(1),
    verifier: z.enum(["github", "gitlab", "slack", "generic"]).default("generic"),
    maxBodyBytes: z.number().int().positive().max(26_214_400).default(1_048_576),
  })
  .strict();

export const WorkspaceConfigSchema = z
  .object({
    version: z.literal(1).default(1),
    name: z.string().min(1).max(64).optional(),
    inboxDir: z.string().min(1).default(".ldca-inbox"),
    outputDir: z.string().min(1).optional(),
    defaults: z
      .object({
        agent: z.string().min(1).optional(),
        authMode: AuthModeSchema.optional(),
        priority: PrioritySchema.optional(),
        sandbox: WorkspaceSandboxSchema.optional(),
        verify: WorkspaceVerifySchema.optional(),
      })
      .strict()
      .optional(),
    labelPriorities: LabelPrioritiesSchema.default({}),
    agents: z.record(z.string().min(1), WorkspaceAgentProfileSchema).default({}),
    guardrails: z.array(ResourceRefSchema).default([]),
    skills: z.array(ResourceRefSchema).default([]),
    mcps: z.array(WorkspaceMcpEntrySchema).default([]),
    rules: z.array(TriggerRuleSchema).default([]),
    hooks: z.record(z.string().min(1), WorkspaceHookConfigSchema).default({}),
    memory: WorkspaceMemoryConfigSchema.optional(),
  })
  .strict();
export type WorkspaceConfig = z.infer<typeof WorkspaceConfigSchema>;

export interface WorkspaceCapabilitySet {
  egressAllowlist: string[];
  mcpOrigins: string[];
  sharedMcps: string[];
  adapters: string[];
  imageAliases: string[];
  extraArgs: string[];
  maxCpus: number;
  maxMemoryMb: number;
  maxPidsLimit: number;
  maxTimeoutSec: number;
  authModes: string[];
  approvalBypassed: boolean;
  verifyDisabled: boolean;
  hooks: string[];
  memoryScopes?: string[];
}

export interface ResolvedWorkspaceConfig {
  workspaceId: string;
  configPath: string;
  inputDir: string;
  inboxDir: string;
  proposedOutputDir?: string;
  configHash: string;
  capabilities: WorkspaceCapabilitySet;
  daemonGuardrailsCount: number;
  resolved: ResolvedFactoryConfig;
  hooks: Record<string, z.infer<typeof WorkspaceHookConfigSchema>>;
  sharedMcpRefs: string[];
  imageAliases: Record<string, string>;
}
