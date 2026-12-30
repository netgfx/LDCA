import type { AuthSessionMeta } from "./api.js";

export type HarnessAdapterId =
  | "demo-builder"
  | "claude-code"
  | "codex-cli"
  | "gemini-cli"
  | "copilot-cli"
  | "antigravity-cli"
  | "openai-compatible";

export type AuthModeId = "subscription" | "gateway-proxy";

export const ALL_HARNESS_AUTH_ADAPTERS: HarnessAdapterId[] = [
  "claude-code",
  "codex-cli",
  "gemini-cli",
  "copilot-cli",
  "antigravity-cli",
  "openai-compatible",
];

export interface AgentAuthSpec {
  adapter: HarnessAdapterId;
  modeLabel: string;
  supportedInContainer: "plan" | "apikey-only" | "proxy-only" | "none";
  /** Vault keys checked in order by resolveAdapterCredentials (scoped to workspaceId). */
  vaultKeys: string[];
  /** Primary vault key written by VaultTokenModal and CLI login. */
  primaryVaultKey: string;
  /** Optional secondary vault key (e.g. Gemini google_accounts.json). */
  optionalVaultKey?: string;
  /** Prerequisite host CLI login/export command before saving into the vault. */
  setupCommand?: string;
  /** Exact pnpm ldca auth login command to save or re-save the credential. */
  loginCommand: string;
  /** Exact pnpm ldca auth logout command to remove a revoked or stale credential. */
  logoutCommand: string;
  /** Whether pasting the token/key/JSON directly in VaultTokenModal is supported. */
  canPasteInUi: boolean;
  pasteHint?: string;
  /** Default image alias in daemon.yaml runtime.images. */
  imageAlias: string;
  /** Optional host environment variable fallback when vault entry is absent. */
  hostEnvFallback?: string;
  /** Concise honest caveat or requirement. */
  note: string;
}

export type AgentAuthStatus =
  | { kind: "not_required" }
  | {
      kind: "configured";
      matchedKey: string;
      expiresAt: string | null;
      expiresSoon: boolean;
    }
  | {
      kind: "expired";
      matchedKey: string;
      expiresAt: string;
    }
  | { kind: "missing" }
  | { kind: "unsupported_subscription" };

const EXPIRING_SOON_MS = 48 * 60 * 60 * 1000;

export function getAgentAuthSpec(
  adapterRaw: string,
  profileName: string,
  authMode: AuthModeId,
  workspaceSlug: string
): AgentAuthSpec | null {
  const ws = workspaceSlug.trim() || "<workspace-slug>";
  const prof = profileName.trim() || adapterRaw;
  const adapter = adapterRaw as HarnessAdapterId;

  if (adapter === "demo-builder") return null;

  if (adapter === "claude-code") {
    if (authMode === "subscription") {
      return {
        adapter,
        modeLabel: "Own plan (OAuth token)",
        supportedInContainer: "plan",
        vaultKeys: [`subscription:${prof}`, "subscription:claude-code"],
        primaryVaultKey: "subscription:claude-code",
        setupCommand: "claude setup-token",
        loginCommand: `pnpm ldca auth login subscription:claude-code --workspace ${ws}`,
        logoutCommand: `pnpm ldca auth logout subscription:claude-code --workspace ${ws}`,
        canPasteInUi: true,
        pasteHint: "Paste the OAuth token printed by `claude setup-token`.",
        imageAlias: "claude-code",
        hostEnvFallback: "CLAUDE_CODE_OAUTH_TOKEN",
        note: "LDCA never mounts ~/.claude into containers. Verify provider terms for unattended automation.",
      };
    }
    return {
      adapter,
      modeLabel: "Host API proxy (ANTHROPIC_API_KEY)",
      supportedInContainer: "proxy-only",
      vaultKeys: [`apikey:${prof}`, "apikey:claude-code"],
      primaryVaultKey: "apikey:claude-code",
      loginCommand: `pnpm ldca auth login apikey:claude-code --workspace ${ws}`,
      logoutCommand: `pnpm ldca auth logout apikey:claude-code --workspace ${ws}`,
      canPasteInUi: true,
      pasteHint: "Paste your Anthropic API key (kept strictly on the host proxy).",
      imageAlias: "claude-code",
      hostEnvFallback: "ANTHROPIC_API_KEY",
      note: "Raw API key stays on the host broker proxy (/broker/llm/anthropic/*) and never enters the container.",
    };
  }

  if (adapter === "codex-cli") {
    if (authMode === "subscription") {
      return {
        adapter,
        modeLabel: "ChatGPT plan (auth.json)",
        supportedInContainer: "plan",
        vaultKeys: [`subscription:${prof}`, "subscription:codex-cli"],
        primaryVaultKey: "subscription:codex-cli",
        setupCommand: "codex login --device-auth",
        loginCommand: `pnpm ldca auth login subscription:codex-cli --workspace ${ws} --from-file ~/.codex/auth.json`,
        logoutCommand: `pnpm ldca auth logout subscription:codex-cli --workspace ${ws}`,
        canPasteInUi: true,
        pasteHint: "Or paste the full JSON contents of ~/.codex/auth.json (never logged or returned).",
        imageAlias: "codex-cli",
        note: "Run `codex login` (browser) or `codex login --device-auth` (headless), then import auth.json.",
      };
    }
    return {
      adapter,
      modeLabel: "Host API proxy (OPENAI_API_KEY)",
      supportedInContainer: "proxy-only",
      vaultKeys: [`apikey:${prof}`, "apikey:codex-cli", "apikey:openai-compatible"],
      primaryVaultKey: `apikey:${prof}`,
      loginCommand: `pnpm ldca auth login apikey:${prof} --workspace ${ws}`,
      logoutCommand: `pnpm ldca auth logout apikey:${prof} --workspace ${ws}`,
      canPasteInUi: true,
      pasteHint: "Paste your OpenAI or compatible API key (kept strictly on the host proxy).",
      imageAlias: "codex-cli",
      hostEnvFallback: "OPENAI_API_KEY",
      note: "Raw API key stays on the host broker proxy (/broker/llm/openai/*). Optional custom Base URL supported.",
    };
  }

  if (adapter === "gemini-cli") {
    if (authMode === "subscription") {
      return {
        adapter,
        modeLabel: "Google plan (oauth_creds.json)",
        supportedInContainer: "plan",
        vaultKeys: [`subscription:${prof}`, "subscription:gemini-cli"],
        primaryVaultKey: "subscription:gemini-cli",
        optionalVaultKey: "subscription:gemini-cli:accounts",
        setupCommand: "gemini",
        loginCommand: `pnpm ldca auth login subscription:gemini-cli --workspace ${ws} --from-file ~/.gemini/oauth_creds.json`,
        logoutCommand: `pnpm ldca auth logout subscription:gemini-cli --workspace ${ws}`,
        canPasteInUi: true,
        pasteHint: "Or paste the full JSON contents of ~/.gemini/oauth_creds.json.",
        imageAlias: "gemini-cli",
        note: "Optional: import ~/.gemini/google_accounts.json under subscription:gemini-cli:accounts.",
      };
    }
    return {
      adapter,
      modeLabel: "API key (GEMINI_API_KEY)",
      supportedInContainer: "apikey-only",
      vaultKeys: [`apikey:${prof}`, "apikey:gemini-cli"],
      primaryVaultKey: "apikey:gemini-cli",
      loginCommand: `pnpm ldca auth login apikey:gemini-cli --workspace ${ws}`,
      logoutCommand: `pnpm ldca auth logout apikey:gemini-cli --workspace ${ws}`,
      canPasteInUi: true,
      pasteHint: "Paste your Gemini API key (AIza...).",
      imageAlias: "gemini-cli",
      hostEnvFallback: "GEMINI_API_KEY",
      note: "Or set GEMINI_API_KEY / GOOGLE_API_KEY in the host environment before starting the daemon.",
    };
  }

  if (adapter === "copilot-cli") {
    return {
      adapter,
      modeLabel: "GitHub plan (fine-grained PAT / OAuth)",
      supportedInContainer: "plan",
      vaultKeys: [`subscription:${prof}`, "subscription:copilot-cli"],
      primaryVaultKey: "subscription:copilot-cli",
      setupCommand: "gh auth token",
      loginCommand: `pnpm ldca auth login subscription:copilot-cli --workspace ${ws}`,
      logoutCommand: `pnpm ldca auth logout subscription:copilot-cli --workspace ${ws}`,
      canPasteInUi: true,
      pasteHint: "Paste a fine-grained github_pat_... (Copilot Requests permission) or `gh auth token` output.",
      imageAlias: "copilot-cli",
      hostEnvFallback: "COPILOT_GITHUB_TOKEN",
      note: "Classic ghp_ PATs are rejected by GitHub Copilot CLI — use github_pat_... or `gh auth token`.",
    };
  }

  if (adapter === "antigravity-cli") {
    return {
      adapter,
      modeLabel: "API key required in containers",
      supportedInContainer: authMode === "subscription" ? "apikey-only" : "apikey-only",
      vaultKeys: [`apikey:${prof}`, "apikey:antigravity-cli"],
      primaryVaultKey: "apikey:antigravity-cli",
      loginCommand: `pnpm ldca auth login apikey:antigravity-cli --workspace ${ws}`,
      logoutCommand: `pnpm ldca auth logout apikey:antigravity-cli --workspace ${ws}`,
      canPasteInUi: true,
      pasteHint: "Paste your Gemini API key (AIza...).",
      imageAlias: "antigravity-cli",
      hostEnvFallback: "GEMINI_API_KEY",
      note: 'Browser OAuth lives in the host OS keyring (unavailable in minimal containers). Use authMode: "gateway-proxy" + GEMINI_API_KEY.',
    };
  }

  if (adapter === "openai-compatible") {
    return {
      adapter,
      modeLabel: "Host proxy (no key in container)",
      supportedInContainer: "proxy-only",
      vaultKeys: [`apikey:${prof}`, "apikey:openai-compatible"],
      primaryVaultKey: `apikey:${prof}`,
      loginCommand: `pnpm ldca auth login apikey:${prof} --workspace ${ws}`,
      logoutCommand: `pnpm ldca auth logout apikey:${prof} --workspace ${ws}`,
      canPasteInUi: true,
      pasteHint: "Paste your OpenRouter / vLLM / Groq / OpenAI-compatible API key (omit for loopback Ollama/LM Studio).",
      imageAlias: "default",
      hostEnvFallback: "OPENAI_API_KEY",
      note: "Loopback Ollama/LM Studio URLs can omit the key. Custom Base URL host must be in daemon.yaml grants.egressAllowlist.",
    };
  }

  return null;
}

export function resolveAgentAuthStatus(
  spec: AgentAuthSpec | null,
  sessions: AuthSessionMeta[],
  workspaceId: string | undefined,
  authMode: AuthModeId,
  nowMs = Date.now()
): AgentAuthStatus {
  if (!spec) return { kind: "not_required" };

  if (spec.adapter === "antigravity-cli" && authMode === "subscription") {
    // Still show configured if operator saved apikey:antigravity-cli, otherwise flag keyring limitation.
    const foundKey = workspaceId
      ? spec.vaultKeys
          .map((k) => sessions.find((s) => s.scope === workspaceId && s.name === k))
          .find(Boolean)
      : undefined;
    if (!foundKey) return { kind: "unsupported_subscription" };
  }

  if (!workspaceId) return { kind: "missing" };

  let expiredMatch: AuthSessionMeta | null = null;
  for (const key of spec.vaultKeys) {
    const match = sessions.find((s) => s.scope === workspaceId && s.name === key);
    if (!match) continue;
    if (match.expiresAt) {
      const expMs = Date.parse(match.expiresAt);
      if (Number.isFinite(expMs) && expMs <= nowMs) {
        if (!expiredMatch) expiredMatch = match;
        continue;
      }
      return {
        kind: "configured",
        matchedKey: match.name,
        expiresAt: match.expiresAt,
        expiresSoon: expMs - nowMs <= EXPIRING_SOON_MS,
      };
    }
    return {
      kind: "configured",
      matchedKey: match.name,
      expiresAt: null,
      expiresSoon: false,
    };
  }

  if (expiredMatch?.expiresAt) {
    return {
      kind: "expired",
      matchedKey: expiredMatch.name,
      expiresAt: expiredMatch.expiresAt,
    };
  }

  return { kind: "missing" };
}
