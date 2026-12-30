import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buildAgentSessionPlan } from "../packages/agents/src/index.js";
import {
  TaskEnvelopeSchema,
  type ResolvedAgentProfile,
  type WorkspaceStore,
} from "../packages/contracts/src/index.js";
import { createOpenAiLlmProxyApp } from "../packages/gateway/src/index.js";
import { resolveAdapterCredentials } from "../packages/runner/src/auth-credentials.js";
import { PodmanRuntimeAdapter } from "../packages/runtime/src/index.js";
import {
  loadAndResolveWorkspaceConfig,
  loadDaemonConfig,
} from "../packages/triggers/src/workspace-config.js";
import { diagnoseLdcaIssue } from "../packages/ui/src/diagnostics.js";
import {
  ALL_HARNESS_AUTH_ADAPTERS,
  getAgentAuthSpec,
  resolveAgentAuthStatus,
} from "../packages/ui/src/agent-auth.js";

function makeProfile(
  name: string,
  adapter: ResolvedAgentProfile["adapter"],
  overrides: Partial<ResolvedAgentProfile> = {}
): ResolvedAgentProfile {
  return {
    name,
    adapter,
    enabled: true,
    extraArgs: [],
    env: {},
    guardrails: [],
    skills: [],
    ...overrides,
  };
}

function makeFakeAuthManager(tokens: Record<string, string>) {
  return {
    getValidToken: async (mcp: { name: string }, _nowMs?: number, scope?: string) => {
      const scopedKey = scope ? `${scope}::${mcp.name}` : mcp.name;
      const value = tokens[scopedKey] ?? tokens[mcp.name];
      if (!value) return null;
      return {
        ok: true as const,
        token: value,
        source: "cache" as const,
        expiresAt: null,
        version: 1,
      };
    },
  };
}

function makeTask(agent: string, prompt: string) {
  return TaskEnvelopeSchema.parse({
    id: "task_test_1",
    workspaceId: "ws_test",
    title: "Test task",
    prompt,
    agent,
    priority: 5,
    trigger: { source: "cli:test", ruleId: "manual" },
    createdAt: "2026-12-30T12:00:00.000Z",
    idempotencyKey: "idem_test_1",
  });
}

test("resolveAdapterCredentials handles all 6 adapters with strict isolation rules", async () => {
  const wsId = "ws_test";
  const auth = makeFakeAuthManager({
    [`${wsId}::subscription:claude-code`]: "sk-ant-oat01-test",
    [`${wsId}::apikey:claude-code`]: "sk-ant-api-host",
    [`${wsId}::subscription:codex-cli`]: '{"tokens":{"access_token":"codex-tok"}}',
    [`${wsId}::apikey:codex-cli`]: "sk-openai-host",
    [`${wsId}::subscription:gemini-cli`]: '{"access_token":"gem-tok"}',
    [`${wsId}::subscription:gemini-cli:accounts`]: '{"active":"user@example.com"}',
    [`${wsId}::apikey:gemini-cli`]: "AIza-gem-key",
    [`${wsId}::subscription:copilot-cli`]: "github_pat_11AAA_valid",
    [`${wsId}::apikey:antigravity-cli`]: "AIza-agy-key",
    [`${wsId}::apikey:my-local`]: "sk-custom-host",
  });

  // 1. claude-code (subscription + disabled + gateway-proxy)
  const ccSub = await resolveAdapterCredentials({
    profile: makeProfile("claude-code", "claude-code"),
    authMode: "subscription",
    workspaceId: wsId,
    allowSubscriptionAuth: true,
    authManager: auth,
    hostEnv: {},
  });
  assert.equal(ccSub.credentialEnv.CLAUDE_CODE_OAUTH_TOKEN, "sk-ant-oat01-test");
  assert.equal(ccSub.llmProxy, undefined);

  const ccDisabled = await resolveAdapterCredentials({
    profile: makeProfile("claude-code", "claude-code"),
    authMode: "subscription",
    workspaceId: wsId,
    allowSubscriptionAuth: false,
    authManager: auth,
    hostEnv: {},
  });
  assert.equal(Object.keys(ccDisabled.credentialEnv).length, 0);
  assert.match(ccDisabled.warning ?? "", /allowSubscriptionAuth=false/);

  const ccProxy = await resolveAdapterCredentials({
    profile: makeProfile("claude-code", "claude-code"),
    authMode: "gateway-proxy",
    workspaceId: wsId,
    allowSubscriptionAuth: true,
    authManager: auth,
    hostEnv: {},
  });
  assert.equal(Object.keys(ccProxy.credentialEnv).length, 0);
  assert.equal(await ccProxy.llmProxy?.anthropicSecrets?.get("ANTHROPIC_API_KEY"), "sk-ant-api-host");

  // 2. codex-cli (subscription auth.json + gateway-proxy with baseUrl)
  const codexSub = await resolveAdapterCredentials({
    profile: makeProfile("codex-cli", "codex-cli"),
    authMode: "subscription",
    workspaceId: wsId,
    allowSubscriptionAuth: true,
    authManager: auth,
    hostEnv: {},
  });
  assert.equal(codexSub.credentialEnv.LDCA_CODEX_AUTH_JSON, '{"tokens":{"access_token":"codex-tok"}}');

  const codexProxy = await resolveAdapterCredentials({
    profile: makeProfile("codex-cli", "codex-cli", { baseUrl: "https://api.openai.com/v1" }),
    authMode: "gateway-proxy",
    workspaceId: wsId,
    allowSubscriptionAuth: true,
    authManager: auth,
    hostEnv: {},
  });
  assert.equal(Object.keys(codexProxy.credentialEnv).length, 0);
  assert.equal(codexProxy.llmProxy?.openaiBaseUrl, "https://api.openai.com/v1");
  assert.equal(await codexProxy.llmProxy?.openaiSecrets?.get("OPENAI_API_KEY"), "sk-openai-host");

  // 3. gemini-cli (subscription oauth + accounts + gateway-proxy)
  const gemSub = await resolveAdapterCredentials({
    profile: makeProfile("gemini-cli", "gemini-cli"),
    authMode: "subscription",
    workspaceId: wsId,
    allowSubscriptionAuth: true,
    authManager: auth,
    hostEnv: {},
  });
  assert.equal(gemSub.credentialEnv.LDCA_GEMINI_OAUTH_JSON, '{"access_token":"gem-tok"}');
  assert.equal(gemSub.credentialEnv.LDCA_GEMINI_ACCOUNTS_JSON, '{"active":"user@example.com"}');

  const gemProxy = await resolveAdapterCredentials({
    profile: makeProfile("gemini-cli", "gemini-cli"),
    authMode: "gateway-proxy",
    workspaceId: wsId,
    allowSubscriptionAuth: true,
    authManager: auth,
    hostEnv: {},
  });
  assert.equal(gemProxy.credentialEnv.GEMINI_API_KEY, "AIza-gem-key");

  // 4. copilot-cli (fine-grained PAT ok, classic ghp_ rejected)
  const copilotOk = await resolveAdapterCredentials({
    profile: makeProfile("copilot-cli", "copilot-cli"),
    authMode: "subscription",
    workspaceId: wsId,
    allowSubscriptionAuth: true,
    authManager: auth,
    hostEnv: {},
  });
  assert.equal(copilotOk.credentialEnv.COPILOT_GITHUB_TOKEN, "github_pat_11AAA_valid");

  await assert.rejects(
    () =>
      resolveAdapterCredentials({
        profile: makeProfile("copilot-cli", "copilot-cli"),
        authMode: "subscription",
        workspaceId: wsId,
        allowSubscriptionAuth: true,
        authManager: makeFakeAuthManager({
          [`${wsId}::subscription:copilot-cli`]: "ghp_classicTokenShouldFail",
        }),
        hostEnv: {},
      }),
    /classic PATs/
  );

  // 5. antigravity-cli (apikey works, subscription without key warns honestly about OS keyring)
  const agyProxy = await resolveAdapterCredentials({
    profile: makeProfile("antigravity-cli", "antigravity-cli"),
    authMode: "gateway-proxy",
    workspaceId: wsId,
    allowSubscriptionAuth: true,
    authManager: auth,
    hostEnv: {},
  });
  assert.equal(agyProxy.credentialEnv.GEMINI_API_KEY, "AIza-agy-key");

  const agyWarn = await resolveAdapterCredentials({
    profile: makeProfile("antigravity-cli", "antigravity-cli"),
    authMode: "subscription",
    workspaceId: wsId,
    allowSubscriptionAuth: true,
    authManager: makeFakeAuthManager({}),
    hostEnv: {},
  });
  assert.equal(Object.keys(agyWarn.credentialEnv).length, 0);
  assert.match(agyWarn.warning ?? "", /OS keyring/);

  // 6. openai-compatible (zero container env, host proxy only)
  const custom = await resolveAdapterCredentials({
    profile: makeProfile("my-local", "openai-compatible", {
      baseUrl: "http://127.0.0.1:11434/v1",
    }),
    authMode: "gateway-proxy",
    workspaceId: wsId,
    allowSubscriptionAuth: true,
    authManager: auth,
    hostEnv: {},
  });
  assert.equal(Object.keys(custom.credentialEnv).length, 0);
  assert.equal(custom.llmProxy?.openaiBaseUrl, "http://127.0.0.1:11434/v1");
  assert.equal(custom.llmProxy?.allowNoOpenAiKey, true);
  assert.equal(await custom.llmProxy?.openaiSecrets?.get("OPENAI_API_KEY"), "sk-custom-host");
});

test("createOpenAiLlmProxyApp enforces token auth, /v1 dedup, model allowlist, budget, and loopback-only allowNoKey", async () => {
  const events: unknown[] = [];
  const fakeStore = {
    verifyToken: async (tok: string) =>
      tok === "ephemeral-task-tok"
        ? { taskId: "task_1", workspaceId: "ws_1", attempt: 1 }
        : null,
    appendEvent: async (ev: unknown) => {
      events.push(ev);
    },
  } as unknown as WorkspaceStore;

  const seenCalls: Array<{ url: string; auth: string | null }> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    seenCalls.push({ url: String(input), auth: headers.get("authorization") });
    return new Response(JSON.stringify({ id: "cmpl_1", choices: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  // Remote OpenRouter with trailing /v1 + secret injection
  const remoteApp = createOpenAiLlmProxyApp({
    store: fakeStore,
    secrets: { get: async () => "sk-secret-never-leak" },
    upstreamBaseUrl: "https://openrouter.ai/api/v1",
    allowedModels: async () => ["meta-llama/llama-3"],
    checkBudget: async (_ws, model) =>
      model === "blocked" ? { allowed: false, reason: "over cap" } : { allowed: true },
    fetchImpl: mockFetch,
  });

  // Missing/invalid token -> 401
  assert.equal(
    (await remoteApp.request("/broker/llm/openai/v1/chat/completions", { method: "POST", body: "{}" })).status,
    401
  );
  assert.equal(
    (
      await remoteApp.request("/broker/llm/openai/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer wrong" },
        body: "{}",
      })
    ).status,
    401
  );

  // Disallowed model -> 403
  assert.equal(
    (
      await remoteApp.request("/broker/llm/openai/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer ephemeral-task-tok" },
        body: JSON.stringify({ model: "other/model", messages: [] }),
      })
    ).status,
    403
  );

  // Valid request deduplicates /v1 and injects host key upstream
  const okRes = await remoteApp.request("/broker/llm/openai/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer ephemeral-task-tok" },
    body: JSON.stringify({ model: "meta-llama/llama-3", messages: [] }),
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.text();
  assert.ok(!okBody.includes("sk-secret-never-leak"));
  assert.equal(seenCalls[0]?.url, "https://openrouter.ai/api/v1/chat/completions");
  assert.equal(seenCalls[0]?.auth, "Bearer sk-secret-never-leak");
  assert.equal(events.length, 1);

  // Budget denial -> 429
  const budgetApp = createOpenAiLlmProxyApp({
    store: fakeStore,
    secrets: { get: async () => "sk-secret" },
    checkBudget: async () => ({ allowed: false, reason: "daily cap reached" }),
    fetchImpl: mockFetch,
  });
  assert.equal(
    (
      await budgetApp.request("/broker/llm/openai/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer ephemeral-task-tok" },
        body: JSON.stringify({ model: "gpt-4o", messages: [] }),
      })
    ).status,
    429
  );

  // Non-loopback without key -> 503 even if allowNoKey: true
  const nonLoopbackNoKey = createOpenAiLlmProxyApp({
    store: fakeStore,
    secrets: { get: async () => undefined },
    upstreamBaseUrl: "https://api.openai.com/v1",
    allowNoKey: true,
    fetchImpl: mockFetch,
  });
  assert.equal(
    (
      await nonLoopbackNoKey.request("/broker/llm/openai/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer ephemeral-task-tok" },
        body: JSON.stringify({ model: "gpt-4o", messages: [] }),
      })
    ).status,
    503
  );

  // Loopback Ollama without key with allowNoKey: true -> 200 and no auth header sent
  const ollamaApp = createOpenAiLlmProxyApp({
    store: fakeStore,
    secrets: { get: async () => undefined },
    upstreamBaseUrl: "http://127.0.0.1:11434/v1",
    allowNoKey: true,
    fetchImpl: mockFetch,
  });
  const localRes = await ollamaApp.request("/broker/llm/openai/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer ephemeral-task-tok" },
    body: JSON.stringify({ model: "qwen2.5-coder", messages: [] }),
  });
  assert.equal(localRes.status, 200);
  assert.equal(seenCalls[1]?.url, "http://127.0.0.1:11434/v1/chat/completions");
  assert.equal(seenCalls[1]?.auth, null);
});

test("buildAgentSessionPlan wires codex proxy env_key, copilot -p, antigravity modelProvider, and openai-compatible", () => {
  const codexPlan = buildAgentSessionPlan({
    task: makeTask("codex-cli", "fix test"),
    profile: makeProfile("codex-cli", "codex-cli"),
    authMode: "gateway-proxy",
    mcps: [],
    gatewayBaseUrl: "http://ldca-relay:4312",
  });
  const codexToml = codexPlan.filesToWrite.find((f) => f.path.endsWith("config.toml"))?.content ?? "";
  assert.match(codexToml, /base_url = "http:\/\/ldca-relay:4312\/broker\/llm\/openai"/);
  assert.match(codexToml, /env_key = "LDCA_TASK_TOKEN"/);

  const copilotPlan = buildAgentSessionPlan({
    task: makeTask("copilot-cli", "summarize repo"),
    profile: makeProfile("copilot-cli", "copilot-cli", { model: "claude-sonnet-4" }),
    authMode: "subscription",
    mcps: [],
  });
  assert.equal(copilotPlan.promptArgFlag, "-p");
  assert.ok(copilotPlan.filesToWrite.some((f) => f.path === "/tmp/ldca-session/home/.copilot/mcp-config.json"));
  assert.ok(copilotPlan.cliCommand.includes("--model"));

  const agyPlan = buildAgentSessionPlan({
    task: makeTask("antigravity-cli", "run check"),
    profile: makeProfile("antigravity-cli", "antigravity-cli"),
    authMode: "gateway-proxy",
    mcps: [],
  });
  const agySettings = agyPlan.filesToWrite.find((f) => f.path.endsWith("settings.json"))?.content ?? "";
  assert.deepEqual(JSON.parse(agySettings), { modelProvider: "gemini" });

  const customPlan = buildAgentSessionPlan({
    task: makeTask("local-llm", "edit readme"),
    profile: makeProfile("local-llm", "openai-compatible", { model: "qwen2.5-coder" }),
    authMode: "gateway-proxy",
    mcps: [],
    gatewayBaseUrl: "http://ldca-relay:4312",
  });
  assert.equal(customPlan.env.LDCA_LLM_BASE_URL, "http://ldca-relay:4312/broker/llm/openai");
  assert.equal(customPlan.env.LDCA_LLM_MODEL, "qwen2.5-coder");
});

test("buildIsolatedAgentRunArgs passes only allowlisted credential env keys by bare -e name", () => {
  const rt = new PodmanRuntimeAdapter("podman");
  const args = rt.buildIsolatedAgentRunArgs({
    name: "ldca-agent-test",
    image: "localhost/ldca-codex:local",
    internalNetwork: "ldca-int-test",
    relayHost: "ldca-relay-test",
    relayIp: "10.89.0.2",
    cpus: 1,
    memoryMb: 512,
    pidsLimit: 128,
    agentMode: "codex-cli",
    installId: "inst_1",
    workspaceId: "ws_1",
    taskId: "task_1",
    attempt: 1,
    credentialEnvKeys: [
      "LDCA_CODEX_AUTH_JSON",
      "LDCA_GEMINI_OAUTH_JSON",
      "COPILOT_GITHUB_TOKEN",
      "OPENAI_API_KEY",
      "ARBITRARY_SECRET",
    ],
    extraEnv: {
      LDCA_CODEX_AUTH_JSON: "should-be-dropped",
      SAFE_FLAG: "1",
    },
  });

  const envFlags: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-e" && args[i + 1]) envFlags.push(args[i + 1]!);
  }
  assert.ok(envFlags.includes("LDCA_CODEX_AUTH_JSON"));
  assert.ok(envFlags.includes("LDCA_GEMINI_OAUTH_JSON"));
  assert.ok(envFlags.includes("COPILOT_GITHUB_TOKEN"));
  assert.ok(!envFlags.includes("OPENAI_API_KEY"));
  assert.ok(!envFlags.includes("ARBITRARY_SECRET"));
  assert.ok(envFlags.includes("SAFE_FLAG=1"));
  assert.ok(!envFlags.some((f) => f.startsWith("LDCA_CODEX_AUTH_JSON=")));
});

test("workspace-config validates baseUrl egress grant and blocks COPILOT_/GH_TOKEN/GITHUB_TOKEN env keys", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ldca-multiauth-"));
  const homeDir = path.join(tmp, "home");
  const wsDir = path.join(tmp, "ws");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(homeDir, { recursive: true });
  await mkdir(wsDir, { recursive: true });

  try {
    await writeFile(
      path.join(homeDir, "daemon.yaml"),
      [
        "grants:",
        "  egressAllowlist:",
        "    - api.openai.com",
        "    - openrouter.ai",
        "runtime:",
        "  images:",
        "    default: localhost/ldca-base:local",
      ].join("\n")
    );
    const daemon = await loadDaemonConfig(homeDir);

    // Allowed baseUrl host
    await writeFile(
      path.join(wsDir, "ldca.yaml"),
      [
        "version: 1",
        "defaults:",
        "  agent: local-llm",
        "  authMode: gateway-proxy",
        "agents:",
        "  local-llm:",
        "    adapter: openai-compatible",
        "    baseUrl: https://openrouter.ai/api/v1",
      ].join("\n")
    );
    const resolved = await loadAndResolveWorkspaceConfig({
      daemon,
      inputDir: wsDir,
      workspaceId: "ws_1",
    });
    assert.equal(resolved.resolved.agents["local-llm"]?.baseUrl, "https://openrouter.ai/api/v1");

    // Disallowed baseUrl host
    await writeFile(
      path.join(wsDir, "ldca.yaml"),
      [
        "version: 1",
        "agents:",
        "  local-llm:",
        "    adapter: openai-compatible",
        "    baseUrl: https://evil.example.com/v1",
      ].join("\n")
    );
    await assert.rejects(
      () => loadAndResolveWorkspaceConfig({ daemon, inputDir: wsDir, workspaceId: "ws_1" }),
      /not granted by daemon\.grants\.egressAllowlist/
    );

    // Forbidden COPILOT_ / GH_TOKEN / GITHUB_TOKEN env vars
    for (const badKey of ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"]) {
      await writeFile(
        path.join(wsDir, "ldca.yaml"),
        [
          "version: 1",
          "agents:",
          "  copilot-cli:",
          "    env:",
          `      ${badKey}: secret`,
        ].join("\n")
      );
      await assert.rejects(
        () => loadAndResolveWorkspaceConfig({ daemon, inputDir: wsDir, workspaceId: "ws_1" }),
        /forbidden env var/
      );
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("diagnoseLdcaIssue covers codex, gemini, copilot, antigravity, openai-compatible, and ldca-copilot image", () => {
  assert.ok(
    diagnoseLdcaIssue("Not logged in", { workspaceSlug: "demo", agent: "codex-cli" }).some(
      (i) => i.id === "codex-no-credential"
    )
  );
  assert.ok(
    diagnoseLdcaIssue("GEMINI_API_KEY missing", { workspaceSlug: "demo", agent: "gemini-cli" }).some(
      (i) => i.id === "gemini-no-credential"
    )
  );
  assert.ok(
    diagnoseLdcaIssue('GitHub Copilot CLI rejects classic PATs ("ghp_...")', {
      workspaceSlug: "demo",
      agent: "copilot-cli",
    }).some((i) => i.id === "copilot-no-credential")
  );
  assert.ok(
    diagnoseLdcaIssue('Antigravity CLI ("agy") stores browser OAuth tokens in the host OS keyring', {
      workspaceSlug: "demo",
      agent: "antigravity-cli",
    }).some((i) => i.id === "antigravity-keyring-limitation")
  );
  assert.ok(
    diagnoseLdcaIssue('Agent profile "my-llm" baseUrl host "evil.test" is not granted', {
      workspaceSlug: "demo",
      agent: "my-llm",
    }).some((i) => i.id === "openai-compatible-config")
  );
  const copilotImg = diagnoseLdcaIssue("Trying to pull localhost/ldca-copilot:local...");
  assert.ok(copilotImg.find((i) => i.id === "missing-image")?.commands.some((c) => c.command.includes("--agents")));
});

test("agent-auth catalog reports configured, expiring soon, expired, missing, and unsupported_subscription", () => {
  const now = Date.parse("2026-12-30T12:00:00.000Z");
  const wsId = "ws_demo";
  assert.equal(ALL_HARNESS_AUTH_ADAPTERS.length, 6);
  assert.equal(
    resolveAgentAuthStatus(
      getAgentAuthSpec("demo-builder", "demo-builder", "subscription", "demo"),
      [],
      wsId,
      "subscription",
      now
    ).kind,
    "not_required"
  );

  const codexSpec = getAgentAuthSpec("codex-cli", "codex-cli", "subscription", "demo-app")!;
  assert.match(codexSpec.loginCommand, /--from-file ~\/\.codex\/auth\.json/);
  assert.match(codexSpec.logoutCommand, /auth logout subscription:codex-cli --workspace demo-app/);

  assert.equal(
    resolveAgentAuthStatus(codexSpec, [], wsId, "subscription", now).kind,
    "missing"
  );
  assert.equal(
    resolveAgentAuthStatus(
      codexSpec,
      [{ scope: wsId, name: "subscription:codex-cli", strategy: "bearer", version: 1, expiresAt: null }],
      wsId,
      "subscription",
      now
    ).kind,
    "configured"
  );

  const soon = resolveAgentAuthStatus(
    codexSpec,
    [
      {
        scope: wsId,
        name: "subscription:codex-cli",
        strategy: "bearer",
        version: 1,
        expiresAt: "2026-12-31T12:00:00.000Z",
      },
    ],
    wsId,
    "subscription",
    now
  );
  assert.equal(soon.kind, "configured");
  if (soon.kind === "configured") assert.equal(soon.expiresSoon, true);

  const expired = resolveAgentAuthStatus(
    codexSpec,
    [
      {
        scope: wsId,
        name: "subscription:codex-cli",
        strategy: "bearer",
        version: 1,
        expiresAt: "2026-12-29T12:00:00.000Z",
      },
    ],
    wsId,
    "subscription",
    now
  );
  assert.equal(expired.kind, "expired");
  if (expired.kind === "expired") assert.equal(expired.matchedKey, "subscription:codex-cli");

  const agySpec = getAgentAuthSpec("antigravity-cli", "antigravity-cli", "subscription", "demo-app")!;
  assert.equal(
    resolveAgentAuthStatus(agySpec, [], wsId, "subscription", now).kind,
    "unsupported_subscription"
  );
  assert.equal(
    resolveAgentAuthStatus(
      agySpec,
      [{ scope: wsId, name: "apikey:antigravity-cli", strategy: "bearer", version: 1, expiresAt: null }],
      wsId,
      "subscription",
      now
    ).kind,
    "configured"
  );
});

test("resolveAdapterCredentials surfaces expired vault warnings with re-setup commands and honors host env fallback", async () => {
  const wsId = "ws_exp";
  const expiredAuth = {
    getValidToken: async (mcp: { name: string }) => ({
      ok: false as const,
      error: "expired" as const,
      message: `Cached auth session for MCP "${mcp.name}" has expired.`,
    }),
  };

  // claude-code expired with no fallback -> error warning with logout + login
  const claudeExp = await resolveAdapterCredentials({
    profile: makeProfile("claude-code", "claude-code"),
    authMode: "subscription",
    workspaceId: wsId,
    workspaceSlug: "demo-app",
    allowSubscriptionAuth: true,
    authManager: expiredAuth,
    hostEnv: {},
  });
  assert.equal(claudeExp.warningSeverity, "error");
  assert.match(claudeExp.warning ?? "", /auth logout subscription:claude-code --workspace demo-app/);
  assert.match(claudeExp.warning ?? "", /auth login subscription:claude-code --workspace demo-app/);

  // claude-code expired WITH host env fallback -> no warning emitted
  const claudeFallback = await resolveAdapterCredentials({
    profile: makeProfile("claude-code", "claude-code"),
    authMode: "subscription",
    workspaceId: wsId,
    workspaceSlug: "demo-app",
    allowSubscriptionAuth: true,
    authManager: expiredAuth,
    hostEnv: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-host-fallback" },
  });
  assert.equal(claudeFallback.warning, undefined);
  assert.equal(claudeFallback.credentialEnv.CLAUDE_CODE_OAUTH_TOKEN, "sk-ant-oat01-host-fallback");

  // codex-cli expired includes --from-file hint
  const codexExp = await resolveAdapterCredentials({
    profile: makeProfile("codex-cli", "codex-cli"),
    authMode: "subscription",
    workspaceId: wsId,
    workspaceSlug: "demo-app",
    allowSubscriptionAuth: true,
    authManager: expiredAuth,
    hostEnv: {},
  });
  assert.equal(codexExp.warningSeverity, "error");
  assert.match(codexExp.warning ?? "", /--from-file ~\/\.codex\/auth\.json/);

  // gemini-cli expired includes --from-file hint
  const gemExp = await resolveAdapterCredentials({
    profile: makeProfile("gemini-cli", "gemini-cli"),
    authMode: "subscription",
    workspaceId: wsId,
    workspaceSlug: "demo-app",
    allowSubscriptionAuth: true,
    authManager: expiredAuth,
    hostEnv: {},
  });
  assert.equal(gemExp.warningSeverity, "error");
  assert.match(gemExp.warning ?? "", /--from-file ~\/\.gemini\/oauth_creds\.json/);

  // copilot-cli expired
  const copilotExp = await resolveAdapterCredentials({
    profile: makeProfile("copilot-cli", "copilot-cli"),
    authMode: "subscription",
    workspaceId: wsId,
    workspaceSlug: "demo-app",
    allowSubscriptionAuth: true,
    authManager: expiredAuth,
    hostEnv: {},
  });
  assert.equal(copilotExp.warningSeverity, "error");
  assert.match(copilotExp.warning ?? "", /subscription:copilot-cli/);

  // antigravity-cli expired
  const agyExp = await resolveAdapterCredentials({
    profile: makeProfile("antigravity-cli", "antigravity-cli"),
    authMode: "gateway-proxy",
    workspaceId: wsId,
    workspaceSlug: "demo-app",
    allowSubscriptionAuth: true,
    authManager: expiredAuth,
    hostEnv: {},
  });
  assert.equal(agyExp.warningSeverity, "error");
  assert.match(agyExp.warning ?? "", /apikey:antigravity-cli/);
});

test("diagnoseLdcaIssue differentiates expired/revoked tokens and includes logout + re-login commands", () => {
  const cases: Array<{ text: string; agent: string; expectedId: string; logoutSubstr: string }> = [
    {
      text: "Error: invalid_grant — token revoked",
      agent: "claude-code",
      expectedId: "claude-no-credential",
      logoutSubstr: "auth logout subscription:claude-code --workspace demo-app",
    },
    {
      text: 'Vault credential "subscription:codex-cli" for adapter "codex-cli" has expired.',
      agent: "codex-cli",
      expectedId: "codex-no-credential",
      logoutSubstr: "auth logout subscription:codex-cli --workspace demo-app",
    },
    {
      text: "Token has expired (invalid_grant)",
      agent: "gemini-cli",
      expectedId: "gemini-no-credential",
      logoutSubstr: "auth logout subscription:gemini-cli --workspace demo-app",
    },
    {
      text: "HTTP 401 Bad credentials",
      agent: "copilot-cli",
      expectedId: "copilot-no-credential",
      logoutSubstr: "auth logout subscription:copilot-cli --workspace demo-app",
    },
    {
      text: "invalid_api_key: API key expired",
      agent: "antigravity-cli",
      expectedId: "antigravity-keyring-limitation",
      logoutSubstr: "auth logout apikey:antigravity-cli --workspace demo-app",
    },
    {
      text: 'Vault credential "apikey:my-local" for adapter "openai-compatible" has expired.',
      agent: "my-local",
      expectedId: "openai-compatible-config",
      logoutSubstr: "auth logout apikey:my-local --workspace demo-app",
    },
  ];

  for (const tc of cases) {
    const items = diagnoseLdcaIssue(tc.text, { workspaceSlug: "demo-app", agent: tc.agent });
    const card = items.find((i) => i.id === tc.expectedId);
    assert.ok(card, `Expected card ${tc.expectedId} for ${tc.agent}`);
    assert.match(card.title, /expired or (?:was|were) revoked/i);
    assert.ok(
      card.commands.some((c) => c.command.includes(tc.logoutSubstr)),
      `Expected logout command containing "${tc.logoutSubstr}"`
    );
  }
});
