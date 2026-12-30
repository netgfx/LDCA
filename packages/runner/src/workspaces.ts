import { randomBytes } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  ResolvedWorkspaceConfig,
  WorkspaceCapabilitySet,
  WorkspaceRecord,
  WorkspaceRegistryStore,
  WorkspaceStore,
} from "@ldca/contracts";
import {
  isCapabilitySubset,
  loadAndResolveWorkspaceConfig,
  type LoadedDaemonConfig,
} from "@ldca/triggers";

export interface WorkspaceDbPort {
  registry: WorkspaceRegistryStore;
  forWorkspace(
    workspaceId: string
  ): Pick<WorkspaceStore, "saveConfigSnapshot" | "getConfigSnapshot" | "listTasks" | "requestCancel">;
}

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function encodeTime(ms: number, len: number): string {
  let out = "";
  let n = ms;
  for (let i = len; i > 0; i--) {
    out = CROCKFORD[n % 32] + out;
    n = Math.floor(n / 32);
  }
  return out;
}

function encodeRandom(len: number): string {
  const bytes = randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += CROCKFORD[bytes[i]! % 32];
  }
  return out;
}

/** Generate a sortable random workspace ID stored only in the daemon registry. */
export function generateWorkspaceId(nowMs = Date.now()): string {
  return `ws_${encodeTime(nowMs, 10)}${encodeRandom(16)}`;
}

export function slugifyName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "workspace";
}

export function canonicalPathKey(p: string): string {
  let resolved: string;
  try {
    resolved = existsSync(p) ? realpathSync.native(p) : path.resolve(p);
  } catch {
    resolved = path.resolve(p);
  }
  const normalized = path.normalize(resolved).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function isSameOrInside(child: string, parent: string): boolean {
  const kc = canonicalPathKey(child);
  const kp = canonicalPathKey(parent);
  if (kc === kp) return true;
  const rel = path.relative(kp, kc);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function pathsOverlap(a: string, b: string): boolean {
  return isSameOrInside(a, b) || isSameOrInside(b, a);
}

export function getWorkspaceOutputBundleDir(
  outputDir: string,
  slug: string,
  workspaceId: string,
  taskId: string,
  createdAtIso: string
): string {
  const id6 = workspaceId.replace(/^ws_/, "").slice(-6).toLowerCase();
  const day = createdAtIso.slice(0, 10);
  return path.resolve(outputDir, `${slug}--${id6}`, day, taskId);
}

async function getStoredInboxDir(db: WorkspaceDbPort, ws: WorkspaceRecord): Promise<string> {
  if (ws.activeConfigHash) {
    const snap = await db.forWorkspace(ws.id).getConfigSnapshot(ws.activeConfigHash);
    if (snap) {
      try {
        const parsed = JSON.parse(snap) as { inboxDir?: string };
        if (parsed.inboxDir) return parsed.inboxDir;
      } catch {
        // fall through
      }
    }
  }
  return path.join(ws.inputDir, ".ldca-inbox");
}

export function getDefaultRunsDir(ldcaHome: string): string {
  return path.join(path.resolve(ldcaHome), "runs");
}

export async function validateWorkspacePaths(params: {
  db: WorkspaceDbPort;
  inputDir: string;
  inboxDir: string;
  outputDir: string;
  workOutputDir?: string | null;
  ldcaHome: string;
  existingWorkspaces: WorkspaceRecord[];
  excludeWorkspaceId?: string;
}): Promise<void> {
  const { db, inputDir, inboxDir, outputDir, workOutputDir, ldcaHome, existingWorkspaces, excludeWorkspaceId } = params;
  const defaultRunsDir = getDefaultRunsDir(ldcaHome);

  if (pathsOverlap(inputDir, ldcaHome)) {
    throw new Error(`Workspace inputDir (${inputDir}) must not overlap LDCA_HOME (${ldcaHome})`);
  }
  if (pathsOverlap(inboxDir, ldcaHome)) {
    throw new Error(`Workspace inboxDir (${inboxDir}) must not overlap LDCA_HOME (${ldcaHome})`);
  }
  if (pathsOverlap(outputDir, ldcaHome) && !isSameOrInside(outputDir, defaultRunsDir)) {
    throw new Error(`Workspace outputDir (${outputDir}) must not overlap LDCA_HOME (${ldcaHome}) except under ${defaultRunsDir}`);
  }
  if (isSameOrInside(outputDir, inboxDir)) {
    throw new Error(`Workspace outputDir (${outputDir}) must not be inside or equal to inboxDir (${inboxDir})`);
  }
  if (workOutputDir) {
    if (pathsOverlap(workOutputDir, ldcaHome) && !isSameOrInside(workOutputDir, defaultRunsDir)) {
      throw new Error(`Workspace workOutputDir (${workOutputDir}) must not overlap LDCA_HOME (${ldcaHome}) except under ${defaultRunsDir}`);
    }
    if (isSameOrInside(workOutputDir, inboxDir)) {
      throw new Error(`Workspace workOutputDir (${workOutputDir}) must not be inside or equal to inboxDir (${inboxDir})`);
    }
  }

  for (const other of existingWorkspaces) {
    if (other.id === excludeWorkspaceId || !other.inputDir || !other.outputDir) continue;
    const otherInbox = await getStoredInboxDir(db, other);
    if (pathsOverlap(inboxDir, otherInbox)) {
      throw new Error(
        `Workspace inboxDir (${inboxDir}) overlaps workspace "${other.slug}" inboxDir (${otherInbox})`
      );
    }
    if (isSameOrInside(other.outputDir, inboxDir)) {
      throw new Error(
        `Workspace inboxDir (${inboxDir}) overlaps workspace "${other.slug}" outputDir (${other.outputDir})`
      );
    }
    if (isSameOrInside(outputDir, otherInbox)) {
      throw new Error(
        `Workspace outputDir (${outputDir}) overlaps workspace "${other.slug}" inboxDir (${otherInbox})`
      );
    }
    if (other.workOutputDir && isSameOrInside(other.workOutputDir, inboxDir)) {
      throw new Error(
        `Workspace inboxDir (${inboxDir}) overlaps workspace "${other.slug}" workOutputDir (${other.workOutputDir})`
      );
    }
    if (workOutputDir && isSameOrInside(workOutputDir, otherInbox)) {
      throw new Error(
        `Workspace workOutputDir (${workOutputDir}) overlaps workspace "${other.slug}" inboxDir (${otherInbox})`
      );
    }
  }
}

export async function initWorkspaceTemplate(
  dir: string,
  opts: { name?: string; force?: boolean } = {}
): Promise<{ configPath: string; inboxDir: string }> {
  const absDir = path.resolve(dir);
  await mkdir(absDir, { recursive: true });
  const existing = ["ldca.yaml", "ldca.yml", "ldca.json"].find((f) =>
    existsSync(path.join(absDir, f))
  );
  if (existing && !opts.force) {
    throw new Error(`Workspace config already exists at ${path.join(absDir, existing)}`);
  }

  const slug = slugifyName(opts.name ?? path.basename(absDir));
  const configPath = path.join(absDir, "ldca.yaml");
  const inboxDir = path.join(absDir, ".ldca-inbox");
  await mkdir(inboxDir, { recursive: true });

  const template = `# LDCA Workspace Configuration (discovered automatically by \`ldca attach\`).
version: 1
name: "${slug}"
inboxDir: ".ldca-inbox"
# outputDir: ".ldca-output" # optional override; defaults to ~/.ldca/runs/ so repo stays clean

defaults:
  agent: "demo-builder"
  authMode: "subscription"
  priority: 5 # 0 (highest) to 9 (lowest)
  sandbox:
    cpus: 1
    memoryMb: 512
    pidsLimit: 128
    timeoutSec: 180
    egressAllowlist:
      - "api.anthropic.com"
  verify:
    kind: "html-artifact"
    requiredFile: "ldca-stack-overview.html"
    requiredTerms:
      - "LDCA"
    visual: true

# Override built-in label priorities (production-bug=0, bug=1) or declare custom labels.
labelPriorities: {}
  # customer-escalation: 0

agents:
  demo-builder:
    adapter: "demo-builder"
    enabled: true
  claude-code:
    adapter: "claude-code"
    enabled: true
    model: "claude-opus-5-6"
    thinkingEffort: "high"

guardrails: []
skills: []
mcps: []

rules:
  - id: inbox-task-file
    enabled: true
    source: "fs:inbox"
    match:
      kind: "task"
    cooldownMs: 0
    priority: 5
    defaultAgent: "demo-builder"
    approvalRequired: false

  - id: github-labeled-issue
    enabled: true
    source: "webhook:github"
    match:
      action: "labeled"
      label.name: "agent-ready"
    dedupeField: "issue.number"
    cooldownMs: 300000
    priority: 3
    defaultAgent: "claude-code"
    promptTemplate: "Handle GitHub issue #{{issue.number}}: {{issue.title}}\\n\\n{{issue.body}}"
    approvalRequired: true

hooks: {}
  # github:
  #   source: "webhook:github"
  #   verifier: "github"
`;
  await writeFile(configPath, template, "utf8");
  return { configPath, inboxDir };
}

export async function resolveWorkspace(
  db: WorkspaceDbPort,
  idOrSlug: string
): Promise<WorkspaceRecord | null> {
  return (
    (await db.registry.getWorkspace(idOrSlug)) ??
    (await db.registry.getWorkspaceBySlug(idOrSlug))
  );
}

export async function attachWorkspace(params: {
  db: WorkspaceDbPort;
  daemon: LoadedDaemonConfig;
  inputDir: string;
  outputDir?: string;
  workOutputDir?: string | null;
  slug?: string;
  maxConcurrent?: number;
  weight?: number;
  relocate?: string;
}): Promise<{ workspace: WorkspaceRecord; config: ResolvedWorkspaceConfig }> {
  const { db, daemon } = params;
  const absInput = path.resolve(params.inputDir);
  if (!existsSync(absInput) || !statSync(absInput).isDirectory()) {
    throw new Error(`Input folder does not exist or is not a directory: ${absInput}`);
  }
  const inputKey = canonicalPathKey(absInput);
  const existingAll = await db.registry.listWorkspaces();

  let targetId: string;
  let existingWs: WorkspaceRecord | null = null;
  if (params.relocate) {
    existingWs = await resolveWorkspace(db, params.relocate);
    if (!existingWs) {
      throw new Error(`Cannot relocate unknown workspace: ${params.relocate}`);
    }
    targetId = existingWs.id;
  } else {
    const dupPath = existingAll.find((w) => w.inputKey === inputKey);
    if (dupPath) {
      throw new Error(
        `Folder is already attached as workspace "${dupPath.slug}" (${dupPath.id})`
      );
    }
    targetId = generateWorkspaceId();
  }

  const loaded = await loadAndResolveWorkspaceConfig({
    daemon,
    inputDir: absInput,
    workspaceId: targetId,
  });

  const slug = slugifyName(
    params.slug ?? existingWs?.slug ?? (loaded.resolved.configPath ? path.basename(absInput) : targetId)
  );
  const dupSlug = existingAll.find(
    (w) => w.id !== targetId && w.slug.toLowerCase() === slug.toLowerCase()
  );
  if (dupSlug) {
    throw new Error(`Workspace slug "${slug}" is already used by ${dupSlug.id}`);
  }

  const outputDir = path.resolve(
    params.outputDir ??
      existingWs?.outputDir ??
      (loaded.proposedOutputDir ? path.resolve(absInput, loaded.proposedOutputDir) : getDefaultRunsDir(daemon.ldcaHome))
  );
  const workOutputDir =
    params.workOutputDir === null
      ? null
      : params.workOutputDir?.trim()
        ? path.resolve(params.workOutputDir.trim())
        : existingWs?.workOutputDir ?? null;

  const maxConcurrent = params.maxConcurrent ?? existingWs?.maxConcurrent ?? 1;
  if (maxConcurrent > daemon.config.ceilings.maxConcurrentPerWorkspace) {
    throw new Error(
      `maxConcurrent (${maxConcurrent}) exceeds daemon ceiling (${daemon.config.ceilings.maxConcurrentPerWorkspace})`
    );
  }

  await validateWorkspacePaths({
    db,
    inputDir: absInput,
    inboxDir: loaded.inboxDir,
    outputDir,
    workOutputDir,
    ldcaHome: daemon.ldcaHome,
    existingWorkspaces: existingAll,
    excludeWorkspaceId: targetId,
  });

  const record: WorkspaceRecord = {
    id: targetId,
    slug,
    inputDir: absInput,
    inputKey,
    outputDir,
    workOutputDir,
    configPath: loaded.configPath,
    activeConfigHash: loaded.configHash,
    approvedCapsJson: JSON.stringify(loaded.capabilities),
    status: "active",
    statusDetail: null,
    maxConcurrent,
    weight: params.weight ?? existingWs?.weight ?? 1,
    vtime: existingWs?.vtime ?? 0,
  };

  await db.registry.upsertWorkspace(record);
  await db.forWorkspace(targetId).saveConfigSnapshot(
    loaded.configHash,
    JSON.stringify(loaded)
  );
  return { workspace: record, config: loaded };
}

export async function reloadWorkspace(params: {
  db: WorkspaceDbPort;
  daemon: LoadedDaemonConfig;
  idOrSlug: string;
}): Promise<{ workspace: WorkspaceRecord; status: "reloaded" | "pending_trust" | "unavailable" | "config_error"; expansions?: string[]; error?: string }> {
  const ws = await resolveWorkspace(params.db, params.idOrSlug);
  if (!ws) throw new Error(`Unknown workspace: ${params.idOrSlug}`);

  if (!existsSync(ws.inputDir)) {
    const updated: WorkspaceRecord = {
      ...ws,
      status: "unavailable",
      statusDetail: `Input directory unavailable: ${ws.inputDir}`,
    };
    await params.db.registry.upsertWorkspace(updated);
    return { workspace: updated, status: "unavailable", error: updated.statusDetail! };
  }

  let loaded: ResolvedWorkspaceConfig;
  try {
    loaded = await loadAndResolveWorkspaceConfig({
      daemon: params.daemon,
      inputDir: ws.inputDir,
      workspaceId: ws.id,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const updated: WorkspaceRecord = { ...ws, status: "config_error", statusDetail: msg };
    await params.db.registry.upsertWorkspace(updated);
    return { workspace: updated, status: "config_error", error: msg };
  }

  const approved = JSON.parse(ws.approvedCapsJson) as WorkspaceCapabilitySet;
  const check = isCapabilitySubset(loaded.capabilities, approved);
  if (!check.ok) {
    const detail = `Capability expansion requires \`ldca trust ${ws.slug}\`: ${check.expansions.join(", ")}`;
    const updated: WorkspaceRecord = { ...ws, status: "pending_trust", statusDetail: detail };
    await params.db.registry.upsertWorkspace(updated);
    return { workspace: updated, status: "pending_trust", expansions: check.expansions };
  }

  await params.db.forWorkspace(ws.id).saveConfigSnapshot(
    loaded.configHash,
    JSON.stringify(loaded)
  );
  const updated: WorkspaceRecord = {
    ...ws,
    configPath: loaded.configPath,
    activeConfigHash: loaded.configHash,
    status: ws.status === "paused" ? "paused" : "active",
    statusDetail: null,
  };
  await params.db.registry.upsertWorkspace(updated);
  return { workspace: updated, status: "reloaded" };
}

export async function trustWorkspace(params: {
  db: WorkspaceDbPort;
  daemon: LoadedDaemonConfig;
  idOrSlug: string;
}): Promise<{ workspace: WorkspaceRecord; config: ResolvedWorkspaceConfig }> {
  const ws = await resolveWorkspace(params.db, params.idOrSlug);
  if (!ws) throw new Error(`Unknown workspace: ${params.idOrSlug}`);

  const loaded = await loadAndResolveWorkspaceConfig({
    daemon: params.daemon,
    inputDir: ws.inputDir,
    workspaceId: ws.id,
  });

  await params.db.forWorkspace(ws.id).saveConfigSnapshot(
    loaded.configHash,
    JSON.stringify(loaded)
  );
  const updated: WorkspaceRecord = {
    ...ws,
    configPath: loaded.configPath,
    activeConfigHash: loaded.configHash,
    approvedCapsJson: JSON.stringify(loaded.capabilities),
    status: "active",
    statusDetail: null,
  };
  await params.db.registry.upsertWorkspace(updated);
  return { workspace: updated, config: loaded };
}

export async function setWorkspaceStatus(
  db: WorkspaceDbPort,
  idOrSlug: string,
  status: WorkspaceRecord["status"],
  detail: string | null = null
): Promise<WorkspaceRecord> {
  const ws = await resolveWorkspace(db, idOrSlug);
  if (!ws) throw new Error(`Unknown workspace: ${idOrSlug}`);
  const updated: WorkspaceRecord = { ...ws, status, statusDetail: detail };
  await db.registry.upsertWorkspace(updated);
  return updated;
}

export async function detachWorkspace(params: {
  db: WorkspaceDbPort;
  idOrSlug: string;
  cancelRunning?: boolean;
  purge?: boolean;
}): Promise<WorkspaceRecord> {
  const ws = await resolveWorkspace(params.db, params.idOrSlug);
  if (!ws) throw new Error(`Unknown workspace: ${params.idOrSlug}`);

  const store = params.db.forWorkspace(ws.id);
  if (params.cancelRunning) {
    const tasks = await store.listTasks({ limit: 500 });
    for (const t of tasks) {
      if (["queued", "provisioning", "running", "verifying", "awaiting_review"].includes(t.state)) {
        await store.requestCancel(t.id, { message: "Cancelled during workspace detach" });
      }
    }
  }

  if (params.purge) {
    await params.db.registry.deleteWorkspace(ws.id);
    return ws;
  }

  const updated: WorkspaceRecord = {
    ...ws,
    status: "detaching",
    statusDetail: "Detached by operator (draining in-flight tasks; user files untouched)",
  };
  await params.db.registry.upsertWorkspace(updated);
  return updated;
}
