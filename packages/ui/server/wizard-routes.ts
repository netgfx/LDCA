import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { Hono } from "hono";
import {
  AGENT_IDS,
  DEFAULT_LABEL_PRIORITIES,
  SHARED_AUTH_SCOPE,
  WorkspaceConfigSchema,
  type WorkspaceCapabilitySet,
  type WorkspaceConfig,
  type WorkspaceRecord,
} from "@ldca/contracts";
import { AuthSessionManager, FactoryDatabase } from "@ldca/gateway";
import {
  assertSafeRelativePath,
  isForbiddenWorkspaceEnvKey,
  loadAndResolveWorkspaceConfig,
  parseYaml,
  resolveContainedPath,
  stringifyYaml,
  type LoadedDaemonConfig,
} from "@ldca/triggers";
import { loadSafeDaemonConfig, callControlApi } from "./daemon-client.js";

const execFileAsync = promisify(execFile);

const CONFIG_CANDIDATES = ["ldca.yaml", "ldca.yml", "ldca.json"] as const;
const RESOURCE_EXTS = new Set([".md", ".txt", ".yaml", ".yml", ".json"]);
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

function generateWorkspaceId(nowMs = Date.now()): string {
  const bytes = randomBytes(16);
  let rand = "";
  for (let i = 0; i < 16; i++) rand += CROCKFORD[bytes[i]! % 32];
  return `ws_${encodeTime(nowMs, 10)}${rand}`;
}

function slugify(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "workspace"
  );
}

function canonicalKey(p: string): string {
  let resolved: string;
  try {
    resolved = existsSync(p) ? realpathSync.native(p) : path.resolve(p);
  } catch {
    resolved = path.resolve(p);
  }
  const normalized = path.normalize(resolved).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isSameOrInside(child: string, parent: string): boolean {
  const kc = canonicalKey(child);
  const kp = canonicalKey(parent);
  if (kc === kp) return true;
  const rel = path.relative(kp, kc);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function pathsOverlap(a: string, b: string): boolean {
  return isSameOrInside(a, b) || isSameOrInside(b, a);
}

async function getGitInfo(dir: string): Promise<{ isGitRepo: boolean; branch: string | null }> {
  if (!existsSync(path.join(dir, ".git"))) return { isGitRepo: false, branch: null };
  try {
    const { stdout } = await execFileAsync("git", ["-C", dir, "branch", "--show-current"], {
      timeout: 5_000,
      windowsHide: true,
    });
    return { isGitRepo: true, branch: stdout.trim() || null };
  } catch {
    return { isGitRepo: true, branch: null };
  }
}

function scanSuggestedResources(rootDir: string): string[] {
  const out: string[] = [];
  const skip = new Set(["node_modules", ".git", "dist", "build", ".next", ".ldca-inbox", ".ldca-output"]);
  const walk = (dir: string, depth: number) => {
    if (depth > 2 || out.length >= 80) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (out.length >= 80) break;
      if (skip.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(rootDir, full).replaceAll("\\", "/");
      if (ent.isDirectory()) {
        if (existsSync(path.join(full, "SKILL.md"))) {
          out.push(rel);
          continue;
        }
        walk(full, depth + 1);
      } else if (ent.isFile() && RESOURCE_EXTS.has(path.extname(ent.name).toLowerCase())) {
        if (!CONFIG_CANDIDATES.includes(ent.name as (typeof CONFIG_CANDIDATES)[number])) {
          out.push(rel);
        }
      }
    }
  };
  walk(rootDir, 0);
  return out.sort();
}

function openOrCreateDaemonDb(ldcaHome: string): FactoryDatabase {
  mkdirSync(ldcaHome, { recursive: true });
  return new FactoryDatabase(path.join(ldcaHome, "factory.sqlite"));
}

async function getStoredInboxDir(db: FactoryDatabase, ws: WorkspaceRecord): Promise<string> {
  if (ws.activeConfigHash) {
    const snap = db.forWorkspace(ws.id).getConfigSnapshotSync(ws.activeConfigHash);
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

async function checkPathOverlaps(params: {
  ldcaHome: string;
  inputDir: string;
  inboxDir: string;
  outputDir: string;
  workOutputDir?: string | null;
  excludeWorkspaceId?: string;
}): Promise<string[]> {
  const errors: string[] = [];
  const defaultRunsDir = path.join(path.resolve(params.ldcaHome), "runs");
  if (pathsOverlap(params.inputDir, params.ldcaHome)) {
    errors.push(`Input folder must not overlap LDCA_HOME (${params.ldcaHome})`);
  }
  if (pathsOverlap(params.inboxDir, params.ldcaHome)) {
    errors.push(`Inbox folder must not overlap LDCA_HOME (${params.ldcaHome})`);
  }
  if (pathsOverlap(params.outputDir, params.ldcaHome) && !isSameOrInside(params.outputDir, defaultRunsDir)) {
    errors.push(`Logs & Artifacts folder must not overlap LDCA_HOME (${params.ldcaHome}) except under ${defaultRunsDir}`);
  }
  if (isSameOrInside(params.outputDir, params.inboxDir)) {
    errors.push(`Logs & Artifacts folder (${params.outputDir}) must not be inside or equal to inbox folder (${params.inboxDir})`);
  }
  if (params.workOutputDir) {
    if (pathsOverlap(params.workOutputDir, params.ldcaHome) && !isSameOrInside(params.workOutputDir, defaultRunsDir)) {
      errors.push(`Work Output folder must not overlap LDCA_HOME (${params.ldcaHome}) except under ${defaultRunsDir}`);
    }
    if (isSameOrInside(params.workOutputDir, params.inboxDir)) {
      errors.push(`Work Output folder (${params.workOutputDir}) must not be inside or equal to inbox folder (${params.inboxDir})`);
    }
  }

  const dbPath = path.join(params.ldcaHome, "factory.sqlite");
  if (existsSync(dbPath)) {
    const db = new FactoryDatabase(dbPath);
    try {
      const all = await db.registry.listWorkspaces();
      for (const other of all) {
        if (other.id === params.excludeWorkspaceId || !other.inputDir || !other.outputDir) continue;
        const otherInbox = await getStoredInboxDir(db, other);
        if (pathsOverlap(params.inboxDir, otherInbox)) {
          errors.push(`Inbox overlaps workspace "${other.slug}" inbox (${otherInbox})`);
        }
        if (isSameOrInside(other.outputDir, params.inboxDir)) {
          errors.push(`Inbox overlaps workspace "${other.slug}" output (${other.outputDir})`);
        }
        if (isSameOrInside(params.outputDir, otherInbox)) {
          errors.push(`Logs & Artifacts folder overlaps workspace "${other.slug}" inbox (${otherInbox})`);
        }
        if (other.workOutputDir && isSameOrInside(other.workOutputDir, params.inboxDir)) {
          errors.push(`Inbox overlaps workspace "${other.slug}" Work Output folder (${other.workOutputDir})`);
        }
        if (params.workOutputDir && isSameOrInside(params.workOutputDir, otherInbox)) {
          errors.push(`Work Output folder overlaps workspace "${other.slug}" inbox (${otherInbox})`);
        }
      }
    } finally {
      db.close();
    }
  }
  return errors;
}

function previewValidateWorkspaceConfig(params: {
  rawConfig: unknown;
  daemon: LoadedDaemonConfig;
  inputDir: string;
  outputDir?: string;
  maxConcurrent?: number;
}) {
  const errors: string[] = [];
  const warnings: string[] = [];

  const parsed = WorkspaceConfigSchema.safeParse(params.rawConfig);
  if (!parsed.success) {
    for (const iss of parsed.error.issues) {
      errors.push(`${iss.path.join(".") || "config"}: ${iss.message}`);
    }
    return { ok: false, config: null as WorkspaceConfig | null, errors, warnings, capabilities: null as WorkspaceCapabilitySet | null };
  }

  const cfg = parsed.data;
  const { ceilings, grants, allowedExtraArgs } = params.daemon.config;

  // Validate inboxDir safety
  try {
    assertSafeRelativePath(cfg.inboxDir);
  } catch (err) {
    errors.push(`inboxDir: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (params.maxConcurrent !== undefined && params.maxConcurrent > ceilings.maxConcurrentPerWorkspace) {
    errors.push(`maxConcurrent (${params.maxConcurrent}) exceeds daemon ceiling (${ceilings.maxConcurrentPerWorkspace})`);
  }

  // Sandbox ceilings & egress grants
  const sb = cfg.defaults?.sandbox;
  const maxCpus = sb?.cpus ?? params.daemon.config.defaults.sandbox.cpus;
  const maxMemoryMb = sb?.memoryMb ?? params.daemon.config.defaults.sandbox.memoryMb;
  const maxPidsLimit = sb?.pidsLimit ?? params.daemon.config.defaults.sandbox.pidsLimit;
  const maxTimeoutSec = sb?.timeoutSec ?? params.daemon.config.defaults.sandbox.timeoutSec;
  if (sb?.cpus !== undefined && sb.cpus > ceilings.cpus) {
    errors.push(`defaults.sandbox.cpus (${sb.cpus}) exceeds daemon ceiling (${ceilings.cpus})`);
  }
  if (sb?.memoryMb !== undefined && sb.memoryMb > ceilings.memoryMb) {
    errors.push(`defaults.sandbox.memoryMb (${sb.memoryMb}) exceeds daemon ceiling (${ceilings.memoryMb})`);
  }
  if (sb?.pidsLimit !== undefined && sb.pidsLimit > ceilings.pidsLimit) {
    errors.push(`defaults.sandbox.pidsLimit (${sb.pidsLimit}) exceeds daemon ceiling (${ceilings.pidsLimit})`);
  }
  if (sb?.timeoutSec !== undefined && sb.timeoutSec > ceilings.timeoutSec) {
    errors.push(`defaults.sandbox.timeoutSec (${sb.timeoutSec}) exceeds daemon ceiling (${ceilings.timeoutSec})`);
  }

  const grantedEgress = new Set(grants.egressAllowlist.map((h) => h.toLowerCase()));
  const egressAllowlist = sb?.egressAllowlist ?? params.daemon.config.defaults.sandbox.egressAllowlist;
  for (const host of egressAllowlist) {
    if (!grantedEgress.has(host.toLowerCase())) {
      errors.push(`Egress host "${host}" is not in daemon grants.egressAllowlist`);
    }
  }

  const authModes = new Set<string>();
  const defaultAuth = cfg.defaults?.authMode ?? params.daemon.config.defaults.authMode;
  authModes.add(defaultAuth);
  if (defaultAuth === "subscription" && !grants.allowSubscriptionAuth) {
    errors.push(`authMode="subscription" is disabled by daemon grants.allowSubscriptionAuth=false`);
  }

  // Agents checks
  const adapters = new Set<string>();
  const imageAliases = new Set<string>();
  const extraArgsSet = new Set<string>();
  for (const [name, prof] of Object.entries(cfg.agents)) {
    const adapter = prof.adapter ?? (AGENT_IDS.includes(name as (typeof AGENT_IDS)[number]) ? name : undefined);
    if (!adapter) {
      errors.push(`agents.${name}: custom profile name must specify an explicit "adapter"`);
      continue;
    }
    adapters.add(adapter);
    if (prof.imageAlias) {
      imageAliases.add(prof.imageAlias);
      if (!params.daemon.config.runtime.images[prof.imageAlias]) {
        errors.push(`agents.${name}.imageAlias "${prof.imageAlias}" is not registered in daemon.yaml runtime.images`);
      }
    }
    if (adapter === "codex-cli" && prof.thinkingEffort === "max") {
      errors.push(`agents.${name}: codex-cli does not support thinkingEffort="max"`);
    }
    const allowedForAdapter = new Set(allowedExtraArgs[adapter as keyof typeof allowedExtraArgs] ?? []);
    for (const arg of prof.extraArgs) {
      extraArgsSet.add(arg);
      if (!allowedForAdapter.has(arg)) {
        errors.push(`agents.${name}.extraArgs "${arg}" is not allowlisted for ${adapter} in daemon.yaml`);
      }
    }
    for (const envKey of Object.keys(prof.env)) {
      if (isForbiddenWorkspaceEnvKey(envKey)) {
        errors.push(`agents.${name}.env.${envKey}: forbidden env key in workspace config`);
      }
    }
    if (prof.systemPromptFile) {
      try {
        assertSafeRelativePath(prof.systemPromptFile);
      } catch (err) {
        errors.push(`agents.${name}.systemPromptFile: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (prof.baseUrl) {
      let parsedHost = "";
      try {
        parsedHost = new URL(prof.baseUrl).hostname.toLowerCase();
      } catch {
        errors.push(`agents.${name}.baseUrl: invalid URL "${prof.baseUrl}"`);
      }
      if (parsedHost && !grantedEgress.has(parsedHost)) {
        errors.push(
          `agents.${name}.baseUrl host "${parsedHost}" is not in daemon grants.egressAllowlist`
        );
      }
    }
  }

  // Guardrails & skills containment
  const checkResources = (label: string, refs: typeof cfg.guardrails) => {
    for (const ref of refs) {
      const p = typeof ref === "string" ? ref : ref.path;
      try {
        assertSafeRelativePath(p);
      } catch (err) {
        errors.push(`${label} "${p}": ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };
  checkResources("guardrails", cfg.guardrails);
  checkResources("skills", cfg.skills);

  // MCPs checks
  const mcpOrigins = new Set<string>();
  const sharedMcps = new Set<string>();
  const daemonMcpNames = new Set(params.daemon.sharedMcps.map((m) => m.name));
  for (const entry of cfg.mcps) {
    if (typeof entry === "string") {
      try {
        assertSafeRelativePath(entry);
      } catch (err) {
        errors.push(`mcps "${entry}": ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if ("use" in entry) {
      sharedMcps.add(entry.use);
      if (!daemonMcpNames.has(entry.use)) {
        warnings.push(`Shared MCP "${entry.use}" is not currently defined in daemon.yaml`);
      }
    } else if ("path" in entry) {
      try {
        assertSafeRelativePath(entry.path);
      } catch (err) {
        errors.push(`mcps "${entry.path}": ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      if (entry.mode === "direct" && entry.transport !== "stdio") {
        errors.push(`mcps.${entry.name}: mode="direct" is only allowed for container-local stdio MCPs`);
      }
      if (entry.url) {
        try {
          mcpOrigins.add(new URL(entry.url).origin);
        } catch {
          errors.push(`mcps.${entry.name}: invalid URL "${entry.url}"`);
        }
      }
      for (const envKey of Object.keys(entry.env)) {
        if (isForbiddenWorkspaceEnvKey(envKey)) {
          errors.push(`mcps.${entry.name}.env.${envKey}: forbidden env key in workspace config`);
        }
      }
    }
  }

  const capabilities: WorkspaceCapabilitySet = {
    egressAllowlist: [...new Set(egressAllowlist)].sort(),
    mcpOrigins: [...mcpOrigins].sort(),
    sharedMcps: [...sharedMcps].sort(),
    adapters: [...adapters].sort(),
    imageAliases: [...imageAliases].sort(),
    extraArgs: [...extraArgsSet].sort(),
    maxCpus,
    maxMemoryMb,
    maxPidsLimit,
    maxTimeoutSec,
    authModes: [...authModes].sort(),
    approvalBypassed: cfg.rules.some((r) => r.enabled && !r.approvalRequired),
    verifyDisabled: cfg.defaults?.verify?.kind === "none",
    hooks: Object.keys(cfg.hooks).sort(),
  };

  return { ok: errors.length === 0, config: cfg, errors, warnings, capabilities };
}

function serializeConfig(cfg: unknown, format: "yaml" | "json"): string {
  return format === "json"
    ? JSON.stringify(cfg, null, 2) + "\n"
    : stringifyYaml(cfg, { indent: 2 });
}

export function mountWizardRoutes(app: Hono, ldcaHome: string) {
  app.get("/api/wizard/context", async (c) => {
    const { daemon, error } = await loadSafeDaemonConfig(ldcaHome);
    if (!daemon) return c.json({ error: error ?? "Failed to load daemon config" }, 500);

    const dbPath = path.join(ldcaHome, "factory.sqlite");
    const grantsByMcp: Record<string, string[]> = {};
    if (existsSync(dbPath)) {
      const db = new FactoryDatabase(dbPath);
      try {
        for (const m of daemon.sharedMcps) {
          const rows = db.raw
            .prepare("SELECT workspace_id FROM mcp_grants WHERE mcp_name = ?")
            .all(m.name) as Array<{ workspace_id: string }>;
          grantsByMcp[m.name] = rows.map((r) => r.workspace_id);
        }
      } catch {
        // table may not exist on uninitialized db
      } finally {
        db.close();
      }
    }

    return c.json({
      ldcaHome,
      adapters: [...AGENT_IDS],
      ceilings: daemon.config.ceilings,
      grants: daemon.config.grants,
      imageAliases: Object.keys(daemon.config.runtime.images),
      allowedExtraArgs: daemon.config.allowedExtraArgs,
      defaults: daemon.config.defaults,
      builtInLabelPriorities: DEFAULT_LABEL_PRIORITIES,
      daemonLabelPriorities: daemon.labelPriorities,
      sharedMcps: daemon.sharedMcps.map((m) => ({
        name: m.name,
        mode: m.mode,
        transport: m.transport,
        url: m.url ?? null,
        authStrategy: m.auth.strategy,
        grantedWorkspaces: grantsByMcp[m.name] ?? [],
      })),
    });
  });

  app.post("/api/wizard/inspect-folder", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      inputDir?: string;
      outputDir?: string;
      workOutputDir?: string | null;
      excludeWorkspaceId?: string;
    };
    const rawInput = body.inputDir?.trim();
    if (!rawInput) return c.json({ error: "inputDir is required" }, 400);
    const absInput = path.resolve(rawInput);
    if (!existsSync(absInput) || !statSync(absInput).isDirectory()) {
      return c.json({ error: `Directory does not exist: ${absInput}` }, 400);
    }

    const git = await getGitInfo(absInput);
    const foundFile = CONFIG_CANDIDATES.find((f) => existsSync(path.join(absInput, f))) ?? null;
    let existingConfig: Record<string, unknown> | null = null;
    let existingFormat: "yaml" | "json" = "yaml";
    let configParseError: string | null = null;
    if (foundFile) {
      const fullCfg = path.join(absInput, foundFile);
      existingFormat = foundFile.endsWith(".json") ? "json" : "yaml";
      try {
        const raw = readFileSync(fullCfg, "utf8");
        existingConfig = (existingFormat === "json" ? JSON.parse(raw) : parseYaml(raw)) as Record<string, unknown>;
      } catch (err) {
        configParseError = err instanceof Error ? err.message : String(err);
      }
    }

    let alreadyAttached: WorkspaceRecord | null = null;
    const dbPath = path.join(ldcaHome, "factory.sqlite");
    if (existsSync(dbPath)) {
      const db = new FactoryDatabase(dbPath);
      try {
        const key = canonicalKey(absInput);
        const list = await db.registry.listWorkspaces();
        alreadyAttached = list.find((w) => w.inputKey === key) ?? null;
      } finally {
        db.close();
      }
    }

    const inboxRel =
      typeof existingConfig?.inboxDir === "string" && existingConfig.inboxDir.trim()
        ? existingConfig.inboxDir.trim()
        : ".ldca-inbox";
    const suggestedOutputDir =
      body.outputDir?.trim()
        ? path.resolve(body.outputDir.trim())
        : alreadyAttached?.outputDir ||
          (typeof existingConfig?.outputDir === "string"
            ? path.resolve(absInput, existingConfig.outputDir)
            : path.join(path.resolve(ldcaHome), "runs"));

    const workOutputOverride =
      body.workOutputDir === null
        ? null
        : body.workOutputDir?.trim()
          ? path.resolve(body.workOutputDir.trim())
          : alreadyAttached?.workOutputDir ?? null;

    const overlapErrors = await checkPathOverlaps({
      ldcaHome,
      inputDir: absInput,
      inboxDir: path.resolve(absInput, inboxRel),
      outputDir: suggestedOutputDir,
      workOutputDir: workOutputOverride,
      excludeWorkspaceId: body.excludeWorkspaceId ?? alreadyAttached?.id,
    });

    return c.json({
      inputDir: absInput,
      defaultRunsDir: path.join(path.resolve(ldcaHome), "runs"),
      suggestedSlug: alreadyAttached?.slug ?? (typeof existingConfig?.name === "string" ? slugify(existingConfig.name) : slugify(path.basename(absInput))),
      suggestedOutputDir,
      isGitRepo: git.isGitRepo,
      gitBranch: git.branch,
      hasInbox: existsSync(path.join(absInput, inboxRel)),
      existingConfigFile: foundFile,
      existingFormat,
      existingConfig,
      configParseError,
      alreadyAttached,
      suggestedResources: scanSuggestedResources(absInput),
      overlapErrors,
    });
  });

  app.post("/api/wizard/check-resource-path", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { inputDir?: string; relPath?: string };
    if (!body.inputDir?.trim() || !body.relPath?.trim()) {
      return c.json({ ok: false, error: "inputDir and relPath are required" }, 400);
    }
    try {
      const resolved = await resolveContainedPath(path.resolve(body.inputDir), body.relPath.trim());
      const st = statSync(resolved);
      return c.json({ ok: true, resolved, isFile: st.isFile(), isDirectory: st.isDirectory() });
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/api/wizard/validate", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      inputDir?: string;
      outputDir?: string;
      workOutputDir?: string | null;
      maxConcurrent?: number;
      format?: "yaml" | "json";
      config?: unknown;
      excludeWorkspaceId?: string;
    };
    const { daemon, error } = await loadSafeDaemonConfig(ldcaHome);
    if (!daemon) return c.json({ error: error ?? "Failed to load daemon config" }, 500);

    const format = body.format === "json" ? "json" : "yaml";
    const res = previewValidateWorkspaceConfig({
      rawConfig: body.config,
      daemon,
      inputDir: body.inputDir?.trim() ? path.resolve(body.inputDir.trim()) : "",
      outputDir: body.outputDir?.trim() ? path.resolve(body.outputDir.trim()) : undefined,
      maxConcurrent: body.maxConcurrent,
    });

    const errors = [...res.errors];
    if (body.inputDir?.trim() && existsSync(path.resolve(body.inputDir.trim())) && res.config) {
      const absInput = path.resolve(body.inputDir.trim());
      for (const ref of [...res.config.guardrails, ...res.config.skills]) {
        const p = typeof ref === "string" ? ref : ref.path;
        const enabled = typeof ref === "string" ? true : ref.enabled;
        if (!enabled) continue;
        try {
          await resolveContainedPath(absInput, p);
        } catch (err) {
          errors.push(`Resource "${p}": ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const effectiveOut = body.outputDir?.trim()
        ? path.resolve(body.outputDir.trim())
        : path.join(path.resolve(ldcaHome), "runs");
      const effectiveWorkOut =
        body.workOutputDir === null || !body.workOutputDir?.trim()
          ? null
          : path.resolve(body.workOutputDir.trim());
      if (body.outputDir?.trim() || effectiveWorkOut) {
        const ov = await checkPathOverlaps({
          ldcaHome,
          inputDir: absInput,
          inboxDir: path.resolve(absInput, res.config.inboxDir),
          outputDir: effectiveOut,
          workOutputDir: effectiveWorkOut,
          excludeWorkspaceId: body.excludeWorkspaceId,
        });
        errors.push(...ov);
      }
    }

    let formatted = "";
    try {
      formatted = serializeConfig(res.config ?? body.config ?? {}, format);
    } catch {
      formatted = "";
    }

    return c.json({
      ok: errors.length === 0,
      formatted,
      errors: [...new Set(errors)],
      warnings: res.warnings,
      capabilities: res.capabilities,
    });
  });

  app.post("/api/wizard/apply", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      inputDir?: string;
      outputDir?: string;
      workOutputDir?: string | null;
      slug?: string;
      maxConcurrent?: number;
      format?: "yaml" | "json";
      config?: unknown;
      workspaceId?: string;
    };
    const { daemon, error } = await loadSafeDaemonConfig(ldcaHome);
    if (!daemon) return c.json({ error: error ?? "Failed to load daemon config" }, 500);
    if (!body.inputDir?.trim()) {
      return c.json({ error: "inputDir is required" }, 400);
    }

    const absInput = path.resolve(body.inputDir.trim());
    const absOutput = body.outputDir?.trim()
      ? path.resolve(body.outputDir.trim())
      : path.join(path.resolve(ldcaHome), "runs");
    const absWorkOutput =
      body.workOutputDir === null || !body.workOutputDir?.trim()
        ? null
        : path.resolve(body.workOutputDir.trim());
    if (!existsSync(absInput) || !statSync(absInput).isDirectory()) {
      return c.json({ error: `Input directory does not exist: ${absInput}` }, 400);
    }

    const format = body.format === "json" ? "json" : "yaml";
    const parsedCheck = WorkspaceConfigSchema.safeParse(body.config);
    if (!parsedCheck.success) {
      return c.json(
        { error: parsedCheck.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") },
        400
      );
    }
    const cfgObj = parsedCheck.data;
    const maxConcurrent = body.maxConcurrent ?? 1;
    if (maxConcurrent > daemon.config.ceilings.maxConcurrentPerWorkspace) {
      return c.json(
        { error: `maxConcurrent (${maxConcurrent}) exceeds daemon ceiling (${daemon.config.ceilings.maxConcurrentPerWorkspace})` },
        400
      );
    }

    const db = openOrCreateDaemonDb(ldcaHome);
    try {
      const all = await db.registry.listWorkspaces();
      const inputKey = canonicalKey(absInput);
      const existingByPath = all.find((w) => w.inputKey === inputKey);
      const existingById = body.workspaceId ? await db.registry.getWorkspace(body.workspaceId) : null;
      const targetWs = existingById ?? existingByPath ?? null;
      const targetId = targetWs?.id ?? generateWorkspaceId();

      const slug = slugify(body.slug?.trim() || targetWs?.slug || cfgObj.name || path.basename(absInput));
      const dupSlug = all.find((w) => w.id !== targetId && w.slug.toLowerCase() === slug.toLowerCase());
      if (dupSlug) {
        return c.json({ error: `Workspace slug "${slug}" is already used by ${dupSlug.id}` }, 409);
      }

      const inboxAbs = path.resolve(absInput, cfgObj.inboxDir);
      const overlapErrors = await checkPathOverlaps({
        ldcaHome,
        inputDir: absInput,
        inboxDir: inboxAbs,
        outputDir: absOutput,
        workOutputDir: absWorkOutput,
        excludeWorkspaceId: targetId,
      });
      if (overlapErrors.length > 0) {
        return c.json({ error: overlapErrors.join("; ") }, 400);
      }

      // Atomic write of ldca.yaml / ldca.json (avoid leaving two competing config files).
      const targetFilename = format === "json" ? "ldca.json" : "ldca.yaml";
      const existingNames = CONFIG_CANDIDATES.filter((f) => existsSync(path.join(absInput, f)));
      if (existingNames.length > 1) {
        return c.json({ error: `Multiple config files found (${existingNames.join(", ")}). Keep exactly one.` }, 400);
      }
      const configPath =
        existingNames.length === 1 && existingNames[0]!.endsWith(".yml") && format === "yaml"
          ? path.join(absInput, existingNames[0]!)
          : path.join(absInput, targetFilename);
      const prevConfigPath = existingNames.length === 1 ? path.join(absInput, existingNames[0]!) : null;
      const prevContent = prevConfigPath && existsSync(prevConfigPath) ? readFileSync(prevConfigPath, "utf8") : null;

      const tmpPath = path.join(absInput, `.ldca-cfg-${randomBytes(6).toString("hex")}.tmp`);
      const serialized = serializeConfig({ ...cfgObj, name: slug }, format);
      writeFileSync(tmpPath, serialized, "utf8");
      if (prevConfigPath && prevConfigPath !== configPath && existsSync(prevConfigPath)) {
        unlinkSync(prevConfigPath);
      }
      renameSync(tmpPath, configPath);

      mkdirSync(inboxAbs, { recursive: true });
      mkdirSync(absOutput, { recursive: true });

      let loaded;
      try {
        loaded = await loadAndResolveWorkspaceConfig({
          daemon,
          inputDir: absInput,
          workspaceId: targetId,
        });
      } catch (err) {
        // Restore prior file cleanly if the authoritative resolver rejects it.
        if (prevConfigPath && prevContent !== null) {
          writeFileSync(prevConfigPath, prevContent, "utf8");
          if (prevConfigPath !== configPath && existsSync(configPath)) unlinkSync(configPath);
        } else if (existsSync(configPath)) {
          unlinkSync(configPath);
        }
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
      }

      const record: WorkspaceRecord = {
        id: targetId,
        slug,
        inputDir: absInput,
        inputKey,
        outputDir: absOutput,
        workOutputDir: absWorkOutput,
        configPath: loaded.configPath,
        activeConfigHash: loaded.configHash,
        approvedCapsJson: JSON.stringify(loaded.capabilities),
        status: "active",
        statusDetail: null,
        maxConcurrent,
        weight: targetWs?.weight ?? 1,
        vtime: targetWs?.vtime ?? 0,
      };
      await db.registry.upsertWorkspace(record);
      await db.forWorkspace(targetId).saveConfigSnapshot(loaded.configHash, JSON.stringify(loaded));

      // Notify live daemon if running (best-effort; offline attach is equally valid).
      await callControlApi(ldcaHome, "POST", "/daemon/reload").catch(() => null);

      return c.json({
        ok: true,
        workspace: record,
        configPath: loaded.configPath,
        inboxDir: loaded.inboxDir,
        capabilities: loaded.capabilities,
        sharedMcpRefs: loaded.sharedMcpRefs,
      });
    } finally {
      db.close();
    }
  });

  // --- Vault & Shared MCP Grant endpoints (metadata only; never returns secrets!) ---

  app.get("/api/auth/sessions", (c) => {
    const scope = c.req.query("scope") || undefined;
    const dbPath = path.join(ldcaHome, "factory.sqlite");
    if (!existsSync(dbPath)) return c.json({ sessions: [] });
    const db = new FactoryDatabase(dbPath);
    try {
      const rows = db.listAuthSessions(scope);
      return c.json({
        sessions: rows.map((r) => ({
          scope: r.scope,
          name: r.name,
          strategy: r.strategy,
          version: r.version,
          expiresAt: r.expiresAt,
        })),
      });
    } finally {
      db.close();
    }
  });

  app.post("/api/auth/token", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      scope?: string;
      name?: string;
      strategy?: "bearer" | "api-key";
      token?: string;
      expiresInSec?: number;
    };
    const name = body.name?.trim();
    const token = body.token?.trim();
    const scope = body.scope?.trim() || SHARED_AUTH_SCOPE;
    if (!name || !token) {
      return c.json({ error: "Both name and token are required" }, 400);
    }
    if (body.expiresInSec !== undefined && (!Number.isFinite(body.expiresInSec) || body.expiresInSec <= 0)) {
      return c.json({ error: "expiresInSec must be a positive number" }, 400);
    }
    if (name.includes("copilot") && token.startsWith("ghp_")) {
      return c.json(
        {
          error:
            'Classic PATs ("ghp_...") are rejected by GitHub Copilot CLI. Use a fine-grained PAT ("github_pat_...") with "Copilot Requests" permission or `gh auth token`.',
        },
        400
      );
    }
    const db = openOrCreateDaemonDb(ldcaHome);
    try {
      const authManager = new AuthSessionManager(db, ldcaHome, scope);
      const strategy = body.strategy ?? "bearer";
      const saved = authManager.setToken(name, strategy, token, {
        scope,
        expiresInSec: body.expiresInSec,
      });
      return c.json({
        ok: true,
        session: {
          scope,
          name,
          strategy,
          version: saved.version,
          expiresAt: saved.expiresAt,
        },
      });
    } finally {
      db.close();
    }
  });

  app.delete("/api/auth/token", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { scope?: string; name?: string };
    const name = body.name?.trim();
    const scope = body.scope?.trim() || SHARED_AUTH_SCOPE;
    if (!name) return c.json({ error: "name is required" }, 400);
    const db = openOrCreateDaemonDb(ldcaHome);
    try {
      const authManager = new AuthSessionManager(db, ldcaHome, scope);
      const removed = authManager.clearToken(name, scope);
      return c.json({ ok: true, removed });
    } finally {
      db.close();
    }
  });

  app.post("/api/auth/grant", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { mcpName?: string; workspaceId?: string };
    if (!body.mcpName?.trim() || !body.workspaceId?.trim()) {
      return c.json({ error: "Both mcpName and workspaceId are required" }, 400);
    }
    const db = openOrCreateDaemonDb(ldcaHome);
    try {
      await db.authVault.grant(body.mcpName.trim(), body.workspaceId.trim());
      return c.json({ ok: true });
    } finally {
      db.close();
    }
  });
}
