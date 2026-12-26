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
};
