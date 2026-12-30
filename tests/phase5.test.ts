import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { buildAgentSessionPlan } from "../packages/agents/src/index.js";
import { DaemonConfigSchema, type ResolvedAgentProfile, type TaskEnvelope } from "../packages/contracts/src/index.js";
import { writeArtifactBundle } from "../packages/artifacts/src/index.js";
import { createAnthropicLlmProxyApp, createCoreBrokerApp, FactoryDatabase } from "../packages/gateway/src/index.js";
import { createTaskWorktree, sanitizeLocalBranchName } from "../packages/runner/src/repo-bundle.js";
import { PodmanRuntimeAdapter } from "../packages/runtime/src/index.js";
import { LocalBlobStore } from "../packages/storage/src/index.js";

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

  // Antigravity CLI (`agy`)
  const agyPlan = buildAgentSessionPlan({
    task,
    profile: { ...baseProfile, adapter: "antigravity-cli", model: "Gemini 4 Neon (High)", thinkingEffort: "high" },
    mcps,
    authMode: "subscription",
    gatewayBaseUrl: "http://ldca-relay:4312",
  });
  assert.equal(agyPlan.cliCommand[0], "agy");
  assert.ok(agyPlan.cliCommand.includes("-p"));
  assert.ok(agyPlan.cliCommand.includes("--dangerously-skip-permissions"));
  assert.ok(agyPlan.cliCommand.includes("--model"));
  assert.ok(agyPlan.cliCommand.includes("--effort"));
  assert.ok(!agyPlan.cliCommand.includes(trickyPrompt));
  assert.equal(agyPlan.stdinPrompt, trickyPrompt);
  assert.ok(agyPlan.filesToWrite.some((f) => f.path.endsWith("mcp_config.json") && f.content.includes("/broker/mcp/gh")));
  assert.ok(agyPlan.filesToWrite.some((f) => f.path.endsWith("antigravity-cli/settings.json")));
  assert.ok(agyPlan.filesToWrite.some((f) => f.path.endsWith("GEMINI.md") && f.content.includes("Never exfiltrate secrets.")));
  assert.ok(!JSON.stringify(agyPlan.filesToWrite).includes("never-leak"));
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
    relayIp: "10.89.0.2",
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
  assert.ok(args.includes("--pull=never"));
  assert.ok(args.includes("--add-host"));
  assert.ok(args.includes("ldca-relay-t1:10.89.0.2"));
  assert.ok(args.includes("LDCA_GATEWAY_URL=http://10.89.0.2:4312"));
  assert.ok(args.includes("HTTP_PROXY=http://10.89.0.2:8888"));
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
    "containers/Containerfile.antigravity",
  ]) {
    assert.equal(existsSync(file), true, `Missing ${file}`);
    const content = await readFile(file, "utf8");
    assert.match(content, /USER 1000:1000/);
  }
});

test("broker /broker/artifact preservePath and writeArtifactBundle persist nested uncommitted files into outputDir", async () => {
  await withTempDir(async (dir) => {
    const db = new FactoryDatabase(path.join(dir, "factory.sqlite"));
    const blobStore = new LocalBlobStore(path.join(dir, "blobs"));
    try {
      const ws = db.forWorkspace("ws_nested");
      const env = makeTask("summarize");
      await ws.enqueueTask(env);
      const taskTok = await ws.mintToken(env.id, { attempt: 1 });
      const broker = createCoreBrokerApp(ws, { blobStore });

      const badRes = await broker.request("/broker/artifact", {
        method: "POST",
        headers: { authorization: `Bearer ${taskTok}`, "content-type": "application/json" },
        body: JSON.stringify({
          filename: "../escape.md",
          preservePath: true,
          contentType: "text/markdown",
          contentBase64: Buffer.from("nope").toString("base64"),
        }),
      });
      assert.equal(badRes.status, 400);

      const content = Buffer.from("# Project Summary\n", "utf8");
      const okRes = await broker.request("/broker/artifact", {
        method: "POST",
        headers: { authorization: `Bearer ${taskTok}`, "content-type": "application/json" },
        body: JSON.stringify({
          filename: "uncommitted/docs/PROJECT_SUMMARY.md",
          preservePath: true,
          contentType: "text/markdown; charset=utf-8",
          contentBase64: content.toString("base64"),
        }),
      });
      assert.equal(okRes.status, 200);
      const okJson = (await okRes.json()) as { filename: string; blobKey: string; bytes: number; sha256: string };
      assert.equal(okJson.filename, "uncommitted/docs/PROJECT_SUMMARY.md");

      const bundleDir = path.join(dir, "out", env.id);
      const manifest = await writeArtifactBundle({
        bundleDir,
        task: env,
        state: "awaiting_review",
        image: "localhost/ldca-claude:local",
        hostPlatform: "win32/x64",
        startedAt: "2026-12-28T08:00:00.000Z",
        finishedAt: "2026-12-28T08:01:00.000Z",
        durationMs: 60_000,
        exitCode: 0,
        rawLogs: "ok\n",
        events: [],
        stagedArtifacts: [
          {
            filename: okJson.filename,
            contentType: "text/markdown; charset=utf-8",
            content: (await blobStore.get(okJson.blobKey))!,
            bytes: okJson.bytes,
            sha256: okJson.sha256,
          },
        ],
        verification: { passed: true, checks: [], rawLogs: "", durationMs: 0 },
      });

      const exportedPath = path.join(bundleDir, "artifacts", "uncommitted", "docs", "PROJECT_SUMMARY.md");
      assert.equal(existsSync(exportedPath), true);
      assert.equal(await readFile(exportedPath, "utf8"), "# Project Summary\n");
      assert.equal(manifest.artifacts[0]?.filename, "uncommitted/docs/PROJECT_SUMMARY.md");
      assert.match(await readFile(path.join(bundleDir, "summary.md"), "utf8"), /artifacts\/uncommitted\/docs\/PROJECT_SUMMARY\.md/);
    } finally {
      db.close();
    }
  });
});

test("runtime.gitMode defaults to worktree and createTaskWorktree materializes a real branch + worktree with patch applied without touching main", async () => {
  assert.equal(DaemonConfigSchema.parse({}).runtime.gitMode, "worktree");
  assert.equal(DaemonConfigSchema.parse({ runtime: { gitMode: "isolated-ref" } }).runtime.gitMode, "isolated-ref");

  assert.equal(sanitizeLocalBranchName("ldca/issue-7"), "ldca/issue-7");
  assert.equal(sanitizeLocalBranchName("main"), null);
  assert.equal(sanitizeLocalBranchName("master"), null);
  assert.equal(sanitizeLocalBranchName("../bad"), null);
  assert.equal(sanitizeLocalBranchName("foo.lock"), null);

  await withTempDir(async (dir) => {
    const repoDir = path.join(dir, "repo");
    const wtDir = path.join(dir, "out", "worktrees", "task_wt_1");
    execFileSync("git", ["init", "-b", "main", repoDir]);
    execFileSync("git", ["config", "user.email", "test@ldca.local"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "LDCA Test"], { cwd: repoDir });
    writeFileSync(path.join(repoDir, "README.md"), "hello\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir }).toString().trim();

    const patchPath = path.join(dir, "patch.diff");
    writeFileSync(
      patchPath,
      [
        "diff --git a/docs/SUMMARY.md b/docs/SUMMARY.md",
        "new file mode 100644",
        "index 0000000..1111111",
        "--- /dev/null",
        "+++ b/docs/SUMMARY.md",
        "@@ -0,0 +1,2 @@",
        "+# Summary",
        "+Works in worktree!",
        "",
      ].join("\n"),
      "utf8"
    );

    const wt = await createTaskWorktree({
      repoDir,
      worktreeDir: wtDir,
      taskId: "task_wt_1",
      commitSha: headSha,
      preferredBranch: "ldca/issue-7",
      patchPath,
    });

    assert.equal(wt.branchName, "ldca/issue-7");
    assert.equal(wt.patchApplied, true);
    assert.equal(existsSync(path.join(wtDir, "docs", "SUMMARY.md")), true);
    assert.equal(existsSync(path.join(repoDir, "docs", "SUMMARY.md")), false);
    const branches = execFileSync("git", ["-C", repoDir, "branch", "--list"]).toString();
    assert.match(branches, /ldca\/issue-7/);
    const wtList = execFileSync("git", ["-C", repoDir, "worktree", "list"]).toString();
    assert.ok(wtList.includes("task_wt_1"));
    // Main branch remains checked out and clean
    const currentBranch = execFileSync("git", ["-C", repoDir, "branch", "--show-current"]).toString().trim();
    assert.equal(currentBranch, "main");
    // Clean up worktree registration before temp dir deletion
    execFileSync("git", ["-C", repoDir, "worktree", "remove", "--force", wtDir]);
  });
});
