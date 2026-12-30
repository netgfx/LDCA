import {
  buildQuestionsResumePrompt,
  type AgentAdapter,
  type AgentId,
  type AuthMode,
  type McpServerConfig,
  type ResolvedAgentProfile,
  type TaskEnvelope,
  type TaskQuestionRecord,
} from "@ldca/contracts";
import {
  MEMORY_HELPER_PATH,
  buildMemoryHelperSource,
  buildMemoryInstruction,
} from "./memory.js";
import {
  QUESTION_HELPER_PATH,
  buildQuestionHelperSource,
  buildQuestionInstruction,
} from "./questions.js";
export {
  MEMORY_HELPER_PATH,
  buildMemoryHelperSource,
  buildMemoryInstruction,
} from "./memory.js";
export {
  QUESTION_HELPER_PATH,
  buildQuestionHelperSource,
  buildQuestionInstruction,
} from "./questions.js";

const RESERVED_ENV_KEYS = new Set([
  "LDCA_GATEWAY_URL",
  "LDCA_TASK_TOKEN",
  "LDCA_AGENT_MODE",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "LDCA_CODEX_AUTH_JSON",
  "LDCA_GEMINI_OAUTH_JSON",
  "LDCA_GEMINI_ACCOUNTS_JSON",
  "COPILOT_GITHUB_TOKEN",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
]);

export interface SessionFileSpec {
  path: string;
  content: string;
  mode?: number;
}

export interface AgentSessionPlan {
  adapter: AgentId;
  env: Record<string, string>;
  cliCommand: string[];
  stdinPrompt: string;
  /** Optional CLI flag (e.g. "-p") when a CLI requires the prompt as a flag argument rather than stdin. */
  promptArgFlag?: string;
  filesToWrite: SessionFileSpec[];
}

export function buildComposedSystemPrompt(
  profile?: ResolvedAgentProfile,
  opts?: { memoryInstruction?: string; questionInstruction?: string }
): string | undefined {
  const sections: string[] = [];

  if (profile?.systemPrompt?.trim()) {
    sections.push(profile.systemPrompt.trim());
  }
  if (profile && profile.guardrails.length > 0) {
    sections.push(
      [
        "## Guardrails",
        ...profile.guardrails.map((g) => `### ${g.name}\n${g.content.trim()}`),
      ].join("\n\n")
    );
  }
  // Place built-in instructions BEFORE skills so long skills cannot truncate them.
  if (opts?.memoryInstruction?.trim()) {
    sections.push(opts.memoryInstruction.trim());
  }
  if (opts?.questionInstruction?.trim()) {
    sections.push(opts.questionInstruction.trim());
  }
  if (profile && profile.skills.length > 0) {
    sections.push(
      [
        "## Skills",
        ...profile.skills.map((s) => `### ${s.name}\n${s.content.trim()}`),
      ].join("\n\n")
    );
  }

  return sections.length > 0 ? sections.join("\n\n") : undefined;
}

export function buildProfileEnv(mode: AgentId, profile?: ResolvedAgentProfile): Record<string, string> {
  const env: Record<string, string> = {};
  if (profile?.env) {
    for (const [k, v] of Object.entries(profile.env)) {
      if (!RESERVED_ENV_KEYS.has(k)) env[k] = v;
    }
  }
  env.LDCA_AGENT_MODE = mode;
  if (profile?.name) env.LDCA_AGENT_PROFILE = profile.name;
  if (profile?.model) env.LDCA_AGENT_MODEL = profile.model;
  if (profile?.thinkingEffort) env.LDCA_THINKING_EFFORT = profile.thinkingEffort;
  if (profile?.temperature !== undefined) env.LDCA_TEMPERATURE = String(profile.temperature);
  if (profile?.maxTokens !== undefined) env.LDCA_MAX_TOKENS = String(profile.maxTokens);
  if (profile?.maxTurns !== undefined) env.LDCA_MAX_TURNS = String(profile.maxTurns);
  return env;
}

function buildSanitizedMcpMap(
  mcps: McpServerConfig[],
  gatewayBaseUrl?: string
): Record<string, Record<string, unknown>> {
  const map: Record<string, Record<string, unknown>> = {};
  for (const m of mcps) {
    if (!m.enabled) continue;
    if (m.mode === "gateway" && gatewayBaseUrl) {
      map[m.name] = {
        type: "http",
        url: `${gatewayBaseUrl}/broker/mcp/${encodeURIComponent(m.name)}`,
      };
    } else if (m.transport === "stdio" && m.command) {
      map[m.name] = {
        command: m.command,
        args: m.args,
        ...(m.cwd ? { cwd: m.cwd } : {}),
        ...(Object.keys(m.env).length > 0 ? { env: m.env } : {}),
      };
    } else if (m.url) {
      map[m.name] = {
        type: m.transport,
        url: m.url,
      };
    }
  }
  return map;
}

/**
 * Phase 5 isolated per-run session plan generator (single source of truth for tests and container bootstrap).
 * - Isolates HOME / CLAUDE_CONFIG_DIR / CODEX_HOME under `/tmp/ldca-session` per container run.
 * - Feeds prompts via stdin (never positional argv, eliminating `--` injection and 128 KiB argv limits).
 * - Writes guardrails/skills into AGENTS.md (Codex), GEMINI.md (Gemini), or system prompt file (Claude).
 * - Never includes host secrets in filesToWrite or env.
 */
export function buildAgentSessionPlan(params: {
  task: TaskEnvelope;
  profile: ResolvedAgentProfile;
  mcps?: McpServerConfig[];
  authMode?: AuthMode;
  gatewayBaseUrl?: string;
  memory?: { count: number };
  questionsEnabled?: boolean;
  answeredQuestions?: readonly TaskQuestionRecord[];
}): AgentSessionPlan {
  const { task, profile } = params;
  const mcps = params.mcps ?? [];
  const authMode = params.authMode ?? task.authMode ?? "subscription";
  const gatewayBaseUrl = params.gatewayBaseUrl;
  const memoryEnabled = params.memory !== undefined && profile.adapter !== "demo-builder";
  const questionsEnabled =
    Boolean(params.questionsEnabled) && profile.adapter !== "demo-builder";
  const composed = buildComposedSystemPrompt(profile, {
    ...(memoryEnabled ? { memoryInstruction: buildMemoryInstruction(params.memory!.count) } : {}),
    ...(questionsEnabled ? { questionInstruction: buildQuestionInstruction() } : {}),
  });
  const resumeSuffix =
    params.answeredQuestions && params.answeredQuestions.length > 0
      ? buildQuestionsResumePrompt(params.answeredQuestions)
      : "";
  const effectivePrompt = resumeSuffix ? `${task.prompt}\n\n${resumeSuffix}` : task.prompt;
  const env: Record<string, string> = {
    ...buildProfileEnv(profile.adapter, profile),
    HOME: "/tmp/ldca-session/home",
  };
  const filesToWrite: SessionFileSpec[] = [];
  if (memoryEnabled) {
    filesToWrite.push({
      path: MEMORY_HELPER_PATH,
      content: buildMemoryHelperSource(),
      mode: 0o600,
    });
  }
  if (questionsEnabled) {
    filesToWrite.push({
      path: QUESTION_HELPER_PATH,
      content: buildQuestionHelperSource(),
      mode: 0o600,
    });
  }
  const mcpServers = buildSanitizedMcpMap(mcps, gatewayBaseUrl);

  if (profile.adapter === "demo-builder") {
    return {
      adapter: "demo-builder",
      env,
      cliCommand: ["node", "/bootstrap/agent-bootstrap.mjs"],
      stdinPrompt: effectivePrompt,
      filesToWrite,
    };
  }

  if (profile.adapter === "claude-code") {
    env.CLAUDE_CONFIG_DIR = "/tmp/ldca-session/claude";
    if (authMode === "gateway-proxy" && gatewayBaseUrl) {
      env.ANTHROPIC_BASE_URL = `${gatewayBaseUrl}/broker/llm/anthropic`;
    }
    const mcpPath = "/tmp/ldca-session/mcp.json";
    filesToWrite.push({
      path: mcpPath,
      content: JSON.stringify({ mcpServers }, null, 2) + "\n",
      mode: 0o600,
    });
    const cmd = [
      "claude",
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--no-session-persistence",
      "--permission-mode",
      "bypassPermissions",
      "--mcp-config",
      mcpPath,
      "--strict-mcp-config",
    ];
    if (profile.model) cmd.push("--model", profile.model);
    if (profile.thinkingEffort && profile.thinkingEffort !== "none") {
      cmd.push("--effort", profile.thinkingEffort);
    }
    if (profile.maxTurns) cmd.push("--max-turns", String(profile.maxTurns));
    if (composed) {
      const sysPath = "/tmp/ldca-session/system-prompt.md";
      filesToWrite.push({ path: sysPath, content: composed + "\n", mode: 0o600 });
      cmd.push("--append-system-prompt-file", sysPath);
    }
    if (profile.extraArgs.length) cmd.push(...profile.extraArgs);
    return { adapter: "claude-code", env, cliCommand: cmd, stdinPrompt: effectivePrompt, filesToWrite };
  }

  if (profile.adapter === "codex-cli") {
    if (profile.thinkingEffort === "max") {
      throw new Error(
        `Agent "${profile.name}" uses adapter "codex-cli" which does not support thinkingEffort="max" (use none, low, medium, or high).`
      );
    }
    env.CODEX_HOME = "/tmp/ldca-session/codex";
    const tomlLines: string[] = [];
    // Top-level keys MUST precede any [table] in TOML.
    // Container is the security boundary; allow shell tool access to the local relay & LDCA_TASK_TOKEN.
    if (memoryEnabled) {
      tomlLines.push(
        `sandbox_mode = "danger-full-access"`,
        `approval_policy = "never"`
      );
    }
    if (authMode === "gateway-proxy" && gatewayBaseUrl) {
      tomlLines.push(
        `model_provider = "ldca"`,
        `[model_providers.ldca]`,
        `name = "LDCA Broker"`,
        `base_url = "${gatewayBaseUrl}/broker/llm/openai"`,
        `env_key = "LDCA_TASK_TOKEN"`
      );
    }
    if (memoryEnabled) {
      tomlLines.push(
        `[shell_environment_policy]`,
        `inherit = "all"`,
        `ignore_default_excludes = true`
      );
    }
    for (const [name, def] of Object.entries(mcpServers)) {
      if (typeof def.command === "string") {
        tomlLines.push(`[mcp_servers.${JSON.stringify(name)}]`, `command = ${JSON.stringify(def.command)}`);
        if (Array.isArray(def.args)) {
          tomlLines.push(`args = ${JSON.stringify(def.args)}`);
        }
      }
    }
    filesToWrite.push({
      path: "/tmp/ldca-session/codex/config.toml",
      content: tomlLines.join("\n") + "\n",
      mode: 0o600,
    });
    if (composed) {
      filesToWrite.push({
        path: "/tmp/ldca-session/codex/AGENTS.md",
        content: composed + "\n",
        mode: 0o600,
      });
    }
    const cmd = ["codex", "exec", "--json"];
    if (profile.model) cmd.push("-m", profile.model);
    if (profile.thinkingEffort && profile.thinkingEffort !== "none") {
      cmd.push("-c", `model_reasoning_effort=${profile.thinkingEffort}`);
    }
    if (profile.extraArgs.length) cmd.push(...profile.extraArgs);
    cmd.push("-"); // read prompt from stdin
    return { adapter: "codex-cli", env, cliCommand: cmd, stdinPrompt: effectivePrompt, filesToWrite };
  }

  if (profile.adapter === "antigravity-cli") {
    filesToWrite.push({
      path: "/tmp/ldca-session/home/.gemini/config/mcp_config.json",
      content: JSON.stringify({ mcpServers }, null, 2) + "\n",
      mode: 0o600,
    });
    const agySettings =
      authMode === "gateway-proxy" ? { modelProvider: "gemini" } : {};
    filesToWrite.push({
      path: "/tmp/ldca-session/home/.gemini/antigravity-cli/settings.json",
      content: JSON.stringify(agySettings, null, 2) + "\n",
      mode: 0o600,
    });
    if (composed) {
      filesToWrite.push({
        path: "/tmp/ldca-session/home/.gemini/GEMINI.md",
        content: composed + "\n",
        mode: 0o600,
      });
    }
    const cmd = [
      "agy",
      "-p",
      "--output-format",
      "stream-json",
      "--dangerously-skip-permissions",
    ];
    if (profile.model) cmd.push("--model", profile.model);
    if (profile.thinkingEffort && profile.thinkingEffort !== "none") {
      cmd.push("--effort", profile.thinkingEffort);
    }
    if (profile.extraArgs.length) cmd.push(...profile.extraArgs);
    return { adapter: "antigravity-cli", env, cliCommand: cmd, stdinPrompt: effectivePrompt, filesToWrite };
  }

  if (profile.adapter === "copilot-cli") {
    filesToWrite.push({
      path: "/tmp/ldca-session/home/.copilot/mcp-config.json",
      content: JSON.stringify({ mcpServers }, null, 2) + "\n",
      mode: 0o600,
    });
    if (composed) {
      filesToWrite.push({
        path: "/tmp/ldca-session/home/.copilot/instructions.md",
        content: composed + "\n",
        mode: 0o600,
      });
    }
    const cmd = ["copilot", "--yolo", "--output-format", "json"];
    if (profile.model) cmd.push("--model", profile.model);
    if (profile.extraArgs.length) cmd.push(...profile.extraArgs);
    const fullPrompt = composed ? `${composed}\n\n[TASK]\n${effectivePrompt}` : effectivePrompt;
    return {
      adapter: "copilot-cli",
      env,
      cliCommand: cmd,
      promptArgFlag: "-p",
      stdinPrompt: fullPrompt,
      filesToWrite,
    };
  }

  if (profile.adapter === "openai-compatible") {
    if (gatewayBaseUrl) {
      env.LDCA_LLM_BASE_URL = `${gatewayBaseUrl}/broker/llm/openai`;
    }
    if (profile.model) {
      env.LDCA_LLM_MODEL = profile.model;
    }
    if (composed) {
      filesToWrite.push({
        path: "/tmp/ldca-session/system-prompt.md",
        content: composed + "\n",
        mode: 0o600,
      });
    }
    return {
      adapter: "openai-compatible",
      env,
      cliCommand: ["node", "/bootstrap/agent-bootstrap.mjs"],
      stdinPrompt: effectivePrompt,
      filesToWrite,
    };
  }

  // gemini-cli
  filesToWrite.push({
    path: "/tmp/ldca-session/home/.gemini/settings.json",
    content: JSON.stringify({ mcpServers }, null, 2) + "\n",
    mode: 0o600,
  });
  if (composed) {
    filesToWrite.push({
      path: "/tmp/ldca-session/home/.gemini/GEMINI.md",
      content: composed + "\n",
      mode: 0o600,
    });
  }
  const cmd = ["gemini", "--output-format", "stream-json"];
  if (memoryEnabled) {
    const hasApprovalFlag = profile.extraArgs.some(
      (a) => a === "--approval-mode" || a === "-y" || a === "--yolo"
    );
    if (!hasApprovalFlag) {
      cmd.push("--approval-mode", "yolo");
    }
  }
  if (profile.model) cmd.push("-m", profile.model);
  if (profile.extraArgs.length) cmd.push(...profile.extraArgs);
  return { adapter: "gemini-cli", env, cliCommand: cmd, stdinPrompt: effectivePrompt, filesToWrite };
}

/**
 * Pluggable agent CLI registry.
 */
const ADAPTERS: Record<AgentId, AgentAdapter> = {
  "demo-builder": {
    id: "demo-builder",
    description: "Deterministic local JS builder inside Podman (no LLM API key required).",
    requiresApiKey: false,
    buildContainerEnv: (_task, profile) => buildProfileEnv("demo-builder", profile),
    buildCliCommand: () => ["node", "/bootstrap/agent-bootstrap.mjs"],
  },
  "claude-code": {
    id: "claude-code",
    description: "Anthropic Claude Code CLI in headless print/stream-json mode.",
    requiresApiKey: true,
    buildContainerEnv: (_task, profile) => buildProfileEnv("claude-code", profile),
    buildCliCommand: (task: TaskEnvelope, profile?: ResolvedAgentProfile) => {
      const cmd = ["claude", "-p", task.prompt, "--output-format", "stream-json", "--verbose"];
      if (profile?.model) cmd.push("--model", profile.model);
      if (profile?.thinkingEffort && profile.thinkingEffort !== "none") {
        cmd.push("--effort", profile.thinkingEffort);
      }
      if (profile?.maxTurns) cmd.push("--max-turns", String(profile.maxTurns));
      const composed = buildComposedSystemPrompt(profile);
      if (composed) cmd.push("--append-system-prompt", composed);
      if (profile?.extraArgs?.length) cmd.push(...profile.extraArgs);
      return cmd;
    },
  },
  "gemini-cli": {
    id: "gemini-cli",
    description: "Google Gemini CLI in headless prompt/stream-json mode.",
    requiresApiKey: true,
    buildContainerEnv: (_task, profile) => buildProfileEnv("gemini-cli", profile),
    buildCliCommand: (task: TaskEnvelope, profile?: ResolvedAgentProfile) => {
      const composed = buildComposedSystemPrompt(profile);
      const effectivePrompt = composed
        ? `[SYSTEM INSTRUCTIONS & GUARDRAILS]\n${composed}\n\n[TASK]\n${task.prompt}`
        : task.prompt;
      const cmd = ["gemini", "-p", effectivePrompt, "--output-format", "stream-json"];
      if (profile?.model) cmd.push("-m", profile.model);
      if (profile?.extraArgs?.length) cmd.push(...profile.extraArgs);
      return cmd;
    },
  },
  "codex-cli": {
    id: "codex-cli",
    description: "OpenAI Codex CLI in headless exec/json mode.",
    requiresApiKey: true,
    buildContainerEnv: (_task, profile) => buildProfileEnv("codex-cli", profile),
    buildCliCommand: (task: TaskEnvelope, profile?: ResolvedAgentProfile) => {
      if (profile?.thinkingEffort === "max") {
        throw new Error(
          `Agent "${profile.name}" uses adapter "codex-cli" which does not support thinkingEffort="max" (use none, low, medium, or high).`
        );
      }
      const composed = buildComposedSystemPrompt(profile);
      const effectivePrompt = composed
        ? `[SYSTEM INSTRUCTIONS & GUARDRAILS]\n${composed}\n\n[TASK]\n${task.prompt}`
        : task.prompt;
      const cmd = ["codex", "exec", "--json"];
      if (profile?.model) cmd.push("-m", profile.model);
      if (profile?.thinkingEffort && profile.thinkingEffort !== "none") {
        cmd.push("-c", `model_reasoning_effort=${profile.thinkingEffort}`);
      }
      if (profile?.extraArgs?.length) cmd.push(...profile.extraArgs);
      cmd.push(effectivePrompt);
      return cmd;
    },
  },
  "antigravity-cli": {
    id: "antigravity-cli",
    description: "Google Antigravity CLI (`agy`) in headless print/stream-json mode.",
    requiresApiKey: true,
    buildContainerEnv: (_task, profile) => buildProfileEnv("antigravity-cli", profile),
    buildCliCommand: (task: TaskEnvelope, profile?: ResolvedAgentProfile) => {
      const composed = buildComposedSystemPrompt(profile);
      const effectivePrompt = composed
        ? `[SYSTEM INSTRUCTIONS & GUARDRAILS]\n${composed}\n\n[TASK]\n${task.prompt}`
        : task.prompt;
      const cmd = [
        "agy",
        "-p",
        effectivePrompt,
        "--output-format",
        "stream-json",
        "--dangerously-skip-permissions",
      ];
      if (profile?.model) cmd.push("--model", profile.model);
      if (profile?.thinkingEffort && profile.thinkingEffort !== "none") {
        cmd.push("--effort", profile.thinkingEffort);
      }
      if (profile?.extraArgs?.length) cmd.push(...profile.extraArgs);
      return cmd;
    },
  },
  "copilot-cli": {
    id: "copilot-cli",
    description: "GitHub Copilot CLI (`@github/copilot`) in non-interactive JSON mode (fine-grained PAT / OAuth token).",
    requiresApiKey: true,
    buildContainerEnv: (_task, profile) => buildProfileEnv("copilot-cli", profile),
    buildCliCommand: (task: TaskEnvelope, profile?: ResolvedAgentProfile) => {
      const composed = buildComposedSystemPrompt(profile);
      const effectivePrompt = composed
        ? `[SYSTEM INSTRUCTIONS & GUARDRAILS]\n${composed}\n\n[TASK]\n${task.prompt}`
        : task.prompt;
      const cmd = ["copilot", "--yolo", "--output-format", "json"];
      if (profile?.model) cmd.push("--model", profile.model);
      if (profile?.extraArgs?.length) cmd.push(...profile.extraArgs);
      cmd.push("-p", effectivePrompt);
      return cmd;
    },
  },
  "openai-compatible": {
    id: "openai-compatible",
    description: "Built-in tool-calling agent loop against any OpenAI-compatible API (Ollama, vLLM, LM Studio, OpenRouter, Groq, etc.) via host broker proxy.",
    requiresApiKey: false,
    buildContainerEnv: (_task, profile) => buildProfileEnv("openai-compatible", profile),
    buildCliCommand: () => ["node", "/bootstrap/agent-bootstrap.mjs"],
  },
};

export function getAgentAdapter(id: AgentId): AgentAdapter {
  return ADAPTERS[id];
}

export function listAgentAdapters(): AgentAdapter[] {
  return Object.values(ADAPTERS);
}
