import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AGENT_IDS,
  AgentIdSchema,
  DaemonConfigSchema,
  WorkspaceConfigSchema,
  WorkspaceMcpAuthSchema,
  type AgentId,
  type DaemonConfig,
  type McpServerConfig,
  type ResolvedAgentProfile,
  type ResolvedFactoryConfig,
  type ResolvedResource,
  type ResolvedWorkspaceConfig,
  type ResourceRef,
  type WorkspaceCapabilitySet,
  type WorkspaceMcpEntry,
} from "@ldca/contracts";
import { loadMcpEntries, loadResourceRefs, parseStructuredFile } from "./config.js";

const MAX_RESOURCE_BYTES = 256 * 1024;
const MAX_TOTAL_RESOURCE_BYTES = 1024 * 1024;
const RESOURCE_EXTENSIONS = new Set([".md", ".txt", ".yaml", ".yml", ".json"]);
const WORKSPACE_CONFIG_CANDIDATES = ["ldca.yaml", "ldca.yml", "ldca.json"] as const;
const DAEMON_CONFIG_CANDIDATES = ["daemon.yaml", "daemon.yml", "daemon.json"] as const;

const FORBIDDEN_WORKSPACE_AUTH_KEYS = new Set([
  "envVar",
  "clientIdEnv",
  "clientSecretEnv",
  "tokenUrl",
]);

const FORBIDDEN_ENV_EXACT = new Set([
  "NODE_OPTIONS",
  "PATH",
  "HOME",
  "USERPROFILE",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "SHELL",
  "TERM",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
]);

const FORBIDDEN_ENV_PREFIXES = [
  "LDCA_",
  "ANTHROPIC_",
  "OPENAI_",
  "GEMINI_",
  "GOOGLE_",
  "COPILOT_",
  "LD_",
];

export interface LoadedDaemonConfig {
  ldcaHome: string;
  configPath: string | null;
  config: DaemonConfig;
  guardrails: ResolvedResource[];
  sharedMcps: McpServerConfig[];
  labelPriorities: Record<string, number>;
}

export function getLdcaHome(explicit?: string): string {
  const raw = explicit ?? process.env.LDCA_HOME;
  if (raw && raw.trim()) return path.resolve(raw.trim());
  return path.join(os.homedir(), ".ldca");
}

export function isForbiddenWorkspaceEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (FORBIDDEN_ENV_EXACT.has(upper)) return true;
  if (upper.endsWith("_PROXY")) return true;
  return FORBIDDEN_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * Reject absolute, UNC, Windows device, alternate-data-stream, and escaping relative paths
 * BEFORE touching the filesystem (prevents Windows NTLM leaks on UNC stat).
 */
export function assertSafeRelativePath(rawPath: string): void {
  if (!rawPath || !rawPath.trim()) {
    throw new Error("Empty relative path is not allowed");
  }
  if (rawPath.includes("\0")) {
    throw new Error(`Path contains NUL byte: ${rawPath}`);
  }
  if (/^(\\\\|\/\/)/.test(rawPath)) {
    throw new Error(`UNC / device path rejected in workspace config: ${rawPath}`);
  }
  if (/^[a-zA-Z]:/.test(rawPath)) {
    throw new Error(`Absolute drive path rejected in workspace config: ${rawPath}`);
  }
  if (rawPath.startsWith("/") || rawPath.startsWith("\\")) {
    throw new Error(`Absolute path rejected in workspace config: ${rawPath}`);
  }
  if (rawPath.includes(":")) {
    throw new Error(`Alternate data stream or colon syntax rejected in workspace config: ${rawPath}`);
  }
  const normalized = path.posix.normalize(rawPath.replaceAll("\\", "/"));
  if (normalized === ".." || normalized.startsWith("../")) {
    throw new Error(`Path traversal rejected in workspace config: ${rawPath}`);
  }
}

/** Resolve a workspace-relative path and assert its realpath stays strictly inside baseDir. */
export async function resolveContainedPath(baseDir: string, rawPath: string): Promise<string> {
  assertSafeRelativePath(rawPath);
  const baseReal = await realpath(baseDir);
  const candidate = path.resolve(baseReal, rawPath);
  if (!existsSync(candidate)) {
    throw new Error(`Configured workspace path not found: ${rawPath}`);
  }
  const targetReal = await realpath(candidate);
  const rel = path.relative(
    process.platform === "win32" ? baseReal.toLowerCase() : baseReal,
    process.platform === "win32" ? targetReal.toLowerCase() : targetReal
  );
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Path escapes workspace root via symlink/junction: ${rawPath}`);
  }
  return targetReal;
}

export async function discoverWorkspaceConfig(inputDir: string): Promise<string> {
  const found: string[] = [];
  for (const name of WORKSPACE_CONFIG_CANDIDATES) {
    const candidate = path.join(inputDir, name);
    if (existsSync(candidate)) {
      found.push(candidate);
    }
  }
  if (found.length === 0) {
    throw new Error(
      `No workspace config found in ${inputDir}. Expected one of: ${WORKSPACE_CONFIG_CANDIDATES.join(", ")} (run: ldca init "${inputDir}")`
    );
  }
  if (found.length > 1) {
    throw new Error(
      `Multiple workspace config files found in ${inputDir}: ${found.map((f) => path.basename(f)).join(", ")}. Keep exactly one.`
    );
  }
  return found[0]!;
}

export async function loadDaemonConfig(explicitHome?: string): Promise<LoadedDaemonConfig> {
  const ldcaHome = getLdcaHome(explicitHome);
  let foundPath: string | null = null;
  for (const name of DAEMON_CONFIG_CANDIDATES) {
    const candidate = path.join(ldcaHome, name);
    if (existsSync(candidate)) {
      foundPath = candidate;
      break;
    }
  }

  const raw = foundPath ? await parseStructuredFile(foundPath) : {};
  const config = DaemonConfigSchema.parse(raw);
  const baseDir = foundPath ? path.dirname(foundPath) : ldcaHome;
  const guardrails = await loadResourceRefs(config.guardrails, baseDir, ldcaHome);
  const sharedMcps = await loadMcpEntries(config.mcps, baseDir, ldcaHome);

  const labelPriorities: Record<string, number> = {};
  for (const [k, v] of Object.entries(config.labelPriorities)) {
    labelPriorities[k.trim().toLowerCase()] = v;
  }

  return { ldcaHome, configPath: foundPath, config, guardrails, sharedMcps, labelPriorities };
}

async function readContainedTextFile(
  baseDir: string,
  filePath: string,
  name: string
): Promise<ResolvedResource> {
  const realFile = await realpath(filePath);
  const baseReal = await realpath(baseDir);
  const rel = path.relative(
    process.platform === "win32" ? baseReal.toLowerCase() : baseReal,
    process.platform === "win32" ? realFile.toLowerCase() : realFile
  );
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Resource "${name}" escapes workspace root: ${filePath}`);
  }
  const info = await stat(realFile);
  if (info.size > MAX_RESOURCE_BYTES) {
    throw new Error(
      `Resource "${name}" exceeds ${MAX_RESOURCE_BYTES} bytes (${info.size} bytes)`
    );
  }
  return { name, path: realFile, content: await readFile(realFile, "utf8") };
}

async function loadContainedResources(
  refs: ResourceRef[],
  inputDir: string
): Promise<ResolvedResource[]> {
  const out: ResolvedResource[] = [];
  for (const ref of refs) {
    const entry = typeof ref === "string" ? { path: ref, enabled: true } : ref;
    if (!entry.enabled) continue;
    const absPath = await resolveContainedPath(inputDir, entry.path);
    const info = await stat(absPath);
    if (info.isFile()) {
      const name = entry.name ?? path.basename(absPath, path.extname(absPath));
      out.push(await readContainedTextFile(inputDir, absPath, name));
      continue;
    }
    if (info.isDirectory()) {
      const skillFile = path.join(absPath, "SKILL.md");
      if (existsSync(skillFile)) {
        const name = entry.name ?? path.basename(absPath);
        out.push(await readContainedTextFile(inputDir, skillFile, name));
        continue;
      }
      const files = (await readdir(absPath)).sort();
      for (const f of files) {
        if (!RESOURCE_EXTENSIONS.has(path.extname(f).toLowerCase())) continue;
        const full = path.join(absPath, f);
        const fStat = await stat(full);
        if (!fStat.isFile()) continue;
        const name = entry.name
          ? `${entry.name}/${path.basename(f, path.extname(f))}`
          : path.basename(f, path.extname(f));
        out.push(await readContainedTextFile(inputDir, full, name));
      }
    }
  }
  return out;
}

function dedupeAndCapResources(lists: ResolvedResource[][]): ResolvedResource[] {
  const seen = new Set<string>();
  const out: ResolvedResource[] = [];
  let totalBytes = 0;
  for (const list of lists) {
    for (const item of list) {
      const key = process.platform === "win32" ? path.resolve(item.path).toLowerCase() : path.resolve(item.path);
      if (seen.has(key)) continue;
      totalBytes += Buffer.byteLength(item.content, "utf8");
      if (totalBytes > MAX_TOTAL_RESOURCE_BYTES) {
        throw new Error(`Combined guardrail/skill resources exceed ${MAX_TOTAL_RESOURCE_BYTES} bytes`);
      }
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

function assertNoForbiddenAuthFields(rawObj: Record<string, unknown>, context: string): void {
  const auth = rawObj.auth;
  if (!auth || typeof auth !== "object" || Array.isArray(auth)) return;
  for (const k of Object.keys(auth as Record<string, unknown>)) {
    if (FORBIDDEN_WORKSPACE_AUTH_KEYS.has(k)) {
      throw new Error(
        `Workspace MCP "${context}" may not specify host secret field "auth.${k}". Move shared secret config to daemon.yaml.`
      );
    }
  }
}

function normalizeWorkspaceMcpObj(
  name: string,
  rawObj: Record<string, unknown>,
  overrides: { enabled?: boolean; mode?: "gateway" | "direct"; auth?: ReturnType<typeof WorkspaceMcpAuthSchema.parse> }
): McpServerConfig {
  assertNoForbiddenAuthFields(rawObj, name);
  const rawType =
    typeof rawObj.type === "string"
      ? rawObj.type.toLowerCase()
      : typeof rawObj.transport === "string"
        ? rawObj.transport.toLowerCase()
        : undefined;
  const transport: McpServerConfig["transport"] =
    rawType === "sse"
      ? "sse"
      : rawType === "stdio" || (!rawType && typeof rawObj.command === "string")
        ? "stdio"
        : "http";
  const mode = overrides.mode ?? (rawObj.mode === "direct" ? "direct" : "gateway");
  if (transport === "stdio" && mode === "gateway") {
    throw new Error(
      `Workspace MCP "${name}" uses transport="stdio" which cannot run in mode="gateway" (host code execution denied). Set mode="direct".`
    );
  }
  if ((transport === "http" || transport === "sse") && typeof rawObj.url !== "string") {
    throw new Error(`Workspace MCP "${name}" requires "url" for transport="${transport}"`);
  }
  if (transport === "stdio" && typeof rawObj.command !== "string") {
    throw new Error(`Workspace MCP "${name}" requires "command" for transport="stdio"`);
  }
  const authParsed = overrides.auth ?? WorkspaceMcpAuthSchema.parse(rawObj.auth ?? {});
  return {
    name,
    enabled: overrides.enabled ?? (typeof rawObj.enabled === "boolean" ? rawObj.enabled : true),
    mode,
    transport,
    ...(typeof rawObj.url === "string" ? { url: rawObj.url } : {}),
    headers:
      rawObj.headers && typeof rawObj.headers === "object" && !Array.isArray(rawObj.headers)
        ? (rawObj.headers as Record<string, string>)
        : {},
    ...(typeof rawObj.command === "string" ? { command: rawObj.command } : {}),
    args: Array.isArray(rawObj.args) ? (rawObj.args as string[]) : [],
    ...(typeof rawObj.cwd === "string" ? { cwd: rawObj.cwd } : {}),
    env:
      rawObj.env && typeof rawObj.env === "object" && !Array.isArray(rawObj.env)
        ? (rawObj.env as Record<string, string>)
        : {},
    allowedTools: Array.isArray(rawObj.allowedTools) ? (rawObj.allowedTools as string[]) : [],
    auth: {
      strategy: authParsed.strategy,
      refreshSkewSec: 30,
      ...(authParsed.headerName ? { headerName: authParsed.headerName } : {}),
      ...(authParsed.scheme ? { scheme: authParsed.scheme } : {}),
      ...(authParsed.ttlSec ? { ttlSec: authParsed.ttlSec } : {}),
      ...(authParsed.loginHint ? { loginHint: authParsed.loginHint } : {}),
    },
  };
}

async function resolveWorkspaceMcps(
  entries: WorkspaceMcpEntry[],
  inputDir: string,
  sharedMcps: McpServerConfig[]
): Promise<{ mcps: McpServerConfig[]; sharedMcpRefs: string[] }> {
  const sharedByName = new Map(sharedMcps.map((m) => [m.name, m]));
  const out: McpServerConfig[] = [];
  const seen = new Set<string>();
  const sharedMcpRefs: string[] = [];

  const pushUnique = (mcp: McpServerConfig) => {
    if (seen.has(mcp.name)) {
      throw new Error(`Duplicate MCP server name "${mcp.name}" in workspace config`);
    }
    seen.add(mcp.name);
    out.push(mcp);
  };

  for (const entry of entries) {
    if (typeof entry === "string" || "path" in entry) {
      const fileRef = typeof entry === "string" ? { path: entry, enabled: true } : entry;
      if (!fileRef.enabled) continue;
      const absPath = await resolveContainedPath(inputDir, fileRef.path);
      const parsed = await parseStructuredFile(absPath);
      if (parsed && typeof parsed === "object" && "mcpServers" in parsed) {
        const map = (parsed as { mcpServers: Record<string, Record<string, unknown>> }).mcpServers;
        for (const [n, obj] of Object.entries(map)) {
          pushUnique(normalizeWorkspaceMcpObj(n, obj, { enabled: fileRef.enabled, mode: fileRef.mode, auth: fileRef.auth }));
        }
      } else if (Array.isArray(parsed)) {
        parsed.forEach((item, idx) => {
          const obj = (item ?? {}) as Record<string, unknown>;
          const n = typeof obj.name === "string" ? obj.name : `${path.basename(absPath, path.extname(absPath))}-${idx + 1}`;
          pushUnique(normalizeWorkspaceMcpObj(n, obj, { enabled: fileRef.enabled, mode: fileRef.mode, auth: fileRef.auth }));
        });
      } else if (parsed && typeof parsed === "object") {
        const obj = parsed as Record<string, unknown>;
        const n = fileRef.name ?? (typeof obj.name === "string" ? obj.name : path.basename(absPath, path.extname(absPath)));
        pushUnique(normalizeWorkspaceMcpObj(n, obj, { enabled: fileRef.enabled, mode: fileRef.mode, auth: fileRef.auth }));
      } else {
        throw new Error(`Invalid workspace MCP file: ${fileRef.path}`);
      }
      continue;
    }

    if ("use" in entry) {
      const shared = sharedByName.get(entry.use);
      if (!shared) {
        throw new Error(`Workspace references unknown shared daemon MCP "${entry.use}"`);
      }
      if (!entry.enabled) continue;
      sharedMcpRefs.push(shared.name);
      pushUnique({
        ...shared,
        enabled: true,
        allowedTools: entry.allowedTools ?? shared.allowedTools,
      });
      continue;
    }

    pushUnique(normalizeWorkspaceMcpObj(entry.name, entry as unknown as Record<string, unknown>, {}));
  }

  return { mcps: out, sharedMcpRefs: [...new Set(sharedMcpRefs)].sort() };
}

function mcpOrigin(mcp: McpServerConfig): string {
  if (mcp.url) {
    try {
      return new URL(mcp.url).origin;
    } catch {
      return mcp.url;
    }
  }
  return `stdio:${mcp.command ?? "unknown"}`;
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

export function isCapabilitySubset(
  next: WorkspaceCapabilitySet,
  approved: WorkspaceCapabilitySet
): { ok: boolean; expansions: string[] } {
  const expansions: string[] = [];
  const checkSet = (label: string, n: string[], a: string[]) => {
    const allowed = new Set(a);
    for (const item of n) {
      if (!allowed.has(item)) expansions.push(`${label}: +${item}`);
    }
  };
  checkSet("egress", next.egressAllowlist, approved.egressAllowlist);
  checkSet("mcpOrigins", next.mcpOrigins, approved.mcpOrigins);
  checkSet("sharedMcps", next.sharedMcps, approved.sharedMcps);
  checkSet("adapters", next.adapters, approved.adapters);
  checkSet("imageAliases", next.imageAliases, approved.imageAliases);
  checkSet("extraArgs", next.extraArgs, approved.extraArgs);
  checkSet("authModes", next.authModes, approved.authModes);
  checkSet("hooks", next.hooks, approved.hooks);
  checkSet("memoryScopes", next.memoryScopes ?? [], approved.memoryScopes ?? []);
  if (next.maxCpus > approved.maxCpus) expansions.push(`maxCpus: ${approved.maxCpus} -> ${next.maxCpus}`);
  if (next.maxMemoryMb > approved.maxMemoryMb) expansions.push(`maxMemoryMb: ${approved.maxMemoryMb} -> ${next.maxMemoryMb}`);
  if (next.maxPidsLimit > approved.maxPidsLimit) expansions.push(`maxPidsLimit: ${approved.maxPidsLimit} -> ${next.maxPidsLimit}`);
  if (next.maxTimeoutSec > approved.maxTimeoutSec) expansions.push(`maxTimeoutSec: ${approved.maxTimeoutSec} -> ${next.maxTimeoutSec}`);
  if (next.approvalBypassed && !approved.approvalBypassed) expansions.push("approvalBypassed: false -> true");
  if (next.verifyDisabled && !approved.verifyDisabled) expansions.push("verifyDisabled: false -> true");
  return { ok: expansions.length === 0, expansions };
}

export async function loadAndResolveWorkspaceConfig(params: {
  daemon: LoadedDaemonConfig;
  inputDir: string;
  workspaceId: string;
}): Promise<ResolvedWorkspaceConfig> {
  const { daemon, inputDir, workspaceId } = params;
  const configPath = await discoverWorkspaceConfig(inputDir);
  const raw = await parseStructuredFile(configPath);
  const ws = WorkspaceConfigSchema.parse(raw);

  assertSafeRelativePath(ws.inboxDir);
  const inboxDir = existsSync(path.resolve(inputDir, ws.inboxDir))
    ? await resolveContainedPath(inputDir, ws.inboxDir)
    : path.resolve(inputDir, ws.inboxDir);

  const daemonDefaults = daemon.config.defaults;
  const ceilings = daemon.config.ceilings;
  const grants = daemon.config.grants;

  const effectiveAuthMode = ws.defaults?.authMode ?? daemonDefaults.authMode;
  if (effectiveAuthMode === "subscription" && !grants.allowSubscriptionAuth) {
    throw new Error(`Workspace requests authMode="subscription", which is disallowed by daemon grants`);
  }

  const wsSandbox = ws.defaults?.sandbox;
  const cpus = wsSandbox?.cpus ?? daemonDefaults.sandbox.cpus;
  const memoryMb = wsSandbox?.memoryMb ?? daemonDefaults.sandbox.memoryMb;
  const pidsLimit = wsSandbox?.pidsLimit ?? daemonDefaults.sandbox.pidsLimit;
  const timeoutSec = wsSandbox?.timeoutSec ?? daemonDefaults.sandbox.timeoutSec;
  if (cpus > ceilings.cpus) throw new Error(`Workspace sandbox.cpus (${cpus}) exceeds daemon ceiling (${ceilings.cpus})`);
  if (memoryMb > ceilings.memoryMb) throw new Error(`Workspace sandbox.memoryMb (${memoryMb}) exceeds daemon ceiling (${ceilings.memoryMb})`);
  if (pidsLimit > ceilings.pidsLimit) throw new Error(`Workspace sandbox.pidsLimit (${pidsLimit}) exceeds daemon ceiling (${ceilings.pidsLimit})`);
  if (timeoutSec > ceilings.timeoutSec) throw new Error(`Workspace sandbox.timeoutSec (${timeoutSec}) exceeds daemon ceiling (${ceilings.timeoutSec})`);

  const grantSet = new Set(grants.egressAllowlist);
  const requestedEgress = wsSandbox?.egressAllowlist ?? daemonDefaults.sandbox.egressAllowlist.filter((h) => grantSet.has(h));
  for (const host of requestedEgress) {
    if (!grantSet.has(host)) {
      throw new Error(`Workspace egress host "${host}" is not granted by daemon.grants.egressAllowlist`);
    }
  }

  const wsGuardrails = await loadContainedResources(ws.guardrails, inputDir);
  const globalGuardrails = dedupeAndCapResources([daemon.guardrails, wsGuardrails]);
  const globalSkills = dedupeAndCapResources([await loadContainedResources(ws.skills, inputDir)]);
  const { mcps, sharedMcpRefs } = await resolveWorkspaceMcps(ws.mcps, inputDir, daemon.sharedMcps);
  const mcpNames = new Set(mcps.map((m) => m.name));

  const agents: Record<string, ResolvedAgentProfile> = {};
  const imageAliases: Record<string, string> = {};
  const usedAdapters = new Set<string>();
  const usedImageAliases = new Set<string>();
  const usedExtraArgs = new Set<string>();

  for (const [name, profile] of Object.entries(ws.agents)) {
    const inferred = AgentIdSchema.safeParse(name);
    const adapter: AgentId | undefined = profile.adapter ?? (inferred.success ? inferred.data : undefined);
    if (!adapter) {
      throw new Error(`Agent profile "${name}" must specify "adapter" (${AGENT_IDS.join(", ")})`);
    }
    usedAdapters.add(adapter);

    const alias = profile.imageAlias ?? "default";
    if (!(alias in daemon.config.runtime.images)) {
      throw new Error(`Agent profile "${name}" requests unknown imageAlias "${alias}"`);
    }
    imageAliases[name] = alias;
    usedImageAliases.add(alias);

    const allowedFlags = new Set(daemon.config.allowedExtraArgs[adapter] ?? []);
    for (const flag of profile.extraArgs) {
      if (!allowedFlags.has(flag)) {
        throw new Error(`Agent profile "${name}" extraArg "${flag}" is not allowlisted by daemon.allowedExtraArgs.${adapter}`);
      }
      usedExtraArgs.add(`${adapter}:${flag}`);
    }

    for (const envKey of Object.keys(profile.env)) {
      if (isForbiddenWorkspaceEnvKey(envKey)) {
        throw new Error(`Agent profile "${name}" may not set forbidden env var "${envKey}"`);
      }
    }

    let systemPrompt = profile.systemPrompt;
    if (profile.systemPromptFile) {
      const promptRes = await loadContainedResources([profile.systemPromptFile], inputDir);
      const fromFile = promptRes.map((r) => r.content.trim()).filter(Boolean).join("\n\n");
      systemPrompt = [systemPrompt?.trim(), fromFile].filter(Boolean).join("\n\n");
    }

    if (profile.mcps) {
      for (const mName of profile.mcps) {
        if (!mcpNames.has(mName)) {
          throw new Error(`Agent profile "${name}" references unknown MCP "${mName}"`);
        }
      }
    }

    const ownGuardrails = await loadContainedResources(profile.guardrails, inputDir);
    const ownSkills = await loadContainedResources(profile.skills, inputDir);

    if (profile.baseUrl) {
      let parsedHost = "";
      try {
        parsedHost = new URL(profile.baseUrl).hostname;
      } catch {
        throw new Error(`Agent profile "${name}" has invalid baseUrl "${profile.baseUrl}"`);
      }
      if (!grantSet.has(parsedHost)) {
        throw new Error(
          `Agent profile "${name}" baseUrl host "${parsedHost}" is not granted by daemon.grants.egressAllowlist`
        );
      }
    }

    agents[name] = {
      name,
      adapter,
      enabled: profile.enabled,
      ...(profile.model !== undefined ? { model: profile.model } : {}),
      ...(profile.baseUrl !== undefined ? { baseUrl: profile.baseUrl } : {}),
      ...(profile.thinkingEffort !== undefined ? { thinkingEffort: profile.thinkingEffort } : {}),
      ...(profile.temperature !== undefined ? { temperature: profile.temperature } : {}),
      ...(profile.maxTokens !== undefined ? { maxTokens: profile.maxTokens } : {}),
      ...(profile.maxTurns !== undefined ? { maxTurns: profile.maxTurns } : {}),
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      extraArgs: profile.extraArgs,
      env: profile.env,
      guardrails: dedupeAndCapResources([daemon.guardrails, wsGuardrails, ownGuardrails]),
      skills: dedupeAndCapResources([globalSkills, ownSkills]),
      ...(profile.mcps !== undefined ? { mcps: profile.mcps } : {}),
    };
  }

  const labelPriorities: Record<string, number> = { ...daemon.labelPriorities };
  for (const [k, v] of Object.entries(ws.labelPriorities)) {
    labelPriorities[k.trim().toLowerCase()] = v;
  }

  const defaultAgent = ws.defaults?.agent ?? daemonDefaults.agent;
  if (!(defaultAgent in agents) && !AgentIdSchema.safeParse(defaultAgent).success) {
    throw new Error(`Unknown defaults.agent "${defaultAgent}"`);
  }
  usedAdapters.add(agents[defaultAgent]?.adapter ?? defaultAgent);

  for (const rule of ws.rules) {
    if (!(rule.defaultAgent in agents) && !AgentIdSchema.safeParse(rule.defaultAgent).success) {
      throw new Error(`Rule "${rule.id}" references unknown defaultAgent "${rule.defaultAgent}"`);
    }
    usedAdapters.add(agents[rule.defaultAgent]?.adapter ?? rule.defaultAgent);
    if (rule.allowedAgents) {
      for (const a of rule.allowedAgents) {
        if (!(a in agents) && !AgentIdSchema.safeParse(a).success) {
          throw new Error(`Rule "${rule.id}" allowedAgents references unknown agent "${a}"`);
        }
      }
    }
  }

  const mergedVerify = {
    kind: ws.defaults?.verify?.kind ?? daemonDefaults.verify.kind,
    requiredFile: ws.defaults?.verify?.requiredFile ?? daemonDefaults.verify.requiredFile,
    requiredTerms: ws.defaults?.verify?.requiredTerms ?? daemonDefaults.verify.requiredTerms,
    visual: ws.defaults?.verify?.visual ?? daemonDefaults.verify.visual,
  };

  const daemonMem = daemon.config.memory;
  const resolvedMemory = {
    enabled: daemonMem.enabled && (ws.memory?.enabled ?? true),
    readShared: daemonMem.allowShared && Boolean(ws.memory?.readShared),
    maxEntriesPerScope: daemonMem.limits.maxEntriesPerScope,
    maxWritesPerTask: daemonMem.limits.maxWritesPerTask,
    maxBodyBytes: daemonMem.limits.maxBodyBytes,
    indexLimit: daemonMem.limits.indexLimit,
  };

  const resolved: ResolvedFactoryConfig = {
    configPath,
    baseDir: inputDir,
    version: ws.version,
    gateway: {
      host: daemon.config.gateway.controlHost,
      port: daemon.config.gateway.controlPort,
      hooksHost: daemon.config.gateway.hooksHost,
      hooksPort: daemon.config.gateway.hooksPort,
      brokerPort: daemon.config.gateway.brokerPort,
    },
    runtime: {
      preferred: daemon.config.runtime.preferred,
      image: daemon.config.runtime.images.default ?? "localhost/ldca-base:local",
      network: daemon.config.runtime.network,
      cacheVolume: "",
    },
    paths: {
      stateDir: daemon.ldcaHome,
      inboxDir: ws.inboxDir,
      outputDir: ws.outputDir ?? "",
    },
    defaults: {
      agent: defaultAgent,
      authMode: effectiveAuthMode,
      priority: ws.defaults?.priority ?? daemonDefaults.priority,
      sandbox: {
        runtime: daemon.config.runtime.preferred,
        cpus,
        memoryMb,
        pidsLimit,
        timeoutSec,
        egressAllowlist: sortedUnique(requestedEgress),
      },
      verify: mergedVerify,
    },
    labelPriorities,
    visual: daemon.config.visual,
    agents,
    guardrails: globalGuardrails,
    skills: globalSkills,
    mcps,
    rules: ws.rules,
    ...(ws.memory !== undefined ? { memory: resolvedMemory } : {}),
  };

  const memoryScopes = resolvedMemory.readShared ? ["shared"] : [];
  const capabilities: WorkspaceCapabilitySet = {
    egressAllowlist: sortedUnique(requestedEgress),
    mcpOrigins: sortedUnique(
      mcps.map((m) => `${sharedMcpRefs.includes(m.name) ? "shared" : "ws"}:${m.name}:${mcpOrigin(m)}`)
    ),
    sharedMcps: sharedMcpRefs,
    adapters: sortedUnique(usedAdapters),
    imageAliases: sortedUnique(usedImageAliases),
    extraArgs: sortedUnique(usedExtraArgs),
    maxCpus: cpus,
    maxMemoryMb: memoryMb,
    maxPidsLimit: pidsLimit,
    maxTimeoutSec: timeoutSec,
    authModes: sortedUnique([effectiveAuthMode]),
    approvalBypassed: ws.rules.some((r) => !r.approvalRequired),
    verifyDisabled: mergedVerify.kind === "none",
    hooks: sortedUnique(Object.keys(ws.hooks)),
    ...(memoryScopes.length > 0 ? { memoryScopes } : {}),
  };

  // Hash resolved config + full guardrail/skill contents so content edits trigger reload/trust check.
  // Keep `memory` omitted from the hash when absent in ldca.yaml so existing hashes stay stable.
  const configHash = createHash("sha256")
    .update(
      JSON.stringify({
        resolved,
        capabilities,
        hooks: ws.hooks,
        ...(ws.memory !== undefined ? { memory: resolvedMemory } : {}),
      })
    )
    .digest("hex");

  return {
    workspaceId,
    configPath,
    inputDir,
    inboxDir,
    proposedOutputDir: ws.outputDir,
    configHash,
    capabilities,
    daemonGuardrailsCount: daemon.guardrails.length,
    resolved,
    hooks: ws.hooks,
    sharedMcpRefs,
    imageAliases,
  };
}
