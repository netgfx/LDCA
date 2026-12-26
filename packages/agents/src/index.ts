import type { AgentAdapter, AgentId, ResolvedAgentProfile, TaskEnvelope } from "@ldca/contracts";

const RESERVED_ENV_KEYS = new Set(["LDCA_GATEWAY_URL", "LDCA_TASK_TOKEN", "LDCA_AGENT_MODE"]);

export function buildComposedSystemPrompt(profile?: ResolvedAgentProfile): string | undefined {
  if (!profile) return undefined;
  const sections: string[] = [];

  if (profile.systemPrompt?.trim()) {
    sections.push(profile.systemPrompt.trim());
  }
  if (profile.guardrails.length > 0) {
    sections.push(
      [
        "## Guardrails",
        ...profile.guardrails.map((g) => `### ${g.name}\n${g.content.trim()}`),
      ].join("\n\n")
    );
  }
  if (profile.skills.length > 0) {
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

/**
 * Pluggable agent CLI registry.
 * - `demo-builder` runs deterministically inside Podman with zero API keys ($0 local E2E).
 * - `claude-code`, `gemini-cli`, and `codex-cli` map unified factory config
 *   (model, thinkingEffort, maxTurns, composed system prompt + guardrails/skills, extraArgs)
 *   into headless CLI argument arrays (never shell-interpolated).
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
      // Never silently drop system prompt, guardrails, or skills (B10).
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
      // Never silently drop system prompt, guardrails, or skills (B10).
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
};

export function getAgentAdapter(id: AgentId): AgentAdapter {
  return ADAPTERS[id];
}

export function listAgentAdapters(): AgentAdapter[] {
  return Object.values(ADAPTERS);
}
