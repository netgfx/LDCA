import { existsSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  AGENT_IDS,
  AgentIdSchema,
  FactoryConfigSchema,
  McpServerConfigSchema,
  TriggerRuleSchema,
  type AgentId,
  type FactoryConfig,
  type McpAuth,
  type McpEntry,
  type McpServerConfig,
  type ResolvedAgentProfile,
  type ResolvedFactoryConfig,
  type ResolvedResource,
  type ResourceRef,
  type TriggerRule,
} from "@ldca/contracts";
import { z } from "zod";

const MAX_RESOURCE_BYTES = 256 * 1024;
const MAX_TOTAL_RESOURCE_BYTES = 1024 * 1024;
const RESOURCE_EXTENSIONS = new Set([".md", ".txt", ".yaml", ".yml", ".json"]);

const RulesFileSchema = z.object({
  version: z.number().int().default(1),
  rules: z.array(TriggerRuleSchema).default([]),
});

const LegacyMcpServerMapSchema = z.object({
  mcpServers: z.record(z.string().min(1), z.record(z.string(), z.unknown())),
});

export async function parseStructuredFile(filePath: string): Promise<unknown> {
  const raw = await readFile(filePath, "utf8");
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".json") {
    return JSON.parse(raw) as unknown;
  }
  if (ext === ".yaml" || ext === ".yml") {
    return parseYaml(raw) as unknown;
  }
  // Fall back to YAML (which is a superset of JSON) for extensionless files.
  return parseYaml(raw) as unknown;
}

export function resolveConfigPath(rootDir: string, explicitPath?: string): string {
  const candidate = explicitPath ?? process.env.LDCA_CONFIG;
  if (candidate) {
    return path.resolve(rootDir, candidate);
  }
  const defaults = [
    path.resolve(rootDir, "config/factory.yaml"),
    path.resolve(rootDir, "config/factory.yml"),
    path.resolve(rootDir, "config/factory.json"),
  ];
  for (const p of defaults) {
    if (existsSync(p)) return p;
  }
  return defaults[0]!;
}

async function readTextResource(filePath: string, name: string): Promise<ResolvedResource> {
  const info = await stat(filePath);
  if (info.size > MAX_RESOURCE_BYTES) {
    throw new Error(
      `Resource "${name}" (${filePath}) exceeds ${MAX_RESOURCE_BYTES} bytes (${info.size} bytes)`
    );
  }
  const content = await readFile(filePath, "utf8");
  return { name, path: filePath, content };
}

export async function loadResourceRefs(
  refs: ResourceRef[],
  baseDir: string,
  rootDir: string
): Promise<ResolvedResource[]> {
  const resolved: ResolvedResource[] = [];
  for (const ref of refs) {
    const entry = typeof ref === "string" ? { path: ref, enabled: true } : ref;
    if (!entry.enabled) continue;

    let absPath = path.resolve(baseDir, entry.path);
    if (!existsSync(absPath)) {
      const alt = path.resolve(rootDir, entry.path);
      if (existsSync(alt)) absPath = alt;
    }
    if (!existsSync(absPath)) {
      throw new Error(`Configured resource path not found: ${entry.path} (checked relative to ${baseDir} and ${rootDir})`);
    }

    const info = await stat(absPath);
    if (info.isFile()) {
      const name = entry.name ?? path.basename(absPath, path.extname(absPath));
      resolved.push(await readTextResource(absPath, name));
      continue;
    }

    if (info.isDirectory()) {
      const skillFile = path.join(absPath, "SKILL.md");
      if (existsSync(skillFile)) {
        const name = entry.name ?? path.basename(absPath);
        resolved.push(await readTextResource(skillFile, name));
        continue;
      }
      const files = (await readdir(absPath)).sort();
      for (const f of files) {
        if (!RESOURCE_EXTENSIONS.has(path.extname(f).toLowerCase())) continue;
        const full = path.join(absPath, f);
        const fStat = await stat(full);
        if (!fStat.isFile()) continue;
        const name = entry.name ? `${entry.name}/${path.basename(f, path.extname(f))}` : path.basename(f, path.extname(f));
        resolved.push(await readTextResource(full, name));
      }
    }
  }
  return resolved;
}

function dedupeResources(lists: ResolvedResource[][]): ResolvedResource[] {
  const seen = new Set<string>();
  const out: ResolvedResource[] = [];
  let totalBytes = 0;
  for (const list of lists) {
    for (const item of list) {
      const key = path.resolve(item.path).toLowerCase();
      if (seen.has(key)) continue;
      totalBytes += Buffer.byteLength(item.content, "utf8");
      if (totalBytes > MAX_TOTAL_RESOURCE_BYTES) {
        throw new Error(
          `Combined guardrail/skill resources exceed ${MAX_TOTAL_RESOURCE_BYTES} bytes`
        );
      }
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

function validateMcpTransport(mcp: McpServerConfig): McpServerConfig {
  if ((mcp.transport === "http" || mcp.transport === "sse") && !mcp.url) {
    throw new Error(`MCP "${mcp.name}" uses transport "${mcp.transport}" but is missing "url"`);
  }
  if (mcp.transport === "stdio" && !mcp.command) {
    throw new Error(`MCP "${mcp.name}" uses transport "stdio" but is missing "command"`);
  }
  return mcp;
}

function normalizeLegacyMcpServer(
  name: string,
  raw: Record<string, unknown>,
  overrides: { enabled?: boolean; mode?: "gateway" | "direct"; auth?: McpAuth }
): McpServerConfig {
  const rawType = typeof raw.type === "string" ? raw.type.toLowerCase() : typeof raw.transport === "string" ? raw.transport.toLowerCase() : undefined;
  const transport: McpServerConfig["transport"] =
    rawType === "sse"
      ? "sse"
      : rawType === "stdio" || (!rawType && typeof raw.command === "string")
        ? "stdio"
        : "http";

  const candidate = {
    name,
    enabled: overrides.enabled ?? (typeof raw.enabled === "boolean" ? raw.enabled : true),
    mode: overrides.mode ?? (raw.mode === "direct" ? "direct" : "gateway"),
    transport,
    ...(typeof raw.url === "string" ? { url: raw.url } : {}),
    ...(raw.headers && typeof raw.headers === "object" ? { headers: raw.headers } : {}),
    ...(typeof raw.command === "string" ? { command: raw.command } : {}),
    ...(Array.isArray(raw.args) ? { args: raw.args } : {}),
    ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
    ...(raw.env && typeof raw.env === "object" ? { env: raw.env } : {}),
    ...(Array.isArray(raw.allowedTools) ? { allowedTools: raw.allowedTools } : {}),
    ...(overrides.auth ? { auth: overrides.auth } : raw.auth ? { auth: raw.auth } : {}),
  };
  return validateMcpTransport(McpServerConfigSchema.parse(candidate));
}

async function resolveMcpFile(
  fileRef: { path: string; name?: string; enabled: boolean; mode?: "gateway" | "direct"; auth?: McpAuth },
  baseDir: string,
  rootDir: string
): Promise<McpServerConfig[]> {
  let absPath = path.resolve(baseDir, fileRef.path);
  if (!existsSync(absPath)) {
    const alt = path.resolve(rootDir, fileRef.path);
    if (existsSync(alt)) absPath = alt;
  }
  if (!existsSync(absPath)) {
    throw new Error(`MCP config file not found: ${fileRef.path} (checked relative to ${baseDir} and ${rootDir})`);
  }

  const parsed = await parseStructuredFile(absPath);

  if (Array.isArray(parsed)) {
    return parsed.map((item, idx) => {
      const obj = (item ?? {}) as Record<string, unknown>;
      const fallbackName =
        typeof obj.name === "string" ? obj.name : `${path.basename(absPath, path.extname(absPath))}-${idx + 1}`;
      return normalizeLegacyMcpServer(fallbackName, obj, {
        enabled: fileRef.enabled,
        mode: fileRef.mode,
        auth: fileRef.auth,
      });
    });
  }

  if (parsed && typeof parsed === "object") {
    const legacy = LegacyMcpServerMapSchema.safeParse(parsed);
    if (legacy.success) {
      return Object.entries(legacy.data.mcpServers).map(([name, serverRaw]) =>
        normalizeLegacyMcpServer(name, serverRaw, {
          enabled: fileRef.enabled,
          mode: fileRef.mode,
          auth: fileRef.auth,
        })
      );
    }

    const obj = parsed as Record<string, unknown>;
    const name =
      fileRef.name ??
      (typeof obj.name === "string" ? obj.name : path.basename(absPath, path.extname(absPath)));
    return [
      normalizeLegacyMcpServer(name, obj, {
        enabled: fileRef.enabled,
        mode: fileRef.mode,
        auth: fileRef.auth,
      }),
    ];
  }

  throw new Error(`Invalid MCP config file format: ${absPath}`);
}

export async function loadMcpEntries(
  entries: McpEntry[],
  baseDir: string,
  rootDir: string
): Promise<McpServerConfig[]> {
  const out: McpServerConfig[] = [];
  const seen = new Set<string>();

  const pushUnique = (mcp: McpServerConfig) => {
    if (seen.has(mcp.name)) {
      throw new Error(`Duplicate MCP server name "${mcp.name}" in configuration`);
    }
    seen.add(mcp.name);
    out.push(mcp);
  };

  for (const entry of entries) {
    if (typeof entry === "string") {
      const loaded = await resolveMcpFile({ path: entry, enabled: true }, baseDir, rootDir);
      for (const m of loaded) pushUnique(m);
    } else if ("path" in entry) {
      if (!entry.enabled) continue;
      const loaded = await resolveMcpFile(entry, baseDir, rootDir);
      for (const m of loaded) pushUnique(m);
    } else {
      pushUnique(validateMcpTransport(entry));
    }
  }
  return out;
}

function resolveLegacyRulesPath(rulesFile: string, baseDir: string, rootDir: string): string {
  const relToConfig = path.resolve(baseDir, rulesFile);
  if (existsSync(relToConfig)) return relToConfig;
  const relToRoot = path.resolve(rootDir, rulesFile);
  if (existsSync(relToRoot)) return relToRoot;
  return relToConfig;
}

async function resolveRules(
  cfg: FactoryConfig,
  baseDir: string,
  rootDir: string
): Promise<TriggerRule[]> {
  if (cfg.rules !== undefined) {
    return cfg.rules;
  }
  if (cfg.paths.rulesFile) {
    const abs = resolveLegacyRulesPath(cfg.paths.rulesFile, baseDir, rootDir);
    const parsed = RulesFileSchema.parse(await parseStructuredFile(abs));
    return parsed.rules;
  }
  return [];
}

function validateAgentReference(name: string, agents: Record<string, ResolvedAgentProfile>, label: string): void {
  if (name in agents) return;
  if (AgentIdSchema.safeParse(name).success) return;
  throw new Error(
    `Unknown agent "${name}" referenced by ${label}. Define it under "agents:" or use one of: ${AGENT_IDS.join(", ")}`
  );
}

export async function loadFactoryConfig(
  rootDir: string,
  explicitPath?: string
): Promise<ResolvedFactoryConfig> {
  const configPath = resolveConfigPath(rootDir, explicitPath);
  const baseDir = path.dirname(configPath);
  const raw = await parseStructuredFile(configPath);
  const cfg = FactoryConfigSchema.parse(raw);

  const globalGuardrails = await loadResourceRefs(cfg.guardrails, baseDir, rootDir);
  const globalSkills = await loadResourceRefs(cfg.skills, baseDir, rootDir);
  const mcps = await loadMcpEntries(cfg.mcps, baseDir, rootDir);
  const mcpNames = new Set(mcps.map((m) => m.name));

  const agents: Record<string, ResolvedAgentProfile> = {};
  for (const [name, profile] of Object.entries(cfg.agents)) {
    const inferredAdapter = AgentIdSchema.safeParse(name);
    const adapter: AgentId | undefined = profile.adapter ?? (inferredAdapter.success ? inferredAdapter.data : undefined);
    if (!adapter) {
      throw new Error(
        `Agent profile "${name}" must specify "adapter" (one of: ${AGENT_IDS.join(", ")})`
      );
    }

    let systemPrompt = profile.systemPrompt;
    if (profile.systemPromptFile) {
      const promptRefs = await loadResourceRefs([profile.systemPromptFile], baseDir, rootDir);
      const fromFile = promptRefs.map((r) => r.content.trim()).filter(Boolean).join("\n\n");
      systemPrompt = [systemPrompt?.trim(), fromFile].filter(Boolean).join("\n\n");
    }

    const ownGuardrails = await loadResourceRefs(profile.guardrails, baseDir, rootDir);
    const ownSkills = await loadResourceRefs(profile.skills, baseDir, rootDir);

    if (profile.mcps) {
      for (const mName of profile.mcps) {
        if (!mcpNames.has(mName)) {
          throw new Error(`Agent profile "${name}" references unknown MCP "${mName}"`);
        }
      }
    }

    agents[name] = {
      name,
      adapter,
      enabled: profile.enabled,
      ...(profile.model !== undefined ? { model: profile.model } : {}),
      ...(profile.thinkingEffort !== undefined ? { thinkingEffort: profile.thinkingEffort } : {}),
      ...(profile.temperature !== undefined ? { temperature: profile.temperature } : {}),
      ...(profile.maxTokens !== undefined ? { maxTokens: profile.maxTokens } : {}),
      ...(profile.maxTurns !== undefined ? { maxTurns: profile.maxTurns } : {}),
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
      extraArgs: profile.extraArgs,
      env: profile.env,
      guardrails: dedupeResources([globalGuardrails, ownGuardrails]),
      skills: dedupeResources([globalSkills, ownSkills]),
      ...(profile.mcps !== undefined ? { mcps: profile.mcps } : {}),
    };
  }

  const rules = await resolveRules(cfg, baseDir, rootDir);

  validateAgentReference(cfg.defaults.agent, agents, "defaults.agent");
  for (const rule of rules) {
    validateAgentReference(rule.defaultAgent, agents, `rules[${rule.id}].defaultAgent`);
    if (rule.allowedAgents) {
      for (const a of rule.allowedAgents) {
        validateAgentReference(a, agents, `rules[${rule.id}].allowedAgents`);
      }
    }
  }

  const normalizedLabelPriorities: Record<string, number> = {};
  for (const [k, v] of Object.entries(cfg.labelPriorities)) {
    normalizedLabelPriorities[k.trim().toLowerCase()] = v;
  }

  return {
    configPath,
    baseDir,
    version: cfg.version,
    gateway: cfg.gateway,
    runtime: cfg.runtime,
    paths: cfg.paths,
    defaults: cfg.defaults,
    labelPriorities: normalizedLabelPriorities,
    visual: cfg.visual,
    agents,
    guardrails: globalGuardrails,
    skills: globalSkills,
    mcps,
    rules,
  };
}

export function resolveAgentProfile(
  config: ResolvedFactoryConfig | undefined,
  agentNameOrId: string
): ResolvedAgentProfile {
  const configured = config?.agents[agentNameOrId];
  if (configured) return configured;

  const parsed = AgentIdSchema.safeParse(agentNameOrId);
  if (!parsed.success) {
    throw new Error(
      `Unknown agent "${agentNameOrId}". Define it under "agents:" or use one of: ${AGENT_IDS.join(", ")}`
    );
  }
  return {
    name: parsed.data,
    adapter: parsed.data,
    enabled: true,
    extraArgs: [],
    env: {},
    guardrails: config?.guardrails ?? [],
    skills: config?.skills ?? [],
  };
}

export function getAgentMcps(
  config: ResolvedFactoryConfig | undefined,
  profile: ResolvedAgentProfile
): McpServerConfig[] {
  if (!config) return [];
  return config.mcps.filter((m) => {
    if (!m.enabled) return false;
    if (profile.mcps !== undefined) {
      return profile.mcps.includes(m.name);
    }
    return true;
  });
}

/** Redacted view of ResolvedFactoryConfig safe for logs, CLI output, and GET /config. */
export function redactFactoryConfig(config: ResolvedFactoryConfig) {
  return {
    configPath: config.configPath,
    version: config.version,
    gateway: config.gateway,
    runtime: config.runtime,
    paths: config.paths,
    defaults: config.defaults,
    labelPriorities: config.labelPriorities,
    visual: config.visual,
    agents: Object.fromEntries(
      Object.entries(config.agents).map(([k, v]) => [
        k,
        {
          adapter: v.adapter,
          enabled: v.enabled,
          ...(v.model !== undefined ? { model: v.model } : {}),
          ...(v.thinkingEffort !== undefined ? { thinkingEffort: v.thinkingEffort } : {}),
          ...(v.temperature !== undefined ? { temperature: v.temperature } : {}),
          ...(v.maxTokens !== undefined ? { maxTokens: v.maxTokens } : {}),
          ...(v.maxTurns !== undefined ? { maxTurns: v.maxTurns } : {}),
          hasSystemPrompt: Boolean(v.systemPrompt),
          extraArgs: v.extraArgs,
          envKeys: Object.keys(v.env),
          guardrails: v.guardrails.map((g) => ({ name: g.name, path: g.path, bytes: g.content.length })),
          skills: v.skills.map((s) => ({ name: s.name, path: s.path, bytes: s.content.length })),
          mcps: v.mcps ?? "*",
        },
      ])
    ),
    guardrails: config.guardrails.map((g) => ({ name: g.name, path: g.path, bytes: g.content.length })),
    skills: config.skills.map((s) => ({ name: s.name, path: s.path, bytes: s.content.length })),
    mcps: config.mcps.map((m) => ({
      name: m.name,
      enabled: m.enabled,
      mode: m.mode,
      transport: m.transport,
      ...(m.url ? { url: m.url } : {}),
      ...(m.command ? { command: m.command, args: m.args } : {}),
      allowedTools: m.allowedTools,
      headerKeys: Object.keys(m.headers),
      envKeys: Object.keys(m.env),
      auth: {
        strategy: m.auth.strategy,
        ...(m.auth.envVar ? { envVar: m.auth.envVar } : {}),
        ...(m.auth.headerName ? { headerName: m.auth.headerName } : {}),
        ...(m.auth.ttlSec ? { ttlSec: m.auth.ttlSec } : {}),
        ...(m.auth.tokenUrl ? { tokenUrl: m.auth.tokenUrl } : {}),
        ...(m.auth.loginHint ? { loginHint: m.auth.loginHint } : {}),
      },
    })),
    rules: config.rules,
  };
}
