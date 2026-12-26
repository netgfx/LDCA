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
  configPath: string;
  activeConfigHash: string | null;
  status: "active" | "paused" | "pending_trust" | "unavailable" | "config_error" | "detaching";
  statusDetail: string | null;
  maxConcurrent: number;
  weight: number;
  counts?: { queued: number; running: number; awaitingReview: number; total: number };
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

export interface TaskSummary {
  id: string;
  workspaceId?: string;
  workspaceSlug?: string;
  state: string;
  priority?: number;
  updatedAt: string;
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
  allowedInboxAgents: string[] | null;
  builtInLabelPriorities: Record<string, number>;
  daemonLabelPriorities: Record<string, number>;
  workspaceLabelPriorities: Record<string, number>;
  hooks: Record<string, { source: string; verifier: string; maxBodyBytes: number }>;
  hookSecrets: Record<string, { present: boolean; expiresAt: string | null }>;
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
    manifest: Record<string, unknown> | null;
    summaryText: string | null;
    artifacts: string[];
    screenshots: string[];
    htmlPreviewFile: string | null;
  } | null;
  gitDiff: {
    available: boolean;
    refName: string | null;
    commitSha: string | null;
    stat: string;
    diff: string;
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
  inspectFolder: (body: { inputDir: string; outputDir?: string; excludeWorkspaceId?: string }) =>
    apiFetch<InspectFolderResult>("/api/wizard/inspect-folder", { method: "POST", body: JSON.stringify(body) }),
  checkResourcePath: (body: { inputDir: string; relPath: string }) =>
    apiFetch<{ ok: boolean; resolved?: string; isFile?: boolean; isDirectory?: boolean; error?: string }>(
      "/api/wizard/check-resource-path",
      { method: "POST", body: JSON.stringify(body) }
    ),
  validateWizard: (body: {
    inputDir: string;
    outputDir: string;
    maxConcurrent: number;
    format: "yaml" | "json";
    config: unknown;
    excludeWorkspaceId?: string;
  }) => apiFetch<ValidateWizardResult>("/api/wizard/validate", { method: "POST", body: JSON.stringify(body) }),
  applyWizard: (body: {
    inputDir: string;
    outputDir: string;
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
  getRunDetail: (taskId: string, workspaceId?: string) =>
    apiFetch<RunDetailResponse>(
      `/api/runs/${encodeURIComponent(taskId)}${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ""}`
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
  getDaemonSettings: () => apiFetch<DaemonSettingsResponse>("/api/settings/daemon"),
  saveDaemonSettings: (body: { config?: unknown; rawYaml?: string }) =>
    apiFetch<{ ok: boolean; configPath: string; config: DaemonSettingsResponse["config"]; yaml: string; reloadedDaemon: boolean }>(
      "/api/settings/daemon",
      { method: "POST", body: JSON.stringify(body) }
    ),
};
