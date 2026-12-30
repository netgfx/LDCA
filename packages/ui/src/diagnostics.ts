export interface DiagnosticCommand {
  label?: string;
  command: string;
}

export interface DiagnosticItem {
  id: string;
  severity: "error" | "warning";
  title: string;
  explanation: string;
  commands: DiagnosticCommand[];
  note?: string;
}

export interface DiagnosticContext {
  workspaceSlug?: string;
  agent?: string;
}

/**
 * Maps known LDCA runtime, container, daemon, config, and auth failures to
 * plain-language explanations and copy-paste fix commands.
 */
export function diagnoseLdcaIssue(
  rawText: string,
  ctx: DiagnosticContext = {}
): DiagnosticItem[] {
  const text = rawText.trim();
  if (!text) return [];

  const wsTarget = ctx.workspaceSlug?.trim() || "<workspace-slug>";
  const items: DiagnosticItem[] = [];
  const seen = new Set<string>();
  const add = (item: DiagnosticItem) => {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    items.push(item);
  };

  // 1. Unauthenticated, expired, or revoked CLI adapters inside isolated containers
  const agentHint = (ctx.agent ?? "").toLowerCase();
  const isExpiredOrRevoked =
    /expired|revoked|invalid_grant|token_expired|invalid_api_key|incorrect api key|bad credentials|refresh token|has expired/i.test(
      text
    );

  if (
    /subscription:claude-code|apikey:claude-code|no_credential|Not logged in\s*·?\s*Please run \/login/i.test(text) ||
    ((/authentication_failed|invalid_api_key|token.*expired|revoked|invalid_grant/i.test(text) &&
      (!agentHint || agentHint.includes("claude"))))
  ) {
    const modelMatch = text.match(/"model"\s*:\s*"([^"]+)"/);
    const detectedModel =
      modelMatch?.[1] && modelMatch[1] !== "<synthetic>" ? modelMatch[1] : null;
    add({
      id: "claude-no-credential",
      severity: "error",
      title: isExpiredOrRevoked
        ? "Claude Code token expired or was revoked"
        : "Claude Code is not logged in inside the container",
      explanation:
        "LDCA never mounts your host ~/.claude folder into containers. For authMode: subscription, Claude Code needs an encrypted workspace-scoped token stored under subscription:claude-code (not --shared).",
      commands: [
        ...(isExpiredOrRevoked
          ? [
              {
                label: "0. Clear the stale/revoked vault entry",
                command: `pnpm ldca auth logout subscription:claude-code --workspace ${wsTarget}`,
              },
            ]
          : []),
        { label: "1. Generate a fresh OAuth token on your host", command: "claude setup-token" },
        {
          label: `2. Save it encrypted for workspace "${wsTarget}"`,
          command: `pnpm ldca auth login subscription:claude-code --workspace ${wsTarget}`,
        },
      ],
      note: [
        "Or set $env:CLAUDE_CODE_OAUTH_TOKEN before starting the daemon. For API-key proxy mode, run: pnpm ldca auth login apikey:claude-code --workspace " +
          wsTarget +
          " (or set ANTHROPIC_API_KEY on host).",
        detectedModel
          ? `After authenticating, confirm your account supports model "${detectedModel}" (or update the agent model in the Workspace Wizard).`
          : "",
      ]
        .filter(Boolean)
        .join(" "),
    });
  }

  // 1b. Codex CLI unauthenticated, expired, or revoked
  if (
    /subscription:codex-cli|apikey:codex-cli|LDCA_CODEX_AUTH_JSON|codex login|~\/\.codex\/auth\.json/i.test(text) ||
    (agentHint.includes("codex") &&
      /not logged in|unauthorized|missing.*auth\.json|OPENAI_API_KEY.*not (set|configured)|expired|revoked|invalid_grant|invalid_api_key|refresh token|401/i.test(text))
  ) {
    add({
      id: "codex-no-credential",
      severity: "error",
      title: isExpiredOrRevoked
        ? "Codex CLI credentials expired or were revoked"
        : "Codex CLI is not authenticated inside the container",
      explanation:
        "LDCA never mounts ~/.codex into containers. Import your ChatGPT plan auth.json into the encrypted workspace vault, or switch to gateway-proxy with OPENAI_API_KEY on the host.",
      commands: [
        ...(isExpiredOrRevoked
          ? [
              {
                label: "0. Clear the stale/revoked vault entry",
                command: `pnpm ldca auth logout subscription:codex-cli --workspace ${wsTarget}`,
              },
            ]
          : []),
        { label: "1. Sign in on your host (or use --device-auth headless)", command: "codex login --device-auth" },
        {
          label: `2. Import auth.json for workspace "${wsTarget}"`,
          command: `pnpm ldca auth login subscription:codex-cli --workspace ${wsTarget} --from-file ~/.codex/auth.json`,
        },
      ],
      note: `For API-key proxy mode, set authMode: "gateway-proxy" and run: pnpm ldca auth login apikey:codex-cli --workspace ${wsTarget}`,
    });
  }

  // 1c. Gemini CLI unauthenticated, expired, or revoked
  if (
    (/subscription:gemini-cli|apikey:gemini-cli|LDCA_GEMINI_OAUTH_JSON|oauth_creds\.json|GOOGLE_API_KEY|GEMINI_API_KEY/i.test(text) &&
      /missing|not set|not found|not configured|unauth|401|invalid|required|login|expired|revoked|invalid_grant/i.test(text) &&
      !agentHint.includes("antigravity")) ||
    (agentHint.includes("gemini") &&
      /not logged in|please set an auth method|unauthorized|authentication_failed|expired|revoked|invalid_grant|invalid_api_key|refresh token|401/i.test(text))
  ) {
    add({
      id: "gemini-no-credential",
      severity: "error",
      title: isExpiredOrRevoked
        ? "Gemini CLI credentials expired or were revoked"
        : "Gemini CLI is not authenticated inside the container",
      explanation:
        "LDCA never mounts ~/.gemini into containers. Import your OAuth credentials into the workspace vault for subscription mode, or store GEMINI_API_KEY for gateway-proxy mode.",
      commands: [
        ...(isExpiredOrRevoked
          ? [
              {
                label: "0. Clear the stale/revoked vault entry",
                command: `pnpm ldca auth logout subscription:gemini-cli --workspace ${wsTarget}`,
              },
            ]
          : []),
        { label: "1. Sign in once on your host", command: "gemini" },
        {
          label: `2. Import oauth_creds.json for workspace "${wsTarget}"`,
          command: `pnpm ldca auth login subscription:gemini-cli --workspace ${wsTarget} --from-file ~/.gemini/oauth_creds.json`,
        },
      ],
      note: `If your setup also needs google_accounts.json, save it under subscription:gemini-cli:accounts. For API-key mode: pnpm ldca auth login apikey:gemini-cli --workspace ${wsTarget}`,
    });
  }

  // 1d. GitHub Copilot CLI unauthenticated, expired/revoked, or classic ghp_ PAT rejected
  if (
    /subscription:copilot-cli|rejects classic PATs|"ghp_\.\.\."|COPILOT_GITHUB_TOKEN|Copilot Requests/i.test(text) ||
    (agentHint.includes("copilot") &&
      /not logged in|unauthorized|authentication_failed|bad credentials|expired|revoked|401|403/i.test(text))
  ) {
    add({
      id: "copilot-no-credential",
      severity: "error",
      title: isExpiredOrRevoked
        ? "GitHub Copilot CLI token expired or was revoked"
        : "GitHub Copilot CLI requires a fine-grained PAT or OAuth token",
      explanation:
        "GitHub Copilot CLI rejects classic ghp_ personal access tokens. Store a fine-grained PAT (github_pat_...) with the Copilot Requests permission, or an OAuth token from `gh auth token`, inside the workspace vault.",
      commands: [
        ...(isExpiredOrRevoked
          ? [
              {
                label: "0. Clear the stale/revoked vault entry",
                command: `pnpm ldca auth logout subscription:copilot-cli --workspace ${wsTarget}`,
              },
            ]
          : []),
        { label: "1. Export a fresh token from GitHub CLI", command: "gh auth token" },
        {
          label: `2. Save encrypted for workspace "${wsTarget}"`,
          command: `pnpm ldca auth login subscription:copilot-cli --workspace ${wsTarget}`,
        },
      ],
      note: "Do not use a classic ghp_ token; create a fine-grained PAT with Copilot Requests enabled instead.",
    });
  }

  // 1e. Antigravity CLI OS keyring limitation / missing or expired GEMINI_API_KEY
  if (
    /Antigravity CLI \("agy"\) stores browser OAuth tokens|apikey:antigravity-cli/i.test(text) ||
    (agentHint.includes("antigravity") &&
      /keyring|libsecret|dbus|not logged in|no.?credential|GEMINI_API_KEY|authentication_failed|expired|revoked|invalid_api_key|401/i.test(text))
  ) {
    add({
      id: "antigravity-keyring-limitation",
      severity: "error",
      title: isExpiredOrRevoked
        ? "Antigravity CLI API key expired or was revoked"
        : "Antigravity CLI needs GEMINI_API_KEY inside containers",
      explanation:
        "Antigravity CLI (agy) stores browser OAuth credentials in your host OS keyring (libsecret/D-Bus), which minimal containers do not have. Use authMode: gateway-proxy with a Gemini API key instead.",
      commands: [
        ...(isExpiredOrRevoked
          ? [
              {
                label: "0. Clear the stale/revoked vault entry",
                command: `pnpm ldca auth logout apikey:antigravity-cli --workspace ${wsTarget}`,
              },
            ]
          : []),
        {
          label: `Save GEMINI_API_KEY for workspace "${wsTarget}"`,
          command: `pnpm ldca auth login apikey:antigravity-cli --workspace ${wsTarget}`,
        },
      ],
      note: 'Set authMode: "gateway-proxy" on the workspace so LDCA writes {"modelProvider":"gemini"} into the container settings.json.',
    });
  }

  // 1f. OpenAI-compatible custom endpoint missing/expired key or baseUrl not granted
  if (
    /apikey:openai-compatible|for adapter "openai-compatible"|Host API key "OPENAI_API_KEY" is not configured|baseUrl host "[^"]+" is not (granted|in daemon)/i.test(text) ||
    (agentHint &&
      !/claude|codex|gemini|copilot|antigravity|demo-builder/.test(agentHint) &&
      /invalid_api_key|incorrect api key|unauthorized|expired|revoked|401/i.test(text))
  ) {
    const profileName = ctx.agent?.trim() || "openai-compatible";
    add({
      id: "openai-compatible-config",
      severity: "error",
      title: isExpiredOrRevoked
        ? "OpenAI-compatible API key expired or was revoked"
        : "OpenAI-compatible provider key or egress host is not configured",
      explanation:
        "LDCA proxies OpenAI-compatible requests strictly on the host so raw API keys never enter containers. Custom baseUrl hosts must also be granted in ~/.ldca/daemon.yaml under grants.egressAllowlist.",
      commands: [
        ...(isExpiredOrRevoked
          ? [
              {
                label: "0. Clear the stale/revoked vault entry",
                command: `pnpm ldca auth logout apikey:${profileName} --workspace ${wsTarget}`,
              },
            ]
          : []),
        {
          label: `Save API key for profile "${profileName}"`,
          command: `pnpm ldca auth login apikey:${profileName} --workspace ${wsTarget}`,
        },
      ],
      note: "Loopback URLs such as Ollama (http://127.0.0.1:11434/v1) or LM Studio can omit the API key once allowed in daemon.yaml grants.egressAllowlist.",
    });
  }

  // 2. Missing local container image (Podman/Docker trying to pull localhost/*)
  const pullMatch = text.match(/Trying to pull\s+(localhost\/[a-zA-Z0-9._:/-]+)/i);
  const agentImgMatch = text.match(/Agent image "([^"]+)" not found/i);
  const relayImgMatch = text.match(/Relay image "([^"]+)" not found/i);
  const missingImage =
    pullMatch?.[1]?.replace(/\.+$/, "") ||
    agentImgMatch?.[1] ||
    relayImgMatch?.[1] ||
    null;
  if (missingImage) {
    const needsAgents = /ldca-(claude|codex|gemini|antigravity|copilot)/i.test(missingImage);
    const isRelay = /ldca-relay/i.test(missingImage);
    add({
      id: "missing-image",
      severity: "error",
      title: `Container image not built locally: ${missingImage}`,
      explanation: isRelay
        ? "The per-run ldca-relay sidecar image is missing from your local Podman/Docker store."
        : "This image is referenced in daemon.yaml or ldca.yaml but hasn't been built locally yet, so the runtime cannot start it offline (and localhost/ is not a remote registry).",
      commands: [
        {
          label: "Rebuild images and restart UI + daemon",
          command: needsAgents ? "pnpm start -- --with-daemon --agents" : "pnpm start -- --with-daemon",
        },
        {
          label: "Or rebuild images only",
          command: needsAgents ? "pnpm build-images -- --agents" : "pnpm build-images",
        },
      ],
    });
  }

  // 3. Agent could not resolve or reach relay broker (internal DNS-disabled network / stale daemon)
  if (/Could not reach relay broker|EAI_AGAIN.*ldca-relay|getaddrinfo.*ldca-relay|\[bootstrap\] Error:\s*fetch failed/i.test(text)) {
    add({
      id: "relay-unreachable",
      severity: "error",
      title: "Agent container could not reach the local relay broker",
      explanation:
        "Per-run internal networks disable DNS (--internal --disable-dns). This usually happens when an older background daemon is still running without direct relay-IP wiring, or the container image wasn't rebuilt after code changes.",
      commands: [
        {
          label: "Rebuild cached image layers & restart idle daemon",
          command: "pnpm start -- --with-daemon --skip-ui-build",
        },
      ],
      note: "Stop any running `pnpm start` process first (Ctrl+C). If a daemon has active runs, wait for them to finish or stop it from the Dashboard.",
    });
  }

  // 4. tmpfs permission error (/tmp/ldca-session owned by root on older daemon)
  if (/EACCES:\s*permission denied,\s*mkdir\s*['"]?\/tmp\/ldca-session/i.test(text)) {
    add({
      id: "tmpfs-eacces",
      severity: "error",
      title: "Agent session directory (/tmp/ldca-session) is not writable",
      explanation:
        "The running daemon is likely using outdated tmpfs flags missing mode=1777 for non-root USER 1000:1000 inside the container.",
      commands: [
        {
          label: "Restart daemon with latest runtime code (no rebuild needed)",
          command: "pnpm start -- --with-daemon --skip-build --skip-ui-build",
        },
      ],
      note: "You can also click Stop Daemon → Start Daemon on the Dashboard.",
    });
  }

  // 5. Unregistered imageAlias in daemon.yaml
  const aliasMatch = text.match(/imageAlias "([^"]+)"(?: is not registered|\s+is unknown)|unknown imageAlias "([^"]+)"/i);
  if (aliasMatch || /not registered in daemon\.yaml runtime\.images/i.test(text)) {
    const aliasName = aliasMatch?.[1] || aliasMatch?.[2] || "<alias>";
    add({
      id: "unregistered-image-alias",
      severity: "error",
      title: `Image alias "${aliasName}" is not registered in daemon.yaml`,
      explanation:
        "Project configs (ldca.yaml) cannot define container images on their own — they can only pick an alias already approved in your host daemon.yaml under runtime.images.",
      commands: [
        {
          label: "After adding the alias in Settings → Container Runtime & Image Aliases",
          command: "pnpm start -- --with-daemon",
        },
      ],
      note: "Common built-in aliases: default → localhost/ldca-base:local, relay → localhost/ldca-relay:local, claude-code → localhost/ldca-claude:local, codex-cli → localhost/ldca-codex:local, gemini-cli → localhost/ldca-gemini:local, antigravity-cli → localhost/ldca-antigravity:local, copilot-cli → localhost/ldca-copilot:local. (openai-compatible uses default.)",
    });
  }

  // 6. Hooks listener (port 4311) offline
  if (/Could not reach hooks listener|dial tcp 127\.0\.0\.1:4311|ECONNREFUSED.*:4311|connectex: No connection could be made/i.test(text)) {
    add({
      id: "hooks-port-offline",
      severity: "error",
      title: "Webhook listener (127.0.0.1:4311) is offline",
      explanation:
        "Port 4311 is served by the LDCA background daemon — not the Control UI on port 4320. Both local test pings and your cloudflared/ngrok tunnel will fail until the daemon is running.",
      commands: [
        {
          label: "Start UI + daemon (no rebuild needed if images exist)",
          command: "pnpm start -- --with-daemon --skip-build --skip-ui-build",
        },
      ],
      note: "Or click Start Daemon directly on the Dashboard. If it already says running, check gateway.hooksPort in ~/.ldca/daemon.yaml and View daemon.log.",
    });
  }

  // 7. Invalid / unavailable model ID
  if (
    /model_not_found|invalid model|does not have access to the model|model "[^"]+" (?:is )?not (?:found|available|supported)/i.test(
      text
    )
  ) {
    add({
      id: "invalid-model",
      severity: "warning",
      title: "Configured model ID may not be available on this account",
      explanation:
        "The CLI reached the provider, but rejected the configured model name.",
      commands: [],
      note: `Open Dashboard → Edit on "${wsTarget}" and change the agent's model field (or leave it blank to use the CLI's default).`,
    });
  }

  // 8. Container runtime (Podman / Docker) unreachable
  if (
    /No reachable container runtime daemon|Neither podman nor docker|cannot connect to podman|failed to connect to podman|podman machine (?:is )?(?:not running|stopped|unreachable|failed|not started)|start podman \(podman machine start\)/i.test(
      text
    )
  ) {
    add({
      id: "runtime-unreachable",
      severity: "error",
      title: "No reachable container runtime (Podman / Docker)",
      explanation:
        "LDCA prefers Podman and automatically falls back to Docker, but neither daemon is currently reachable.",
      commands: [{ label: "Start Podman VM", command: "podman machine start" }],
      note: "Alternatively, start Docker Desktop — LDCA will detect it and fall back automatically.",
    });
  }

  return items;
}

/**
 * Filters raw agent logs down to bootstrap/container/stderr lines and structured
 * CLI API error lines, dropping stream-json `tool_result` payloads so repo docs
 * (e.g. README.md mentioning Podman) never trigger false-positive diagnostics.
 */
export function extractDiagnosticTextFromLogs(rawLogs: string): string {
  if (!rawLogs) return "";
  const kept: string[] = [];
  for (const line of rawLogs.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith("{")) {
      kept.push(line);
      continue;
    }
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (obj.type === "system" && obj.subtype === "init" && typeof obj.model === "string") {
        kept.push(JSON.stringify({ type: "system", model: obj.model }));
      } else if (
        obj.type === "assistant" &&
        (obj.is_api_error_message === true || Boolean(obj.error) || Boolean(obj.api_error))
      ) {
        kept.push(line);
      } else if (obj.type === "result" && (obj.is_error === true || Boolean(obj.api_error))) {
        kept.push(line);
      }
      // Skip `user` (tool_result), normal narration, thinking_tokens, rate_limit_event, etc.
    } catch {
      // Truncated or non-JSON line — ignore if it looks like a partial tool_result payload.
      if (!/"type"\s*:\s*"tool_result"/.test(trimmed)) {
        kept.push(line);
      }
    }
  }
  return kept.join("\n");
}
