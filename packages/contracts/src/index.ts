import { z } from "zod";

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
] as const;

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

export const FactoryDefaultsSchema = z.object({
  agent: z.string().min(1).default("demo-builder"),
  authMode: z.enum(["gateway-proxy", "oauth-mount"]).default("gateway-proxy"),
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
  priority: z.number().int().default(5),
  defaultAgent: z.string().min(1).default("demo-builder"),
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
  authMode: z.enum(["gateway-proxy", "oauth-mount"]).default("gateway-proxy"),
  sandbox: SandboxConfigSchema.default({}),
  verify: VerifyConfigSchema.default({}),
  approvalRequired: z.boolean().default(false),
  priority: z.number().int().default(5),
  createdAt: z.string().datetime(),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
export type TaskEnvelope = z.infer<typeof TaskEnvelopeSchema>;

export const AgentEventSchema = z.object({
  ts: z.string().datetime(),
  taskId: z.string().min(1),
  source: z.enum(["trigger", "gateway", "runtime", "agent", "egress", "mcp", "verifier"]),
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
    "error",
    "exit",
  ]),
  message: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type AgentEvent = z.infer<typeof AgentEventSchema>;

export const ArtifactUploadSchema = z.object({
  filename: z.string().min(1).max(160),
  contentBase64: z.string().min(1),
  contentType: z.string().default("application/octet-stream"),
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
      host: z.string().default("0.0.0.0"),
      port: z.number().int().default(4310),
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
  visual: VisualConfig;
  agents: Record<string, ResolvedAgentProfile>;
  guardrails: ResolvedResource[];
  skills: ResolvedResource[];
  mcps: McpServerConfig[];
  rules: TriggerRule[];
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

/** Check allowed filename to prevent path traversal when staging artifacts. */
export function sanitizeArtifactFilename(raw: string): string {
  const base = raw.replaceAll("\\", "/").split("/").pop() ?? "";
  const clean = base.replace(/[^a-zA-Z0-9._-]/g, "-").replace(/^\.+/, "");
  if (!clean || clean === "." || clean === "..") {
    throw new Error(`Invalid artifact filename: ${raw}`);
  }
  return clean;
}
