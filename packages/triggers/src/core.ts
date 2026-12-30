import {
  AgentIdSchema,
  DEFAULT_LABEL_PRIORITIES,
  PRIORITY_MAX,
  PRIORITY_MIN,
  SandboxConfigSchema,
  TaskEnvelopeSchema,
  type FactoryDefaults,
  type McpServerConfig,
  type RawTriggerEvent,
  type ResolvedAgentProfile,
  type ResolvedFactoryConfig,
  type TaskEnvelope,
  type TriggerRule,
} from "@ldca/contracts";

/**
 * Pure, runtime-agnostic trigger matching and config helpers.
 * ZERO Node built-in imports — bundles cleanly for Cloudflare Workers / Dynamic Workers.
 */

/** Compute lowercase SHA-256 hex digest using standard Web Crypto (Node 22+ and Workers). */
export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Read dot-notation fields safely (zero eval() or dynamic code execution). */
export function getByPath(obj: Record<string, unknown>, dotPath: string): unknown {
  return dotPath.split(".").reduce<unknown>((acc, key) => {
    if (acc && typeof acc === "object" && key in (acc as Record<string, unknown>)) {
      return (acc as Record<string, unknown>)[key];
    }
    return undefined;
  }, obj);
}

function extractLabelText(item: unknown): string {
  if (typeof item === "string") return item;
  if (item && typeof item === "object") {
    const obj = item as Record<string, unknown>;
    if (typeof obj.name === "string") return obj.name;
    if (typeof obj.title === "string") return obj.title;
  }
  return String(item ?? "");
}

/** Declarative rule matcher — zero eval(). */
export function matchesCriteria(
  payload: Record<string, unknown>,
  match: Record<string, unknown>
): { ok: boolean; reason: string } {
  for (const [field, expected] of Object.entries(match)) {
    const actual = getByPath(payload, field);
    if (expected && typeof expected === "object" && !Array.isArray(expected)) {
      const cond = expected as Record<string, unknown>;
      if ("in" in cond && Array.isArray(cond.in) && !cond.in.includes(actual)) {
        return {
          ok: false,
          reason: `field "${field}" value ${JSON.stringify(actual)} not in ${JSON.stringify(cond.in)}`,
        };
      }
      if ("has" in cond && typeof cond.has === "string") {
        const needle = cond.has.trim().toLowerCase();
        const found = Array.isArray(actual)
          ? actual.some((item) => extractLabelText(item).trim().toLowerCase() === needle)
          : extractLabelText(actual).trim().toLowerCase() === needle;
        if (!found) {
          return {
            ok: false,
            reason: `field "${field}" does not include "${cond.has}"`,
          };
        }
      }
      if ("contains" in cond && typeof cond.contains === "string") {
        const hay = Array.isArray(actual)
          ? actual.map(extractLabelText).join(" ")
          : extractLabelText(actual);
        if (!hay.toLowerCase().includes(cond.contains.toLowerCase())) {
          return {
            ok: false,
            reason: `field "${field}" does not contain "${cond.contains}"`,
          };
        }
      }
    } else if (actual !== expected) {
      return {
        ok: false,
        reason: `field "${field}" expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
      };
    }
  }
  return { ok: true, reason: "matched" };
}

/** Safe {{dot.path}} template rendering (zero eval()). */
export function renderPromptTemplate(
  template: string,
  payload: Record<string, unknown>
): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key: string) => {
    const val = getByPath(payload, key);
    if (val === null || val === undefined) return "";
    return typeof val === "string" || typeof val === "number" || typeof val === "boolean"
      ? String(val)
      : JSON.stringify(val);
  });
}

/** Extract normalized lowercase labels from GitHub, GitLab, or inbox task payloads. */
export function extractEventLabels(payload: Record<string, unknown>): string[] {
  const found = new Set<string>();
  const add = (val: unknown) => {
    if (typeof val === "string" && val.trim()) {
      found.add(val.trim().toLowerCase());
    } else if (val && typeof val === "object") {
      const obj = val as Record<string, unknown>;
      if (typeof obj.name === "string" && obj.name.trim()) found.add(obj.name.trim().toLowerCase());
      if (typeof obj.title === "string" && obj.title.trim()) found.add(obj.title.trim().toLowerCase());
    }
  };

  if (Array.isArray(payload.labels)) payload.labels.forEach(add);
  if (payload.label !== undefined) add(payload.label);
  const issue = payload.issue;
  if (issue && typeof issue === "object" && !Array.isArray(issue)) {
    const ghLabels = (issue as Record<string, unknown>).labels;
    if (Array.isArray(ghLabels)) ghLabels.forEach(add);
  }
  const objAttrs = payload.object_attributes;
  if (objAttrs && typeof objAttrs === "object" && !Array.isArray(objAttrs)) {
    const glLabels = (objAttrs as Record<string, unknown>).labels;
    if (Array.isArray(glLabels)) glLabels.forEach(add);
  }
  return [...found];
}

/**
 * Resolve numeric priority (0 highest, 9 lowest) from rule/default priority
 * and matched labels using built-in < daemon < workspace overrides.
 */
export function resolveEventPriority(
  basePriority: number,
  labels: string[],
  workspaceOverrides?: Record<string, number>,
  daemonOverrides?: Record<string, number>
): number {
  const table: Record<string, number> = { ...DEFAULT_LABEL_PRIORITIES };
  for (const map of [daemonOverrides, workspaceOverrides]) {
    if (!map) continue;
    for (const [k, v] of Object.entries(map)) {
      table[k.trim().toLowerCase()] = v;
    }
  }
  let best = basePriority;
  for (const label of labels) {
    const mapped = table[label];
    if (mapped !== undefined && mapped < best) {
      best = mapped;
    }
  }
  return Math.max(PRIORITY_MIN, Math.min(PRIORITY_MAX, Math.round(best)));
}

export function clampSandboxOverrides(
  base: Record<string, unknown>,
  override: Record<string, unknown> | undefined
) {
  const parsedBase = SandboxConfigSchema.parse(base);
  if (!override) return parsedBase;
  const allowlistOverride = Array.isArray(override.egressAllowlist)
    ? override.egressAllowlist
        .filter((h): h is string => typeof h === "string")
        .filter((h) => parsedBase.egressAllowlist.includes(h))
    : parsedBase.egressAllowlist;
  return SandboxConfigSchema.parse({
    runtime: parsedBase.runtime,
    cpus:
      typeof override.cpus === "number" && override.cpus > 0
        ? Math.min(override.cpus, parsedBase.cpus)
        : parsedBase.cpus,
    memoryMb:
      typeof override.memoryMb === "number" && override.memoryMb >= 128
        ? Math.min(Math.round(override.memoryMb), parsedBase.memoryMb)
        : parsedBase.memoryMb,
    pidsLimit:
      typeof override.pidsLimit === "number" && override.pidsLimit >= 32
        ? Math.min(Math.round(override.pidsLimit), parsedBase.pidsLimit)
        : parsedBase.pidsLimit,
    timeoutSec:
      typeof override.timeoutSec === "number" && override.timeoutSec >= 10
        ? Math.min(Math.round(override.timeoutSec), parsedBase.timeoutSec)
        : parsedBase.timeoutSec,
    egressAllowlist: allowlistOverride,
  });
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
      `Unknown agent "${agentNameOrId}". Define it under "agents:" or use one of: demo-builder, claude-code, gemini-cli, codex-cli, antigravity-cli`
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

export interface MatchedRuleCandidate {
  rule: TriggerRule;
  dedupeKey: string;
  cooldownMs: number;
  envelope: TaskEnvelope;
}

/** Pure rule matcher producing a validated TaskEnvelope + dedupeKey without mutating any store. */
export function buildEnvelopeForRule(params: {
  event: RawTriggerEvent;
  rule: TriggerRule;
  dedupeKey: string;
  nowMs: number;
  defaults?: FactoryDefaults;
  workspaceLabelPriorities?: Record<string, number>;
  daemonLabelPriorities?: Record<string, number>;
}): TaskEnvelope {
  const { event, rule, dedupeKey, nowMs, defaults, workspaceLabelPriorities, daemonLabelPriorities } = params;
  const trustedSource = event.source === "fs:inbox" || event.source === "cli:manual";

  const requestedAgent =
    trustedSource && typeof event.payload.agent === "string" && event.payload.agent.trim()
      ? event.payload.agent.trim()
      : undefined;
  const agentAllowed =
    requestedAgent && (!rule.allowedAgents || rule.allowedAgents.includes(requestedAgent));
  const effectiveAgent = agentAllowed
    ? requestedAgent
    : rule.defaultAgent ?? defaults?.agent ?? "demo-builder";

  const title =
    typeof event.payload.title === "string" && event.payload.title.trim()
      ? event.payload.title.trim()
      : typeof getByPath(event.payload, "issue.title") === "string"
        ? String(getByPath(event.payload, "issue.title")).trim()
        : typeof getByPath(event.payload, "object_attributes.title") === "string"
          ? String(getByPath(event.payload, "object_attributes.title")).trim()
          : `Task from ${event.source}`;

  const prompt = rule.promptTemplate
    ? renderPromptTemplate(rule.promptTemplate, event.payload).trim() || `Handle event ${event.id}`
    : typeof event.payload.prompt === "string" && event.payload.prompt.trim()
      ? event.payload.prompt.trim()
      : `Handle event ${event.id}`;

  const payloadSandbox =
    trustedSource &&
    event.payload.sandbox &&
    typeof event.payload.sandbox === "object" &&
    !Array.isArray(event.payload.sandbox)
      ? (event.payload.sandbox as Record<string, unknown>)
      : undefined;
  const payloadVerify =
    trustedSource &&
    event.payload.verify &&
    typeof event.payload.verify === "object" &&
    !Array.isArray(event.payload.verify)
      ? (event.payload.verify as Record<string, unknown>)
      : undefined;

  const baseSandbox = (defaults?.sandbox ?? {}) as Record<string, unknown>;
  const mergedSandbox = clampSandboxOverrides(baseSandbox, payloadSandbox);
  const mergedVerify = defaults?.verify
    ? { ...defaults.verify, ...(payloadVerify ?? {}) }
    : payloadVerify;

  const approvalRequired = rule.approvalRequired || event.payload.approvalRequired === true;
  const labels = extractEventLabels(event.payload);
  const priority = resolveEventPriority(
    rule.priority ?? defaults?.priority ?? 5,
    labels,
    workspaceLabelPriorities,
    daemonLabelPriorities
  );

  // Capture GitHub/GitLab issue origin metadata so agent questions can reply & mention the creator.
  let issueOrigin: Record<string, unknown> | undefined;
  if (event.source === "webhook:github") {
    const repoFull = getByPath(event.payload, "repository.full_name");
    const issueNum = getByPath(event.payload, "issue.number");
    if (typeof repoFull === "string" && typeof issueNum === "number" && Number.isInteger(issueNum) && issueNum > 0) {
      const creatorLogin = getByPath(event.payload, "issue.user.login");
      const issueUrl = getByPath(event.payload, "issue.html_url");
      issueOrigin = {
        provider: "github",
        repoOrProject: repoFull,
        issueNumber: issueNum,
        ...(typeof creatorLogin === "string" && creatorLogin.trim() ? { creatorLogin: creatorLogin.trim() } : {}),
        ...(typeof issueUrl === "string" && issueUrl.trim() ? { issueUrl: issueUrl.trim() } : {}),
      };
    }
  } else if (event.source === "webhook:gitlab") {
    const projectId = getByPath(event.payload, "project.id");
    const pathNs = getByPath(event.payload, "project.path_with_namespace");
    const issueIid = getByPath(event.payload, "object_attributes.iid");
    const repoOrProject =
      typeof pathNs === "string" && pathNs.trim()
        ? pathNs.trim()
        : typeof projectId === "number" || typeof projectId === "string"
          ? String(projectId)
          : "";
    if (repoOrProject && typeof issueIid === "number" && Number.isInteger(issueIid) && issueIid > 0) {
      const creatorLogin = getByPath(event.payload, "user.username");
      const issueUrl = getByPath(event.payload, "object_attributes.url");
      let gitlabBaseUrl: string | undefined;
      if (typeof issueUrl === "string") {
        try {
          gitlabBaseUrl = new URL(issueUrl).origin;
        } catch {
          gitlabBaseUrl = undefined;
        }
      }
      issueOrigin = {
        provider: "gitlab",
        repoOrProject,
        issueNumber: issueIid,
        ...(typeof creatorLogin === "string" && creatorLogin.trim() ? { creatorLogin: creatorLogin.trim() } : {}),
        ...(typeof issueUrl === "string" && issueUrl.trim() ? { issueUrl: issueUrl.trim() } : {}),
        ...(gitlabBaseUrl ? { gitlabBaseUrl } : {}),
      };
    }
  }

  const idempotencyKey = rule.cooldownMs > 0 ? `${dedupeKey}:${nowMs}` : dedupeKey;

  return TaskEnvelopeSchema.parse({
    id: `task_${nowMs.toString(36)}_${globalThis.crypto.randomUUID().slice(0, 6)}`,
    idempotencyKey,
    title,
    prompt,
    trigger: { source: event.source, ruleId: rule.id },
    agent: effectiveAgent,
    authMode: defaults?.authMode ?? "subscription",
    approvalRequired,
    priority,
    createdAt: new Date(nowMs).toISOString(),
    verify: mergedVerify ?? undefined,
    sandbox: mergedSandbox,
    metadata: {
      eventId: event.id,
      ...(labels.length > 0 ? { labels } : {}),
      ...(issueOrigin ? { issueOrigin } : {}),
    },
  });
}

export function matchTriggerRules(params: {
  rules: TriggerRule[];
  event: RawTriggerEvent;
}): { ok: true; rule: TriggerRule; dedupeRaw: string } | { ok: false; reason: string } {
  const candidates = params.rules.filter((r) => r.enabled && r.source === params.event.source);
  if (candidates.length === 0) {
    return { ok: false, reason: `no enabled rule for source "${params.event.source}"` };
  }
  let lastFailure = "no criteria matched";
  for (const rule of candidates) {
    const res = matchesCriteria(params.event.payload, rule.match);
    if (!res.ok) {
      lastFailure = `rule "${rule.id}": ${res.reason}`;
      continue;
    }
    const dedupeRaw =
      (rule.dedupeField ? String(getByPath(params.event.payload, rule.dedupeField) ?? "") : "") ||
      params.event.dedupeSeed ||
      JSON.stringify(params.event.payload);
    return { ok: true, rule, dedupeRaw };
  }
  return { ok: false, reason: lastFailure };
}
