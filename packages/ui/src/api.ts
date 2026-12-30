import type { AgentActivityFeed } from "./agent-activity.js";

export interface SessionInfo {
  csrfToken: string;
  ldcaHome: string;
  platform: string;
}

export interface DaemonInfo {
  running: boolean;
  pid: number | null;
  controlPort: number | null;
  controlHost: string;
  hooksPort: number | null;
  activeRuns: number;
  usedMemoryMb: number;
  maxGlobal: number;
  maxMemoryMb: number;
  circuitBreaker: string;
  stopping: boolean;
  runtime: string;
  ldcaHome: string;
  logTail: string[];
  configError: string | null;
}

export interface RuntimeProbeInfo {
  ok: boolean;
  probe: {
    os: string;
    arch: string;
    runtimeBin: string;
    runtimeVersion: string;
    rootless: boolean;
    cgroupVersion: string;
    gatewayHost: string;
  } | null;
  error: string | null;
}

export interface WorkspaceSummary {
  id: string;
  slug: string;
  inputDir: string;
  outputDir: string;
  workOutputDir?: string | null;
  configPath: string;
  activeConfigHash: string | null;
  status: "active" | "paused" | "pending_trust" | "unavailable" | "config_error" | "detaching";
  statusDetail: string | null;
  maxConcurrent: number;
  weight: number;
  counts?: { queued: number; running: number; waitingForResponse?: number; awaitingReview: number; total: number };
}

export interface TrustDiffResponse {
  workspaceId: string;
  slug: string;
  approved: Record<string, unknown> | null;
  proposed: Record<string, unknown> | null;
  isSubset: boolean;
  expansions: string[];
  error: string | null;
}

export interface TaskQuestionView {
  id: string;
  workspaceId: string;
  taskId: string;
  attempt: number;
  question: string;
  options: string[];
  context: string | null;
  status: "open" | "answered" | "cancelled";
  channel: "local" | "github" | "gitlab";
  mention: string | null;
  externalRef: {
    provider: "github" | "gitlab";
    repoOrProject: string;
    issueNumber: number;
    creatorLogin?: string;
    issueUrl?: string;
    commentId?: string;
    commentUrl?: string;
  } | null;
  deliveryStatus: "none" | "sent" | "failed";
  deliveryError: string | null;
  answer: string | null;
  answeredBy: string | null;
  answerSource: "ui" | "api" | "github" | "gitlab" | null;
  createdAt: string;
  answeredAt: string | null;
}

export interface TaskSummary {
  id: string;
  workspaceId?: string;
  workspaceSlug?: string;
  state: string;
  priority?: number;
  updatedAt: string;
  openQuestion?: TaskQuestionView;
  envelope?: {
    title?: string;
    agent?: string;
    priority?: number;
    createdAt?: string;
    trigger?: { source?: string; ruleId?: string };
  };
}

export interface DirEntryInfo {
  name: string;
  path: string;
  isGitRepo: boolean;
  hasConfig: boolean;
  configFile: string | null;
  hasInbox: boolean;
}

export interface ListDirsResult {
  currentPath: string | null;
  parentPath: string | null;
  isRootList: boolean;
  currentMeta: {
    isGitRepo: boolean;
    hasConfig: boolean;
    configFile: string | null;
    hasInbox: boolean;
  } | null;
  entries: DirEntryInfo[];
}

let csrfToken = "";

export async function initSession(): Promise<SessionInfo> {
  const res = await fetch("/api/session", { credentials: "same-origin" });
  if (!res.ok) throw new Error(`Failed to initialize UI session (${res.status})`);
  const data = (await res.json()) as SessionInfo;
  csrfToken = data.csrfToken;
  return data;
}

async function apiFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = {
    ...(init.headers as Record<string, string> | undefined),
  };
  if (method !== "GET" && method !== "HEAD") {
    if (!csrfToken) await initSession();
    headers["X-LDCA-CSRF"] = csrfToken;
    if (init.body && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
  }
  const res = await fetch(url, {
    ...init,
    method,
    headers,
    credentials: "same-origin",
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new Error(typeof data.error === "string" ? data.error : `Request failed (${res.status})`);
  }
  return data as T;
}

export interface WizardContext {
  ldcaHome: string;
  adapters: string[];
  ceilings: {
    cpus: number;
    memoryMb: number;
    pidsLimit: number;
    timeoutSec: number;
    maxConcurrentPerWorkspace: number;
  };
  grants: {
    egressAllowlist: string[];
    allowSubscriptionAuth: boolean;
  };
  imageAliases: string[];
  allowedExtraArgs: Record<string, string[]>;
  defaults: {
    agent: string;
    authMode: "subscription" | "gateway-proxy";
    priority: number;
    sandbox: {
      cpus: number;
      memoryMb: number;
      pidsLimit: number;
      timeoutSec: number;
      egressAllowlist: string[];
    };
    verify: {
      kind: "html-artifact" | "none";
      requiredFile: string;
      requiredTerms: string[];
      visual: boolean;
    };
  };
  builtInLabelPriorities: Record<string, number>;
  daemonLabelPriorities: Record<string, number>;
  sharedMcps: Array<{
    name: string;
    mode: string;
    transport: string;
    url: string | null;
    authStrategy: string;
    grantedWorkspaces: string[];
  }>;
}

export interface InspectFolderResult {
  inputDir: string;
  defaultRunsDir?: string;
  suggestedSlug: string;
  suggestedOutputDir: string;
  isGitRepo: boolean;
  gitBranch: string | null;
  hasInbox: boolean;
  existingConfigFile: string | null;
  existingFormat: "yaml" | "json";
  existingConfig: Record<string, unknown> | null;
  configParseError: string | null;
  alreadyAttached: WorkspaceSummary | null;
  suggestedResources: string[];
  overlapErrors: string[];
}

export interface ValidateWizardResult {
  ok: boolean;
  formatted: string;
  errors: string[];
  warnings: string[];
  capabilities: {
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
  } | null;
}

export interface AuthSessionMeta {
  scope: string;
  name: string;
  strategy: string;
  version: number;
  expiresAt: string | null;
}

export interface LaunchContext {
  workspace: WorkspaceSummary;
  daemonRunning: boolean;
  hooksBaseUrl: string;
  inboxDir: string;
  defaults: WizardContext["defaults"];
  agents: string[];
  agentProfiles?: Record<string, { adapter: string; enabled: boolean; baseUrl?: string }>;
  authSessions?: AuthSessionMeta[];
  allowedInboxAgents: string[] | null;
  builtInLabelPriorities: Record<string, number>;
  daemonLabelPriorities: Record<string, number>;
  workspaceLabelPriorities: Record<string, number>;
  hooks: Record<string, { source: string; verifier: string; maxBodyBytes: number }>;
  hookSecrets: Record<string, { present: boolean; expiresAt: string | null }>;
  replyTokens?: Record<string, { present: boolean; expiresAt: string | null }>;
  rules: Array<{
    id: string;
    enabled: boolean;
    source: string;
    match: Record<string, unknown>;
    cooldownMs: number;
    priority: number;
    defaultAgent: string;
    approvalRequired: boolean;
  }>;
}

export interface RunDetailResponse {
  task: TaskSummary & {
    leaseEpoch?: number;
    attempts?: number;
    maxAttempts?: number;
    envelope?: {
      title?: string;
      prompt?: string;
      agent?: string;
      priority?: number;
      createdAt?: string;
      approvalRequired?: boolean;
      trigger?: { source?: string; ruleId?: string };
      metadata?: Record<string, unknown>;
    };
  };
  workspace: {
    id: string;
    slug: string;
    inputDir: string;
    outputDir: string;
  };
  events: Array<{
    ts: string;
    source: string;
    kind: string;
    message: string;
    data?: Record<string, unknown>;
  }>;
  questions?: TaskQuestionView[];
  dbArtifacts: Array<{
    filename: string;
    bytes: number;
    sha256: string;
    contentType: string;
    sealed?: boolean;
  }>;
  bundle: {
    dir: string;
    logsText: string | null;
    logsTotalBytes?: number;
    logsTruncated?: boolean;
    agentResult?: {
      text: string;
      isError: boolean;
      model: string | null;
      numTurns: number | null;
      durationMs: number | null;
      totalCostUsd: number | null;
      stopReason: string | null;
      untrackedFiles: string[];
    } | null;
    liveActivity?: AgentActivityFeed | null;
    manifest: Record<string, unknown> | null;
    summaryText: string | null;
    artifacts: string[];
    uncommittedManifest?: {
      version: number;
      exportedPrefix: string;
      patchFile: string | null;
      containerBranch?: string | null;
      files: Array<{
        path: string;
        status: string;
        bytes: number;
        sha256: string;
        exportedAs: string;
      }>;
      skipped: Array<{
        path: string;
        status: string;
        reason: string;
      }>;
    } | null;
    screenshots: string[];
    htmlPreviewFile: string | null;
  } | null;
  gitDiff: {
    available: boolean;
    refName: string | null;
    commitSha: string | null;
    stat: string;
    diff: string;
    gitMode?: "worktree" | "isolated-ref";
    branchName?: string | null;
    worktreeDir?: string | null;
    patchApplied?: boolean;
  };
}

export interface DaemonSettingsResponse {
  ldcaHome: string;
  configPath: string;
  exists: boolean;
  config: {
    version: 1;
    gateway: {
      controlHost: string;
      controlPort: number;
      hooksHost: string;
      hooksPort: number;
      brokerPort: number;
    };
    runtime: {
      preferred: "podman" | "docker";
      gitMode: "worktree" | "isolated-ref";
      images: Record<string, string>;
      network: string;
    };
    visual: {
      enabled: boolean;
      browserPath?: string;
      desktopViewport: { width: number; height: number };
      narrowViewport: { width: number; height: number };
    };
    concurrency: {
      maxGlobal: number;
      maxVisual: number;
      maxMemoryMb: number;
    };
    ceilings: {
      cpus: number;
      memoryMb: number;
      pidsLimit: number;
      timeoutSec: number;
      maxConcurrentPerWorkspace: number;
    };
    grants: {
      egressAllowlist: string[];
      allowSubscriptionAuth: boolean;
    };
    allowedExtraArgs: Record<string, string[]>;
    defaults: WizardContext["defaults"];
    labelPriorities: Record<string, number>;
    guardrails: unknown[];
    mcps: unknown[];
  };
  yaml: string;
  parseError: string | null;
}

export interface MemoryEntryView {
  id: string;
  scope: string;
  kind: "decision" | "gotcha" | "fact" | "command";
  title: string;
  normalizedTitle: string;
  body: string;
  bodyBytes: number;
  tags: string[];
  importance: number;
  status: "active" | "pending" | "superseded" | "archived";
  trust: "agent" | "operator";
  contentHash: string;
  supersedesId: string | null;
  source: {
    workspaceId?: string;
    taskId?: string;
    agent?: string;
    trigger?: string;
  };
  createdAt: string;
  updatedAt: string;
  updatedMs: number;
  useCount: number;
}

export interface MemoryMetricsView {
  total: number;
  byStatus: Record<"active" | "pending" | "superseded" | "archived", number>;
  byKind: Record<"decision" | "gotcha" | "fact" | "command", number>;
  byTrust: Record<"agent" | "operator", number>;
  totalBytes: number;
  activeBytes: number;
  avgBodyBytes: number;
  totalUseCount: number;
  capacityUsed: number;
  capacityMax: number;
  capacityPct: number;
  topUsed: Array<{
    id: string;
    title: string;
    kind: "decision" | "gotcha" | "fact" | "command";
    useCount: number;
    bytes: number;
  }>;
  latestUpdatedAt: string | null;
}

export interface MemoriesResponse {
  scope: string;
  scopeLabel: string;
  source: "daemon" | "offline";
  config: {
    enabled: boolean;
    provider: string;
    allowShared: boolean;
    trustedTriggers: string[];
    limits: {
      maxEntriesPerScope: number;
      maxWritesPerTask: number;
      maxBodyBytes: number;
      indexLimit: number;
    };
  };
  metrics: MemoryMetricsView;
  entries: MemoryEntryView[];
}

export const api = {
  getDaemon: () => apiFetch<{ daemon: DaemonInfo; runtimeProbe: RuntimeProbeInfo }>("/api/daemon"),
  startDaemon: () => apiFetch<{ started: boolean; status: DaemonInfo; error?: string }>("/api/daemon/start", { method: "POST" }),
  stopDaemon: () => apiFetch<{ ok: boolean; daemon: DaemonInfo }>("/api/daemon/stop", { method: "POST" }),
  reloadDaemon: () => apiFetch<{ ok: boolean }>("/api/daemon/reload", { method: "POST" }),
  getWorkspaces: () => apiFetch<{ source: "daemon" | "offline"; workspaces: WorkspaceSummary[] }>("/api/workspaces"),
  getTrustDiff: (id: string) => apiFetch<TrustDiffResponse>(`/api/workspaces/${encodeURIComponent(id)}/trust-diff`),
  pauseWorkspace: (id: string) => apiFetch<{ workspace: WorkspaceSummary }>(`/api/workspaces/${encodeURIComponent(id)}/pause`, { method: "POST" }),
  resumeWorkspace: (id: string) => apiFetch<{ workspace: WorkspaceSummary }>(`/api/workspaces/${encodeURIComponent(id)}/resume`, { method: "POST" }),
  trustWorkspace: (id: string) => apiFetch<{ workspace: WorkspaceSummary }>(`/api/workspaces/${encodeURIComponent(id)}/trust`, { method: "POST" }),
  reloadWorkspace: (id: string) => apiFetch<{ workspace: WorkspaceSummary; status?: string; expansions?: string[] }>(`/api/workspaces/${encodeURIComponent(id)}/reload`, { method: "POST" }),
  detachWorkspace: (id: string, opts: { cancelRunning: boolean; purge: boolean }) =>
    apiFetch<{ workspace: WorkspaceSummary; purged: boolean }>(`/api/workspaces/${encodeURIComponent(id)}/detach`, {
      method: "POST",
      body: JSON.stringify(opts),
    }),
  getTasks: () => apiFetch<{ tasks: TaskSummary[] }>("/api/tasks"),
  pickFolderNative: () =>
    apiFetch<{ ok: boolean; path?: string; reason?: string; error?: string }>("/api/system/pick-folder", {
      method: "POST",
    }),
  listDirs: (dirPath?: string) =>
    apiFetch<ListDirsResult>(`/api/system/list-dirs${dirPath ? `?path=${encodeURIComponent(dirPath)}` : ""}`),
  getWizardContext: () => apiFetch<WizardContext>("/api/wizard/context"),
  inspectFolder: (body: { inputDir: string; outputDir?: string; workOutputDir?: string | null; excludeWorkspaceId?: string }) =>
    apiFetch<InspectFolderResult>("/api/wizard/inspect-folder", { method: "POST", body: JSON.stringify(body) }),
  checkResourcePath: (body: { inputDir: string; relPath: string }) =>
    apiFetch<{ ok: boolean; resolved?: string; isFile?: boolean; isDirectory?: boolean; error?: string }>(
      "/api/wizard/check-resource-path",
      { method: "POST", body: JSON.stringify(body) }
    ),
  validateWizard: (body: {
    inputDir: string;
    outputDir?: string;
    workOutputDir?: string | null;
    maxConcurrent: number;
    format: "yaml" | "json";
    config: unknown;
    excludeWorkspaceId?: string;
  }) => apiFetch<ValidateWizardResult>("/api/wizard/validate", { method: "POST", body: JSON.stringify(body) }),
  applyWizard: (body: {
    inputDir: string;
    outputDir?: string;
    workOutputDir?: string | null;
    slug: string;
    maxConcurrent: number;
    format: "yaml" | "json";
    config: unknown;
    workspaceId?: string;
  }) =>
    apiFetch<{
      ok: boolean;
      workspace: WorkspaceSummary;
      configPath: string;
      inboxDir: string;
      sharedMcpRefs: string[];
    }>("/api/wizard/apply", { method: "POST", body: JSON.stringify(body) }),
  listAuthSessions: (scope?: string) =>
    apiFetch<{ sessions: AuthSessionMeta[] }>(`/api/auth/sessions${scope ? `?scope=${encodeURIComponent(scope)}` : ""}`),
  saveAuthToken: (body: {
    scope: string;
    name: string;
    strategy: "bearer" | "api-key";
    token: string;
    expiresInSec?: number;
  }) => apiFetch<{ ok: boolean; session: AuthSessionMeta }>("/api/auth/token", { method: "POST", body: JSON.stringify(body) }),
  deleteAuthToken: (body: { scope: string; name: string }) =>
    apiFetch<{ ok: boolean; removed: boolean }>("/api/auth/token", { method: "DELETE", body: JSON.stringify(body) }),
  grantSharedMcp: (body: { mcpName: string; workspaceId: string }) =>
    apiFetch<{ ok: boolean }>("/api/auth/grant", { method: "POST", body: JSON.stringify(body) }),
  getLaunchContext: (workspaceId: string) =>
    apiFetch<LaunchContext>(`/api/workspaces/${encodeURIComponent(workspaceId)}/launch-context`),
  queueTask: (
    workspaceId: string,
    body: {
      title: string;
      prompt: string;
      agent: string;
      labels: string[];
      priority?: number;
      verify: { kind: "html-artifact" | "none"; requiredFile: string; requiredTerms: string[]; visual: boolean };
      approvalRequired: boolean;
    }
  ) =>
    apiFetch<{ ok: boolean; filename: string; filePath: string; priority: number; daemonRunning: boolean }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/queue-task`,
      { method: "POST", body: JSON.stringify(body) }
    ),
  configureHook: (
    workspaceId: string,
    body: {
      provider: "github" | "gitlab" | "generic";
      hookId: string;
      label: string;
      cooldownMs: number;
      defaultAgent: string;
      approvalRequired: boolean;
      githubActions?: Array<"labeled" | "opened" | "edited">;
    }
  ) =>
    apiFetch<{ ok: boolean; hookId: string; ruleId: string; hooks: LaunchContext["hooks"] }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/configure-hook`,
      { method: "POST", body: JSON.stringify(body) }
    ),
  saveHookSecret: (workspaceId: string, body: { hookId: string; secret: string }) =>
    apiFetch<{ ok: boolean; hookId: string; version: number; expiresAt: string | null }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/hook-secret`,
      { method: "POST", body: JSON.stringify(body) }
    ),
  revealHookSecret: (workspaceId: string, body: { hookId: string }) =>
    apiFetch<{ ok: boolean; hookId: string; secret: string; expiresAt: string | null }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/hook-secret/reveal`,
      { method: "POST", body: JSON.stringify(body) }
    ),
  testHook: (workspaceId: string, body: { hookId: string; label: string }) =>
    apiFetch<{
      ok: boolean;
      status: number;
      verifier: string;
      targetUrl: string;
      response?: unknown;
      error?: string;
    }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/test-hook`, {
      method: "POST",
      body: JSON.stringify(body),
    }),
  writeIssueTemplate: (workspaceId: string, body: { provider?: "github" | "gitlab"; content: string; filename?: string }) =>
    apiFetch<{ ok: boolean; path: string; relativePath: string }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/write-issue-template`,
      { method: "POST", body: JSON.stringify(body) }
    ),
  getRunDetail: (taskId: string, workspaceId?: string) =>
    apiFetch<RunDetailResponse>(
      `/api/runs/${encodeURIComponent(taskId)}${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`
    ),
  saveReplyToken: (workspaceId: string, body: { provider: "github" | "gitlab"; token: string }) =>
    apiFetch<{ ok: boolean; provider: string; version: number; expiresAt: string | null }>(
      `/api/workspaces/${encodeURIComponent(workspaceId)}/reply-token`,
      { method: "POST", body: JSON.stringify(body) }
    ),
  answerRun: (
    taskId: string,
    workspaceId: string | undefined,
    body: { answer: string; questionId?: string; answeredBy?: string }
  ) =>
    apiFetch<{ ok: boolean; question: TaskQuestionView; task: TaskSummary }>(
      `/api/runs/${encodeURIComponent(taskId)}/answer${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`,
      { method: "POST", body: JSON.stringify(body) }
    ),
  approveRun: (taskId: string, workspaceId?: string) =>
    apiFetch<{ task: TaskSummary }>(
      `/api/runs/${encodeURIComponent(taskId)}/approve${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`,
      { method: "POST" }
    ),
  cancelRun: (taskId: string, workspaceId?: string) =>
    apiFetch<{ task: TaskSummary }>(
      `/api/runs/${encodeURIComponent(taskId)}/cancel${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`,
      { method: "POST" }
    ),
  restartRun: (
    taskId: string,
    workspaceId: string | undefined,
    body: {
      agent?: string;
      priority?: number;
      approvalRequired?: boolean;
      useLatestConfig?: boolean;
    } = {}
  ) =>
    apiFetch<{
      accepted: boolean;
      restartedFromTaskId: string;
      daemonRunning?: boolean;
      task: TaskSummary;
    }>(
      `/api/runs/${encodeURIComponent(taskId)}/restart${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`,
      { method: "POST", body: JSON.stringify(body) }
    ),
  getDaemonSettings: () => apiFetch<DaemonSettingsResponse>("/api/settings/daemon"),
  saveDaemonSettings: (body: { config?: unknown; rawYaml?: string }) =>
    apiFetch<{ ok: boolean; configPath: string; config: DaemonSettingsResponse["config"]; yaml: string; reloadedDaemon: boolean }>(
      "/api/settings/daemon",
      { method: "POST", body: JSON.stringify(body) }
    ),
  getMemories: (params: { scope: string; status?: string; kind?: string; q?: string }) => {
    const qs = new URLSearchParams({ scope: params.scope });
    if (params.status) qs.set("status", params.status);
    if (params.kind) qs.set("kind", params.kind);
    if (params.q) qs.set("q", params.q);
    return apiFetch<MemoriesResponse>(`/api/memories?${qs.toString()}`);
  },
  createMemory: (body: {
    scope: string;
    kind: "decision" | "gotcha" | "fact" | "command";
    title: string;
    body: string;
    tags?: string[];
    importance?: number;
  }) => apiFetch<{ entry: MemoryEntryView; deduplicated: boolean }>("/api/memories", { method: "POST", body: JSON.stringify(body) }),
  promoteMemory: (memId: string, scope: string) =>
    apiFetch<{ entry: MemoryEntryView }>(`/api/memories/${encodeURIComponent(memId)}/promote`, {
      method: "POST",
      body: JSON.stringify({ scope }),
    }),
  archiveMemory: (memId: string, scope: string) =>
    apiFetch<{ entry: MemoryEntryView }>(`/api/memories/${encodeURIComponent(memId)}/archive`, {
      method: "POST",
      body: JSON.stringify({ scope }),
    }),
  shareMemory: (memId: string, scope: string) =>
    apiFetch<{ entry: MemoryEntryView; deduplicated: boolean }>(`/api/memories/${encodeURIComponent(memId)}/share`, {
      method: "POST",
      body: JSON.stringify({ scope }),
    }),
  deleteMemory: (memId: string, scope: string) =>
    apiFetch<{ ok: boolean }>(
      `/api/memories/${encodeURIComponent(memId)}?scope=${encodeURIComponent(scope)}`,
      { method: "DELETE" }
    ),
};
