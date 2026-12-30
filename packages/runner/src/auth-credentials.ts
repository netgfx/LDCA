import type { AuthMode, ResolvedAgentProfile } from "@ldca/contracts";
import type { AuthSessionManager } from "@ldca/gateway";

export interface ResolvedAdapterCredentials {
  /** Bare-`-e` credential env vars passed strictly via spawnEnv (never argv or filesToWrite). */
  credentialEnv: Record<string, string>;
  /** Optional host-side LLM proxy secrets/URLs (never enter container). */
  llmProxy?: {
    anthropicSecrets?: { get(key: string): Promise<string | undefined> };
    openaiSecrets?: { get(key: string): Promise<string | undefined> };
    openaiBaseUrl?: string;
    openaiApiKeyName?: string;
    allowNoOpenAiKey?: boolean;
  };
  /** Optional warning logged if credentials are missing, expired, or mismatched. */
  warning?: string;
  /** Severity for the gateway event log ("error" surfaces diagnostic fix cards immediately). */
  warningSeverity?: "info" | "error";
}

function makeVaultMcp(name: string) {
  return {
    name,
    enabled: true,
    mode: "gateway" as const,
    transport: "http" as const,
    headers: {},
    args: [],
    env: {},
    allowedTools: [],
    auth: { strategy: "bearer" as const, refreshSkewSec: 0 },
  };
}

interface VaultInspection {
  token?: string;
  status: "ok" | "expired" | "missing";
  name: string;
}

async function inspectVaultToken(
  authManager: Pick<AuthSessionManager, "getValidToken">,
  workspaceId: string,
  name: string,
  nowMs: number
): Promise<VaultInspection> {
  const res = await authManager.getValidToken(makeVaultMcp(name), nowMs, workspaceId);
  if (!res) return { status: "missing", name };
  if (res.ok) return { token: res.token, status: "ok", name };
  return { status: res.error === "expired" ? "expired" : "missing", name };
}

async function findFirstVaultToken(
  authManager: Pick<AuthSessionManager, "getValidToken">,
  workspaceId: string,
  names: string[],
  nowMs: number
): Promise<{ token?: string; expiredKey?: string }> {
  let expiredKey: string | undefined;
  for (const name of names) {
    const inspected = await inspectVaultToken(authManager, workspaceId, name, nowMs);
    if (inspected.status === "ok" && inspected.token) {
      return { token: inspected.token };
    }
    if (inspected.status === "expired" && !expiredKey) {
      expiredKey = name;
    }
  }
  return { expiredKey };
}

function formatExpiredWarning(adapter: string, expiredKey: string, wsTarget: string, extraFlag = ""): string {
  return (
    `Vault credential "${expiredKey}" for adapter "${adapter}" has expired. ` +
    `Clear and re-setup with: pnpm ldca auth logout ${expiredKey} --workspace ${wsTarget} && ` +
    `pnpm ldca auth login ${expiredKey} --workspace ${wsTarget}${extraFlag}`
  );
}

/**
 * Resolves per-adapter subscription OAuth credentials or host-side API-key proxy seams.
 * Raw API keys for Anthropic/OpenAI-compatible providers never enter containers.
 */
export async function resolveAdapterCredentials(params: {
  profile: ResolvedAgentProfile;
  authMode: AuthMode;
  workspaceId: string;
  workspaceSlug?: string;
  allowSubscriptionAuth: boolean;
  authManager: Pick<AuthSessionManager, "getValidToken">;
  hostEnv?: NodeJS.ProcessEnv;
  nowMs?: number;
}): Promise<ResolvedAdapterCredentials> {
  const { profile, authMode, workspaceId, allowSubscriptionAuth, authManager } = params;
  const wsTarget = params.workspaceSlug?.trim() || workspaceId;
  const hostEnv = params.hostEnv ?? process.env;
  const nowMs = params.nowMs ?? Date.now();
  const credentialEnv: Record<string, string> = {};
  const adapter = profile.adapter;

  const vaultSecretProvider = (names: string[], fallbackEnvKeys: string[]) => ({
    get: async (_key: string): Promise<string | undefined> => {
      const found = await findFirstVaultToken(authManager, workspaceId, names, nowMs);
      if (found.token) return found.token;
      for (const k of fallbackEnvKeys) {
        const v = hostEnv[k]?.trim();
        if (v) return v;
      }
      return undefined;
    },
  });

  if (adapter === "claude-code") {
    if (authMode === "subscription") {
      if (!allowSubscriptionAuth) {
        return {
          credentialEnv,
          warning: 'Subscription auth is disabled by daemon grants.allowSubscriptionAuth=false.',
          warningSeverity: "error",
        };
      }
      const found = await findFirstVaultToken(
        authManager,
        workspaceId,
        [`subscription:${profile.name}`, "subscription:claude-code"],
        nowMs
      );
      const tok = found.token ?? hostEnv.CLAUDE_CODE_OAUTH_TOKEN?.trim();
      if (tok) {
        credentialEnv.CLAUDE_CODE_OAUTH_TOKEN = tok;
        return { credentialEnv };
      }
      if (found.expiredKey) {
        return {
          credentialEnv,
          warning: formatExpiredWarning(adapter, found.expiredKey, wsTarget),
          warningSeverity: "error",
        };
      }
      return { credentialEnv };
    }
    const found = await findFirstVaultToken(
      authManager,
      workspaceId,
      [`apikey:${profile.name}`, "apikey:claude-code"],
      nowMs
    );
    const warning =
      !found.token && !hostEnv.ANTHROPIC_API_KEY?.trim() && found.expiredKey
        ? formatExpiredWarning(adapter, found.expiredKey, wsTarget)
        : undefined;
    return {
      credentialEnv,
      ...(warning ? { warning, warningSeverity: "error" as const } : {}),
      llmProxy: {
        anthropicSecrets: vaultSecretProvider(
          [`apikey:${profile.name}`, "apikey:claude-code"],
          ["ANTHROPIC_API_KEY"]
        ),
      },
    };
  }

  if (adapter === "codex-cli") {
    if (authMode === "subscription") {
      if (!allowSubscriptionAuth) {
        return {
          credentialEnv,
          warning: "Subscription auth is disabled by daemon grants.allowSubscriptionAuth=false.",
          warningSeverity: "error",
        };
      }
      const found = await findFirstVaultToken(
        authManager,
        workspaceId,
        [`subscription:${profile.name}`, "subscription:codex-cli"],
        nowMs
      );
      if (found.token) {
        credentialEnv.LDCA_CODEX_AUTH_JSON = found.token;
        return { credentialEnv };
      }
      if (found.expiredKey) {
        return {
          credentialEnv,
          warning: formatExpiredWarning(adapter, found.expiredKey, wsTarget, " --from-file ~/.codex/auth.json"),
          warningSeverity: "error",
        };
      }
      return { credentialEnv };
    }
    const found = await findFirstVaultToken(
      authManager,
      workspaceId,
      [`apikey:${profile.name}`, "apikey:codex-cli", "apikey:openai-compatible"],
      nowMs
    );
    const warning =
      !found.token && !hostEnv.OPENAI_API_KEY?.trim() && found.expiredKey
        ? formatExpiredWarning(adapter, found.expiredKey, wsTarget)
        : undefined;
    return {
      credentialEnv,
      ...(warning ? { warning, warningSeverity: "error" as const } : {}),
      llmProxy: {
        openaiSecrets: vaultSecretProvider(
          [`apikey:${profile.name}`, "apikey:codex-cli", "apikey:openai-compatible"],
          ["OPENAI_API_KEY"]
        ),
        openaiBaseUrl: profile.baseUrl,
        openaiApiKeyName: "OPENAI_API_KEY",
        allowNoOpenAiKey: Boolean(profile.baseUrl),
      },
    };
  }

  if (adapter === "gemini-cli") {
    if (authMode === "subscription") {
      if (!allowSubscriptionAuth) {
        return {
          credentialEnv,
          warning: "Subscription auth is disabled by daemon grants.allowSubscriptionAuth=false.",
          warningSeverity: "error",
        };
      }
      const oauth = await findFirstVaultToken(
        authManager,
        workspaceId,
        [`subscription:${profile.name}`, "subscription:gemini-cli"],
        nowMs
      );
      if (oauth.token) {
        credentialEnv.LDCA_GEMINI_OAUTH_JSON = oauth.token;
      }
      const accounts = await findFirstVaultToken(
        authManager,
        workspaceId,
        [`subscription:${profile.name}:accounts`, "subscription:gemini-cli:accounts"],
        nowMs
      );
      if (accounts.token) {
        credentialEnv.LDCA_GEMINI_ACCOUNTS_JSON = accounts.token;
      }
      if (!oauth.token && oauth.expiredKey) {
        return {
          credentialEnv,
          warning: formatExpiredWarning(
            adapter,
            oauth.expiredKey,
            wsTarget,
            " --from-file ~/.gemini/oauth_creds.json"
          ),
          warningSeverity: "error",
        };
      }
      return { credentialEnv };
    }
    const found = await findFirstVaultToken(
      authManager,
      workspaceId,
      [`apikey:${profile.name}`, "apikey:gemini-cli"],
      nowMs
    );
    const apiKey = found.token ?? hostEnv.GEMINI_API_KEY?.trim() ?? hostEnv.GOOGLE_API_KEY?.trim();
    if (apiKey) {
      credentialEnv.GEMINI_API_KEY = apiKey;
      return { credentialEnv };
    }
    if (found.expiredKey) {
      return {
        credentialEnv,
        warning: formatExpiredWarning(adapter, found.expiredKey, wsTarget),
        warningSeverity: "error",
      };
    }
    return { credentialEnv };
  }

  if (adapter === "copilot-cli") {
    const found = await findFirstVaultToken(
      authManager,
      workspaceId,
      [`subscription:${profile.name}`, "subscription:copilot-cli"],
      nowMs
    );
    const tok = found.token ?? hostEnv.COPILOT_GITHUB_TOKEN?.trim() ?? hostEnv.GH_TOKEN?.trim();
    if (tok) {
      if (tok.startsWith("ghp_")) {
        throw new Error(
          `GitHub Copilot CLI rejects classic PATs ("ghp_..."). Use a fine-grained PAT ("github_pat_...") with "Copilot Requests" permission, or an OAuth token from \`gh auth token\`, then run: pnpm ldca auth login subscription:copilot-cli --workspace ${wsTarget}`
        );
      }
      credentialEnv.COPILOT_GITHUB_TOKEN = tok;
      return { credentialEnv };
    }
    if (found.expiredKey) {
      return {
        credentialEnv,
        warning: formatExpiredWarning(adapter, found.expiredKey, wsTarget),
        warningSeverity: "error",
      };
    }
    return { credentialEnv };
  }

  if (adapter === "antigravity-cli") {
    const found = await findFirstVaultToken(
      authManager,
      workspaceId,
      [`apikey:${profile.name}`, "apikey:antigravity-cli"],
      nowMs
    );
    const apiKey = found.token ?? hostEnv.GEMINI_API_KEY?.trim();
    if (apiKey) {
      credentialEnv.GEMINI_API_KEY = apiKey;
      return { credentialEnv };
    }
    if (found.expiredKey) {
      return {
        credentialEnv,
        warning: formatExpiredWarning(adapter, found.expiredKey, wsTarget),
        warningSeverity: "error",
      };
    }
    if (authMode === "subscription") {
      return {
        credentialEnv,
        warning:
          `Antigravity CLI ("agy") stores browser OAuth tokens in the host OS keyring (unavailable in minimal containers). Use authMode: "gateway-proxy" and save GEMINI_API_KEY via \`pnpm ldca auth login apikey:antigravity-cli --workspace ${wsTarget}\`.`,
        warningSeverity: "error",
      };
    }
    return { credentialEnv };
  }

  if (adapter === "openai-compatible") {
    const found = await findFirstVaultToken(
      authManager,
      workspaceId,
      [`apikey:${profile.name}`, "apikey:openai-compatible"],
      nowMs
    );
    const warning =
      !found.token && !hostEnv.OPENAI_API_KEY?.trim() && found.expiredKey
        ? formatExpiredWarning(adapter, found.expiredKey, wsTarget)
        : undefined;
    return {
      credentialEnv,
      ...(warning ? { warning, warningSeverity: "error" as const } : {}),
      llmProxy: {
        openaiSecrets: vaultSecretProvider(
          [`apikey:${profile.name}`, "apikey:openai-compatible"],
          ["OPENAI_API_KEY"]
        ),
        openaiBaseUrl: profile.baseUrl,
        openaiApiKeyName: "OPENAI_API_KEY",
        allowNoOpenAiKey: true,
      },
    };
  }

  return { credentialEnv };
}
