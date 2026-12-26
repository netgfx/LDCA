import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildProfileEnv, getAgentAdapter } from "../packages/agents/src/index.js";
import {
  AuthSessionManager,
  createGatewayApp,
  FactoryDatabase,
} from "../packages/gateway/src/index.js";
import {
  CriteriaEngine,
  loadFactoryConfig,
  redactFactoryConfig,
} from "../packages/triggers/src/index.js";

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ldca-cfg-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("loads unified YAML config with agent profiles, guardrails, skills, MCP files, and defaults", async () => {
  await withTempDir(async (dir) => {
    await mkdir(path.join(dir, "config/guardrails"), { recursive: true });
    await mkdir(path.join(dir, "config/skills/review"), { recursive: true });
    await mkdir(path.join(dir, "config/mcps"), { recursive: true });

    await writeFile(path.join(dir, "config/guardrails/safety.md"), "Never leak secrets.");
    await writeFile(path.join(dir, "config/guardrails/style.txt"), "Use strict TypeScript.");
    await writeFile(path.join(dir, "config/skills/review/SKILL.md"), "# Review Skill\nCheck edge cases.");
    await writeFile(path.join(dir, "config/system.md"), "You are a careful engineer.");
    await writeFile(
      path.join(dir, "config/mcps/servers.json"),
      JSON.stringify({
        mcpServers: {
          linear: { url: "https://mcp.linear.example/rpc", type: "http" },
          localfs: { command: "npx", args: ["-y", "server-fs"] },
        },
      })
    );

    const yamlPath = path.join(dir, "config/factory.yaml");
    await writeFile(
      yamlPath,
      `
version: 1
defaults:
  agent: architect
  sandbox:
    cpus: 2
    memoryMb: 1024
  verify:
    requiredTerms: ["LDCA", "Security"]
visual:
  enabled: true
  desktopViewport: { width: 1440, height: 900 }
guardrails:
  - "guardrails/safety.md"
skills:
  - "skills/review"
agents:
  architect:
    adapter: claude-code
    model: claude-opus-4-6
    thinkingEffort: high
    temperature: 0.1
    maxTokens: 8192
    maxTurns: 12
    systemPromptFile: "system.md"
    guardrails:
      - "guardrails/style.txt"
    extraArgs: ["--dangerously-skip-permissions"]
    env:
      CUSTOM_FLAG: "1"
      LDCA_TASK_TOKEN: "should-be-blocked"
    mcps: ["github", "linear"]
  restricted:
    adapter: demo-builder
    mcps: []
mcps:
  - name: github
    mode: gateway
    transport: http
    url: https://api.github.example/mcp
    allowedTools: ["list_issues"]
    auth:
      strategy: bearer
      ttlSec: 3600
  - path: "mcps/servers.json"
    mode: gateway
    auth:
      strategy: bearer
rules:
  - id: inbox-rule
    source: fs:inbox
    match: { kind: task }
    defaultAgent: architect
`
    );

    const cfg = await loadFactoryConfig(dir);
    assert.equal(cfg.configPath, yamlPath);
    assert.equal(cfg.defaults.agent, "architect");
    assert.equal(cfg.defaults.sandbox.cpus, 2);
    assert.equal(cfg.defaults.sandbox.memoryMb, 1024);
    assert.equal(cfg.visual.desktopViewport.width, 1440);
    assert.equal(cfg.guardrails.length, 1);
    assert.equal(cfg.skills.length, 1);
    assert.equal(cfg.mcps.length, 3);
    assert.equal(cfg.rules.length, 1);

    const arch = cfg.agents.architect!;
    assert.equal(arch.adapter, "claude-code");
    assert.equal(arch.model, "claude-opus-4-6");
    assert.equal(arch.thinkingEffort, "high");
    assert.equal(arch.temperature, 0.1);
    assert.equal(arch.maxTokens, 8192);
    assert.equal(arch.maxTurns, 12);
    assert.equal(arch.guardrails.length, 2);
    assert.equal(arch.skills.length, 1);
    assert.equal(arch.systemPrompt, "You are a careful engineer.");

    // Verify CLI command composition & reserved env filtering
    const db = new FactoryDatabase(path.join(dir, ".ldca/factory.sqlite"));
    try {
      const engine = new CriteriaEngine(cfg.rules, db, cfg.defaults);
      const ev = engine.evaluate(
        {
          id: "e1",
          source: "fs:inbox",
          receivedAt: new Date().toISOString(),
          payload: { kind: "task", title: "Audit", prompt: "Inspect repo" },
        },
        10_000
      );
      assert.equal(ev.matched, true);
      assert.equal(ev.envelope?.agent, "architect");
      assert.equal(ev.envelope?.sandbox.cpus, 2);
      assert.equal(ev.envelope?.sandbox.memoryMb, 1024);
      assert.deepEqual(ev.envelope?.verify.requiredTerms, ["LDCA", "Security"]);

      const cmd = getAgentAdapter(arch.adapter).buildCliCommand(ev.envelope!, arch);
      assert.ok(cmd.includes("--model"));
      assert.ok(cmd.includes("claude-opus-4-6"));
      assert.ok(cmd.includes("--effort"));
      assert.ok(cmd.includes("high"));
      assert.ok(cmd.includes("--max-turns"));
      assert.ok(cmd.includes("12"));
      assert.ok(cmd.includes("--append-system-prompt"));
      assert.ok(cmd.includes("--dangerously-skip-permissions"));
      const sysPromptIdx = cmd.indexOf("--append-system-prompt") + 1;
      assert.match(cmd[sysPromptIdx]!, /Never leak secrets\./);
      assert.match(cmd[sysPromptIdx]!, /Use strict TypeScript\./);
      assert.match(cmd[sysPromptIdx]!, /Check edge cases\./);

      const env = buildProfileEnv(arch.adapter, arch);
      assert.equal(env.CUSTOM_FLAG, "1");
      assert.equal(env.LDCA_AGENT_MODEL, "claude-opus-4-6");
      assert.equal(env.LDCA_THINKING_EFFORT, "high");
      assert.equal(env.LDCA_TEMPERATURE, "0.1");
      assert.equal(env.LDCA_TASK_TOKEN, undefined);

      const redacted = redactFactoryConfig(cfg);
      assert.deepEqual(redacted.agents.architect?.envKeys, ["CUSTOM_FLAG", "LDCA_TASK_TOKEN"]);
    } finally {
      db.close();
    }
  });
});

test("supports unified JSON config and legacy split rulesFile fallback", async () => {
  await withTempDir(async (dir) => {
    await mkdir(path.join(dir, "config"), { recursive: true });
    await writeFile(
      path.join(dir, "config/rules.yaml"),
      `version: 1\nrules:\n  - id: legacy-r\n    source: fs:inbox\n    match: { kind: task }\n    defaultAgent: demo-builder\n`
    );
    const jsonPath = path.join(dir, "config/factory.json");
    await writeFile(
      jsonPath,
      JSON.stringify({
        version: 1,
        paths: { rulesFile: "config/rules.yaml" },
        agents: {
          "gemini-cli": { model: "gemini-2.5-pro", thinkingEffort: "medium", temperature: 0.3 },
          "codex-cli": { model: "o4-mini", thinkingEffort: "high" },
        },
      })
    );

    const cfg = await loadFactoryConfig(dir, jsonPath);
    assert.equal(cfg.rules.length, 1);
    assert.equal(cfg.rules[0]?.id, "legacy-r");

    const dummyTask = {
      id: "t1",
      idempotencyKey: "k1",
      title: "Test",
      prompt: "Do thing",
      trigger: { source: "fs:inbox", ruleId: "legacy-r" },
      agent: "gemini-cli",
      authMode: "gateway-proxy" as const,
      sandbox: { runtime: "podman" as const, cpus: 1, memoryMb: 512, pidsLimit: 128, timeoutSec: 180, egressAllowlist: [] },
      verify: { kind: "none" as const, requiredFile: "out.html", requiredTerms: [], visual: false },
      approvalRequired: false,
      priority: 5,
      createdAt: new Date().toISOString(),
      metadata: {},
    };
    const gCmd = getAgentAdapter("gemini-cli").buildCliCommand(dummyTask, cfg.agents["gemini-cli"]);
    assert.deepEqual(gCmd, ["gemini", "-p", "Do thing", "--output-format", "stream-json", "-m", "gemini-2.5-pro"]);

    const cCmd = getAgentAdapter("codex-cli").buildCliCommand(dummyTask, cfg.agents["codex-cli"]);
    assert.deepEqual(cCmd, ["codex", "exec", "--json", "-m", "o4-mini", "-c", "model_reasoning_effort=high", "Do thing"]);
  });
});

test("AuthSessionManager encrypts tokens, reuses until expiry, refreshes OAuth, and proxies gateway MCP calls", async () => {
  await withTempDir(async (dir) => {
    await mkdir(path.join(dir, "config"), { recursive: true });
    const cfgPath = path.join(dir, "config/factory.json");
    await writeFile(
      cfgPath,
      JSON.stringify({
        version: 1,
        agents: {
          "demo-builder": {
            adapter: "demo-builder",
            model: "local-1",
            thinkingEffort: "low",
            temperature: 0,
            mcps: ["github", "localfs"],
          },
          isolated: {
            adapter: "demo-builder",
            mcps: [],
          },
        },
        mcps: [
          {
            name: "github",
            mode: "gateway",
            transport: "http",
            url: "https://mcp.example.test/rpc",
            allowedTools: ["list_issues"],
            auth: {
              strategy: "oauth",
              tokenUrl: "https://oauth.example.test/token",
              ttlSec: 120,
              refreshSkewSec: 10,
            },
          },
          {
            name: "localfs",
            mode: "gateway",
            transport: "stdio",
            command: "npx",
            args: ["-y", "fs"],
            auth: { strategy: "none" },
          },
        ],
        rules: [
          { id: "r1", source: "fs:inbox", match: { kind: "task" }, defaultAgent: "demo-builder" },
        ],
      })
    );

    const cfg = await loadFactoryConfig(dir, cfgPath);
    const stateDir = path.join(dir, ".ldca");
    const db = new FactoryDatabase(path.join(stateDir, "factory.sqlite"));
    const auth = new AuthSessionManager(db, stateDir);

    const origFetch = globalThis.fetch;
    let upstreamCalls = 0;
    let refreshCalls = 0;
    const seenAuthHeaders: string[] = [];
    let forceUpstream401 = false;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://oauth.example.test/token") {
        refreshCalls++;
        return new Response(
          JSON.stringify({
            access_token: "rotated-secret-tok",
            refresh_token: "rotated-refresh-tok",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url === "https://mcp.example.test/rpc") {
        upstreamCalls++;
        const hdrs = new Headers(init?.headers);
        seenAuthHeaders.push(hdrs.get("authorization") ?? "");
        if (forceUpstream401) {
          return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
        }
        return new Response(JSON.stringify({ jsonrpc: "2.0", result: { ok: true } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    try {
      const githubMcp = cfg.mcps.find((m) => m.name === "github")!;
      // 1. Encryption at rest & expiry lifecycle
      const t0 = 1_700_000_000_000;
      auth.setToken("github", "oauth", "initial-secret-tok", {
        expiresInSec: 120,
        refreshToken: "initial-refresh-tok",
        nowMs: t0,
      });
      const stored = db.getAuthSession("shared", "github")!;
      assert.ok(!stored.secretEnc.includes("initial-secret-tok"));

      const reused = await auth.getValidToken(githubMcp, t0 + 30_000);
      assert.equal(reused?.ok, true);
      if (reused?.ok) {
        assert.equal(reused.source, "cache");
        assert.equal(reused.token, "initial-secret-tok");
      }
      assert.equal(refreshCalls, 0);

      // Expired (within skew) triggers a single OAuth refresh and caches the new token
      const refreshed = await auth.getValidToken(githubMcp, t0 + 115_000);
      assert.equal(refreshed?.ok, true);
      if (refreshed?.ok) {
        assert.equal(refreshed.source, "oauth");
        assert.equal(refreshed.token, "rotated-secret-tok");
      }
      assert.equal(refreshCalls, 1);

      // 2. Gateway endpoints & proxy
      const criteria = new CriteriaEngine(cfg.rules, db, cfg.defaults);
      const app = createGatewayApp(db, criteria, {
        config: cfg,
        authManager: auth,
        buildCliCommand: (task, profile) => getAgentAdapter(profile.adapter).buildCliCommand(task, profile),
      });

      const cfgResp = await app.request("/config");
      assert.equal(cfgResp.status, 200);
      const cfgJson = (await cfgResp.text());
      assert.ok(!cfgJson.includes("rotated-secret-tok"));

      const authResp = await app.request("/auth/status");
      assert.equal(authResp.status, 200);
      const authText = await authResp.text();
      assert.ok(!authText.includes("rotated-secret-tok"));

      const ev = criteria.evaluate({
        id: "e-mcp",
        source: "fs:inbox",
        receivedAt: new Date().toISOString(),
        payload: { kind: "task", title: "MCP test", prompt: "Call tool" },
      });
      assert.equal(ev.matched, true);
      db.enqueueTask(ev.envelope!);
      const tok = db.mintTaskToken(ev.envelope!.id);
      const hdr = { authorization: `Bearer ${tok}`, "content-type": "application/json" };

      const ctxResp = await app.request("/broker/context", { headers: hdr });
      assert.equal(ctxResp.status, 200);
      const ctxBody = (await ctxResp.json()) as {
        agentConfig: { model: string; thinkingEffort: string };
        mcps: Array<{ name: string; gatewayPath: string }>;
      };
      assert.equal(ctxBody.agentConfig.model, "local-1");
      assert.equal(ctxBody.agentConfig.thinkingEffort, "low");
      assert.equal(ctxBody.mcps.length, 2);
      assert.equal(ctxBody.mcps[0]?.gatewayPath, "/broker/mcp/github");

      // Allowed tool succeeds and injects cached auth header
      const okCall = await app.request("/broker/mcp/github", {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_issues" } }),
      });
      assert.equal(okCall.status, 200);
      assert.equal(upstreamCalls, 1);
      assert.equal(seenAuthHeaders[0], "Bearer rotated-secret-tok");

      // Disallowed tool blocked before upstream call
      const blockedCall = await app.request("/broker/mcp/github", {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "delete_repo" } }),
      });
      assert.equal(blockedCall.status, 403);
      assert.equal(upstreamCalls, 1);

      // stdio gateway MCP returns 501 clearly
      const stdioCall = await app.request("/broker/mcp/localfs", {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }),
      });
      assert.equal(stdioCall.status, 501);

      // Upstream 401 invalidates cached token so next request prompts/re-auths once
      forceUpstream401 = true;
      const unauthCall = await app.request("/broker/mcp/github", {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "list_issues" } }),
      });
      assert.equal(unauthCall.status, 401);
      assert.equal(db.getAuthSession("shared", "github"), null);

      const missingCall = await app.request("/broker/mcp/github", {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "list_issues" } }),
      });
      assert.equal(missingCall.status, 401);
      const missingJson = (await missingCall.json()) as { error: string; hint: string };
      assert.equal(missingJson.error, "auth_required");
      assert.match(missingJson.hint, /auth login github/);
    } finally {
      globalThis.fetch = origFetch;
      db.close();
    }
  });
});
