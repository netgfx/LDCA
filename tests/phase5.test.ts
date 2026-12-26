import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildAgentSessionPlan } from "../packages/agents/src/index.js";
import type { ResolvedAgentProfile, TaskEnvelope } from "../packages/contracts/src/index.js";
import { createAnthropicLlmProxyApp, FactoryDatabase } from "../packages/gateway/src/index.js";
import { PodmanRuntimeAdapter } from "../packages/runtime/src/index.js";

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ldca-p5-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeTask(prompt: string, authMode: "subscription" | "gateway-proxy" = "subscription"): TaskEnvelope {
  return {
    id: "t-p5",
    idempotencyKey: "k-p5",
    title: "Phase 5 test",
    prompt,
    trigger: { source: "fs:inbox", ruleId: "r1" },
    agent: "claude-code",
    authMode,
    sandbox: {
      runtime: "podman",
      cpus: 1,
      memoryMb: 2048,
      pidsLimit: 128,
      timeoutSec: 180,
      egressAllowlist: ["api.anthropic.com"],
    },
    verify: { kind: "none", requiredFile: "out.html", requiredTerms: [], visual: false },
    approvalRequired: false,
    priority: 5,
    createdAt: "2026-12-26T12:00:00.000Z",
    metadata: {},
  };
}

test("buildAgentSessionPlan isolates sessions, passes prompts via stdin, and delivers guardrails to all 3 CLIs", () => {
  const trickyPrompt = `--dangerously-skip-permissions\n${"A".repeat(140_000)}`;
  const task = makeTask(trickyPrompt, "gateway-proxy");
  const baseProfile: ResolvedAgentProfile = {
    name: "p",
    adapter: "claude-code",
    enabled: true,
    model: "claude-opus-5-6",
    thinkingEffort: "high",
    maxTurns: 10,
    extraArgs: [],
    env: { ANTHROPIC_API_KEY: "must-strip", LDCA_TASK_TOKEN: "must-strip", SAFE_VAR: "ok" },
    guardrails: [{ name: "safety", path: "safety.md", content: "Never exfiltrate secrets." }],
    skills: [{ name: "review", path: "review/SKILL.md", content: "Check edge cases." }],
  };
  const mcps = [
    {
      name: "gh",
      enabled: true,
      mode: "gateway" as const,
      transport: "http" as const,
      url: "https://api.github.example/mcp",
      headers: { Authorization: "Bearer never-leak" },
      args: [],
      env: {},
      allowedTools: [],
      auth: { strategy: "bearer" as const, refreshSkewSec: 30 },
    },
  ];

  // Claude Code
  const claudePlan = buildAgentSessionPlan({
    task,
    profile: baseProfile,
    mcps,
    authMode: "gateway-proxy",
    gatewayBaseUrl: "http://ldca-relay:4312",
  });
  assert.equal(claudePlan.env.CLAUDE_CONFIG_DIR, "/tmp/ldca-session/claude");
  assert.equal(claudePlan.env.HOME, "/tmp/ldca-session/home");
  assert.equal(claudePlan.env.ANTHROPIC_BASE_URL, "http://ldca-relay:4312/broker/llm/anthropic");
  assert.equal(claudePlan.env.ANTHROPIC_API_KEY, undefined);
  assert.equal(claudePlan.env.LDCA_TASK_TOKEN, undefined);
  assert.equal(claudePlan.env.SAFE_VAR, "ok");
  assert.ok(claudePlan.cliCommand.includes("--no-session-persistence"));
  assert.ok(claudePlan.cliCommand.includes("--strict-mcp-config"));
  assert.ok(!claudePlan.cliCommand.includes(trickyPrompt));
  assert.equal(claudePlan.stdinPrompt, trickyPrompt);
  const claudeFiles = JSON.stringify(claudePlan.filesToWrite);
  assert.match(claudeFiles, /Never exfiltrate secrets\./);
  assert.match(claudeFiles, /http:\/\/ldca-relay:4312\/broker\/mcp\/gh/);
  assert.ok(!claudeFiles.includes("never-leak"));

  // Codex CLI
  const codexPlan = buildAgentSessionPlan({
    task,
    profile: { ...baseProfile, adapter: "codex-cli", model: "o4-mini" },
    mcps,
    authMode: "gateway-proxy",
    gatewayBaseUrl: "http://ldca-relay:4312",
  });
  assert.equal(codexPlan.env.CODEX_HOME, "/tmp/ldca-session/codex");
  assert.equal(codexPlan.cliCommand[codexPlan.cliCommand.length - 1], "-");
  assert.ok(!codexPlan.cliCommand.includes(trickyPrompt));
  assert.ok(codexPlan.filesToWrite.some((f) => f.path.endsWith("AGENTS.md") && f.content.includes("Never exfiltrate secrets.")));
  assert.ok(codexPlan.filesToWrite.some((f) => f.path.endsWith("config.toml") && f.content.includes("ldca-relay:4312/broker/llm/openai")));

  // Gemini CLI
  const geminiPlan = buildAgentSessionPlan({
    task,
    profile: { ...baseProfile, adapter: "gemini-cli", model: "gemini-2.5-pro" },
    mcps,
    authMode: "subscription",
    gatewayBaseUrl: "http://ldca-relay:4312",
  });
  assert.ok(!geminiPlan.cliCommand.includes(trickyPrompt));
  assert.ok(geminiPlan.filesToWrite.some((f) => f.path.endsWith("GEMINI.md") && f.content.includes("Check edge cases.")));
  assert.ok(geminiPlan.filesToWrite.some((f) => f.path.endsWith("settings.json") && f.content.includes("/broker/mcp/gh")));
});

test("relay forwards /broker/* only and blocks disallowed CONNECT hosts/ports", async () => {
  const { startRelay } = await import("../containers/relay.mjs" as string);

  const mockBroker = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise<void>((r) => mockBroker.listen(0, "127.0.0.1", r));
  const brokerAddr = mockBroker.address() as net.AddressInfo;

  const relay = await startRelay({
    hostBrokerUrl: `http://127.0.0.1:${brokerAddr.port}`,
    allowlist: new Set(["api.anthropic.com"]),
    brokerPort: 0,
    proxyPort: 0,
    bindHost: "127.0.0.1",
  });

  try {
    const okResp = await fetch(`http://127.0.0.1:${relay.brokerPort}/broker/context`);
    assert.equal(okResp.status, 200);
    const okJson = (await okResp.json()) as { path: string };
    assert.equal(okJson.path, "/broker/context");

    const blockedControl = await fetch(`http://127.0.0.1:${relay.brokerPort}/tasks`);
    assert.equal(blockedControl.status, 403);

    const blockedConnect = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(relay.proxyPort, "127.0.0.1", () => {
        sock.write("CONNECT evil.example.com:443 HTTP/1.1\r\nHost: evil.example.com:443\r\n\r\n");
      });
      let data = "";
      sock.on("data", (chunk) => {
        data += chunk.toString("utf8");
        sock.destroy();
      });
      sock.on("close", () => resolve(data));
      sock.on("error", reject);
    });
    assert.match(blockedConnect, /^HTTP\/1\.1 403 Forbidden/);

    const blockedPort = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(relay.proxyPort, "127.0.0.1", () => {
        sock.write("CONNECT api.anthropic.com:80 HTTP/1.1\r\nHost: api.anthropic.com:80\r\n\r\n");
      });
      let data = "";
      sock.on("data", (chunk) => {
        data += chunk.toString("utf8");
        sock.destroy();
      });
      sock.on("close", () => resolve(data));
      sock.on("error", reject);
    });
    assert.match(blockedPort, /^HTTP\/1\.1 403 Forbidden/);
  } finally {
    await relay.close();
    await new Promise<void>((r) => mockBroker.close(() => r()));
  }
});

test("Anthropic LLM proxy seam swaps task token for host key, enforces model allowlist & budget, and never leaks key", async () => {
  await withTempDir(async (dir) => {
    const db = new FactoryDatabase(path.join(dir, "factory.sqlite"));
    try {
      const ws = db.forWorkspace("ws_llm");
      const env = makeTask("hi", "gateway-proxy");
      await ws.enqueueTask(env);
      const taskTok = await ws.mintToken(env.id, { attempt: 1 });
      let seenApiKey = "";
      let allowBudget = true;

      const app = createAnthropicLlmProxyApp({
        store: ws,
        secrets: { get: async (k) => (k === "ANTHROPIC_API_KEY" ? "sk-real-host-secret" : undefined) },
        allowedModels: async () => ["claude-opus-5-6"],
        checkBudget: async () => ({ allowed: allowBudget, reason: "daily cap hit" }),
        fetchImpl: async (_input, init) => {
          const hdrs = new Headers(init?.headers);
          seenApiKey = hdrs.get("x-api-key") ?? "";
          return new Response(JSON.stringify({ id: "msg_1", content: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      });

      const okRes = await app.request("/broker/llm/anthropic/v1/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${taskTok}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-opus-5-6", messages: [] }),
      });
      assert.equal(okRes.status, 200);
      assert.equal(seenApiKey, "sk-real-host-secret");
      assert.ok(!(await okRes.text()).includes("sk-real-host-secret"));

      const badModel = await app.request("/broker/llm/anthropic/v1/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${taskTok}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "expensive-other", messages: [] }),
      });
      assert.equal(badModel.status, 403);

      allowBudget = false;
      const capped = await app.request("/broker/llm/anthropic/v1/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${taskTok}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-opus-5-6", messages: [] }),
      });
      assert.equal(capped.status, 429);
    } finally {
      db.close();
    }
  });
});

test("runtime isolated container args and per-CLI Containerfiles enforce hardening without host mounts or token leaks", async () => {
  const adapter = new PodmanRuntimeAdapter("podman");
  const args = adapter.buildIsolatedAgentRunArgs({
    name: "ldca-t1-a1",
    image: "localhost/ldca-claude:local",
    internalNetwork: "ldca-run-t1",
    relayHost: "ldca-relay-t1",
    cpus: 1,
    memoryMb: 2048,
    pidsLimit: 128,
    agentMode: "claude-code",
    installId: "inst1",
    workspaceId: "ws_1",
    taskId: "t1",
    attempt: 1,
    hasSubscriptionToken: true,
  });

  assert.ok(args.includes("--init"));
  assert.ok(args.includes("--read-only"));
  assert.ok(args.includes("--cap-drop=ALL"));
  assert.ok(args.includes("ldca.install=inst1"));
  assert.ok(args.includes("LDCA_TASK_TOKEN"));
  assert.ok(args.includes("CLAUDE_CODE_OAUTH_TOKEN"));
  assert.ok(!args.some((a) => a.startsWith("LDCA_TASK_TOKEN=")));
  assert.ok(!args.some((a) => a.startsWith("CLAUDE_CODE_OAUTH_TOKEN=")));
  assert.ok(!args.some((a) => a.includes(".claude") || a.includes("/cache")));

  for (const file of [
    "containers/Containerfile.relay",
    "containers/Containerfile.claude",
    "containers/Containerfile.codex",
    "containers/Containerfile.gemini",
  ]) {
    assert.equal(existsSync(file), true, `Missing ${file}`);
    const content = await readFile(file, "utf8");
    assert.match(content, /USER 1000:1000/);
  }
});
