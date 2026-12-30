import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { getAgentAdapter } from "../packages/agents/src/index.js";
import {
  AuthSessionManager,
  createBrokerApp,
  createControlApp,
  createHooksApp,
  FactoryDatabase,
} from "../packages/gateway/src/index.js";
import {
  CriteriaEngine,
  extractEventLabels,
  loadFactoryConfig,
  matchesCriteria,
  readInboxEvents,
  resolveEventPriority,
} from "../packages/triggers/src/index.js";

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ldca-p0-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("B1: split listeners isolate broker from control/hooks and enforce control token & Origin rejection", async () => {
  await withTempDir(async (dir) => {
    const db = new FactoryDatabase(path.join(dir, "factory.sqlite"));
    try {
      const criteria = new CriteriaEngine([], db);
      const controlApp = createControlApp(db, { controlToken: "secret-admin-token" });
      const hooksApp = createHooksApp(db, criteria);
      const brokerApp = createBrokerApp(db);

      const enq = {
        id: "t-b1",
        idempotencyKey: "k-b1",
        title: "Test",
        prompt: "Test",
        trigger: { source: "fs:inbox", ruleId: "r1" },
        agent: "demo-builder",
        authMode: "subscription" as const,
        sandbox: { runtime: "podman" as const, cpus: 1, memoryMb: 512, pidsLimit: 128, timeoutSec: 180, egressAllowlist: [] },
        verify: { kind: "none" as const, requiredFile: "out.html", requiredTerms: [], visual: false },
        approvalRequired: false,
        priority: 5,
        createdAt: new Date().toISOString(),
        metadata: {},
      };
      db.enqueueTask(enq);
      const taskTok = db.mintTaskToken(enq.id);

      // Broker port does not expose control or hook routes
      assert.equal((await brokerApp.request("/tasks", { headers: { authorization: `Bearer ${taskTok}` } })).status, 404);
      assert.equal((await brokerApp.request("/tasks/t-b1/approve", { method: "POST", headers: { authorization: `Bearer ${taskTok}` } })).status, 404);
      assert.equal((await brokerApp.request("/hooks/github", { method: "POST", body: "{}" })).status, 404);

      // Control port rejects missing/wrong token and any browser Origin header
      assert.equal((await controlApp.request("/tasks")).status, 401);
      assert.equal((await controlApp.request("/tasks", { headers: { authorization: `Bearer ${taskTok}` } })).status, 401);
      assert.equal(
        (await controlApp.request("/tasks", { headers: { authorization: "Bearer secret-admin-token", origin: "https://evil.example" } })).status,
        403
      );
      assert.equal(
        (await controlApp.request("/tasks", { headers: { authorization: "Bearer secret-admin-token" } })).status,
        200
      );

      // Hooks listener serves hook routes only
      assert.equal((await hooksApp.request("/tasks")).status, 404);
    } finally {
      db.close();
    }
  });
});

test("B2, B3, B4, B17: source trust allowlist, cooldown UNIQUE safety, deferred markSeen, and GitHub promptTemplate", async () => {
  await withTempDir(async (dir) => {
    const db = new FactoryDatabase(path.join(dir, "factory.sqlite"));
    try {
      const cfg = await loadFactoryConfig(process.cwd());
      const engine = new CriteriaEngine(cfg.rules, db, cfg.defaults, cfg.labelPriorities);

      // B17: real GitHub webhook payload shape + B2: attempted escalation via payload
      const ghPayload = {
        action: "labeled",
        label: { name: "agent-ready" },
        labels: [{ name: "agent-ready" }, { name: "production-bug" }],
        issue: { number: 42, title: "Crash in checkout", body: "Null pointer on submit" },
        agent: "demo-builder",
        approvalRequired: false,
        authMode: "gateway-proxy",
        sandbox: { cpus: 99, memoryMb: 65536, egressAllowlist: ["evil.example.com"] },
      };

      const first = engine.evaluate(
        { id: "h1", source: "webhook:github", receivedAt: new Date().toISOString(), payload: ghPayload },
        1_000
      );
      assert.equal(first.matched, true);
      assert.equal(first.envelope?.agent, "claude-code"); // webhook cannot override agent
      assert.equal(first.envelope?.approvalRequired, true); // webhook cannot disable approval
      assert.equal(first.envelope?.authMode, "subscription"); // webhook cannot override authMode
      assert.equal(first.envelope?.sandbox.cpus, 1); // webhook cannot widen sandbox
      assert.ok(!first.envelope?.sandbox.egressAllowlist.includes("evil.example.com"));
      assert.equal(first.envelope?.priority, 0); // production-bug -> priority 0
      assert.match(first.envelope?.prompt ?? "", /#42: Crash in checkout/);
      assert.match(first.envelope?.prompt ?? "", /Null pointer on submit/);

      db.enqueueTask(first.envelope!);

      // B3: post-cooldown re-trigger succeeds in SQLite without UNIQUE constraint error
      const second = engine.evaluate(
        { id: "h2", source: "webhook:github", receivedAt: new Date().toISOString(), payload: ghPayload },
        400_000
      );
      assert.equal(second.matched, true);
      assert.notEqual(second.envelope?.idempotencyKey, first.envelope?.idempotencyKey);
      db.enqueueTask(second.envelope!);

      // B4: malformed inbox payload (fails TaskEnvelopeSchema) does NOT consume dedupe key
      const badTitle = engine.evaluate(
        { id: "i1", source: "fs:inbox", receivedAt: new Date().toISOString(), payload: { kind: "task", title: "x", sandbox: { cpus: -1 } }, dedupeSeed: "bad-seed" },
        500_000
      );
      assert.equal(badTitle.matched, true); // clamped negative cpus ignored safely; verify with invalid verify.kind throwing
      const throwingEngine = new CriteriaEngine(cfg.rules, db, cfg.defaults, cfg.labelPriorities);
      assert.throws(() =>
        throwingEngine.evaluate(
          {
            id: "i-bad",
            source: "fs:inbox",
            receivedAt: new Date().toISOString(),
            payload: { kind: "task", title: "Bad", verify: { kind: "bogus" } },
            dedupeSeed: "never-burn-this",
          },
          600_000
        )
      );
      const retryGood = throwingEngine.evaluate(
        {
          id: "i-good",
          source: "fs:inbox",
          receivedAt: new Date().toISOString(),
          payload: { kind: "task", title: "Good now", prompt: "ok" },
          dedupeSeed: "never-burn-this",
        },
        600_001
      );
      assert.equal(retryGood.matched, true);

      // Trusted inbox can tighten sandbox limits, never widen them
      const tight = throwingEngine.evaluate(
        {
          id: "i-tight",
          source: "fs:inbox",
          receivedAt: new Date().toISOString(),
          payload: {
            kind: "task",
            title: "Tight",
            prompt: "ok",
            sandbox: { cpus: 0.5, memoryMb: 256, egressAllowlist: ["api.anthropic.com", "evil.example.com"] },
          },
          dedupeSeed: "tight-seed",
        },
        700_000
      );
      assert.equal(tight.envelope?.sandbox.cpus, 0.5);
      assert.equal(tight.envelope?.sandbox.memoryMb, 256);
      assert.deepEqual(tight.envelope?.sandbox.egressAllowlist, ["api.anthropic.com"]);
    } finally {
      db.close();
    }
  });
});

test("B8, B9, B15: batch MCP rejection, single-flight refresh, version-checked 401 invalidation, decrypt safety, and event provenance", async () => {
  await withTempDir(async (dir) => {
    const cfgPath = path.join(dir, "factory.json");
    await writeFile(
      cfgPath,
      JSON.stringify({
        version: 1,
        mcps: [
          {
            name: "gh",
            mode: "gateway",
            transport: "http",
            url: "https://mcp.test/rpc",
            allowedTools: ["read_issue"],
            auth: {
              strategy: "oauth",
              tokenUrl: "https://oauth.test/token",
              ttlSec: 60,
              refreshSkewSec: 10,
            },
          },
        ],
        rules: [{ id: "r1", source: "fs:inbox", match: { kind: "task" }, defaultAgent: "demo-builder" }],
      })
    );
    const cfg = await loadFactoryConfig(dir, cfgPath);
    const db = new FactoryDatabase(path.join(dir, ".ldca/factory.sqlite"));
    const auth = new AuthSessionManager(db, path.join(dir, ".ldca"));

    const origFetch = globalThis.fetch;
    let refreshCount = 0;
    let upstreamCount = 0;
    globalThis.fetch = (async (url: string | URL | Request) => {
      if (String(url) === "https://oauth.test/token") {
        refreshCount++;
        await new Promise((r) => setTimeout(r, 25));
        return new Response(
          JSON.stringify({ access_token: `tok-v${refreshCount}`, refresh_token: `ref-v${refreshCount}`, expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      upstreamCount++;
      return new Response(JSON.stringify({ jsonrpc: "2.0", result: {} }), { status: 200 });
    }) as typeof fetch;

    try {
      const mcp = cfg.mcps[0]!;
      const t0 = 1_700_000_000_000;
      const initial = auth.setToken("gh", "oauth", "old-tok", { expiresInSec: 60, refreshToken: "old-ref", nowMs: t0 });

      // B9: concurrent refreshes run single-flight (1 call, not 2)
      const [r1, r2] = await Promise.all([
        auth.getValidToken(mcp, t0 + 55_000),
        auth.getValidToken(mcp, t0 + 55_000),
      ]);
      assert.equal(refreshCount, 1);
      assert.equal(r1?.ok && r1.token, "tok-v1");
      assert.equal(r2?.ok && r2.token, "tok-v1");

      // B9: stale version invalidation does NOT delete newer token
      assert.equal(auth.invalidateIfVersion("gh", initial.version), false);
      assert.notEqual(db.getAuthSession("shared", "gh"), null);

      // B9: decrypt error does NOT delete stored session
      const badKeyOrig = process.env.LDCA_SECRET_KEY;
      process.env.LDCA_SECRET_KEY = "wrong-secret-key-for-test";
      try {
        const authWrongKey = new AuthSessionManager(db, path.join(dir, ".ldca"));
        const res = await authWrongKey.getValidToken(mcp, t0 + 60_000);
        assert.equal(res?.ok, false);
        assert.notEqual(db.getAuthSession("shared", "gh"), null);
      } finally {
        if (badKeyOrig === undefined) delete process.env.LDCA_SECRET_KEY;
        else process.env.LDCA_SECRET_KEY = badKeyOrig;
      }

      // B8 & B15 on brokerApp
      const criteria = new CriteriaEngine(cfg.rules, db, cfg.defaults);
      const ev = criteria.evaluate({ id: "e1", source: "fs:inbox", receivedAt: new Date().toISOString(), payload: { kind: "task", title: "T", prompt: "P" } });
      db.enqueueTask(ev.envelope!);
      const tok = db.mintTaskToken(ev.envelope!.id);
      const broker = createBrokerApp(db, { config: cfg, authManager: auth });
      const hdr = { authorization: `Bearer ${tok}`, "content-type": "application/json" };

      const batchRes = await broker.request("/broker/mcp/gh", {
        method: "POST",
        headers: hdr,
        body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "delete_all" } }]),
      });
      assert.equal(batchRes.status, 400);
      assert.equal(upstreamCount, 0);

      // B15: container cannot spoof verify_pass or source="verifier"
      const spoofKind = await broker.request("/broker/events", {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({ source: "verifier", kind: "verify_pass", message: "fake pass" }),
      });
      assert.equal(spoofKind.status, 403);

      const spoofSource = await broker.request("/broker/events", {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({ source: "verifier", kind: "info", message: "ok" }),
      });
      assert.equal(spoofSource.status, 200);
      const events = db.listEvents(ev.envelope!.id);
      const last = events[events.length - 1]!;
      assert.equal(last.source, "agent");
    } finally {
      globalThis.fetch = origFetch;
      db.close();
    }
  });
});

test("B10, B11, and labelPriorities: guardrails reach all CLIs, bad inbox files quarantine cleanly, and labels resolve 0-9", async () => {
  await withTempDir(async (dir) => {
    await writeFile(path.join(dir, "bad.task.json"), "{ not valid json");
    await writeFile(path.join(dir, "good.task.json"), JSON.stringify({ kind: "task", title: "Valid", prompt: "Do it", labels: ["bug"] }));

    const quarantined: string[] = [];
    const events = await readInboxEvents(dir, {
      onQuarantine: (q) => quarantined.push(q.filename),
    });
    assert.deepEqual(quarantined, ["bad.task.json"]);
    assert.equal(events.length, 1);
    assert.equal(events[0]?.payload.title, "Valid");

    // B10: gemini-cli & codex-cli include guardrails; codex-cli rejects thinkingEffort="max"
    const task = {
      id: "t1",
      idempotencyKey: "k1",
      title: "T",
      prompt: "Fix bug",
      trigger: { source: "fs:inbox", ruleId: "r1" },
      agent: "gemini-cli",
      authMode: "subscription" as const,
      sandbox: { runtime: "podman" as const, cpus: 1, memoryMb: 512, pidsLimit: 128, timeoutSec: 180, egressAllowlist: [] },
      verify: { kind: "none" as const, requiredFile: "out.html", requiredTerms: [], visual: false },
      approvalRequired: false,
      priority: 5,
      createdAt: new Date().toISOString(),
      metadata: {},
    };
    const profile = {
      name: "guarded",
      adapter: "gemini-cli" as const,
      enabled: true,
      extraArgs: [],
      env: {},
      guardrails: [{ name: "safety", path: "safety.md", content: "No secrets." }],
      skills: [],
    };
    const gemCmd = getAgentAdapter("gemini-cli").buildCliCommand(task, profile);
    assert.match(gemCmd[2]!, /No secrets\./);
    assert.match(gemCmd[2]!, /Fix bug/);

    const codCmd = getAgentAdapter("codex-cli").buildCliCommand(task, { ...profile, adapter: "codex-cli", thinkingEffort: "high" });
    assert.match(codCmd[codCmd.length - 1]!, /No secrets\./);
    assert.throws(() =>
      getAgentAdapter("codex-cli").buildCliCommand(task, { ...profile, adapter: "codex-cli", thinkingEffort: "max" })
    );

    // labelPriorities extraction & override resolution
    assert.deepEqual(
      extractEventLabels({
        labels: ["Docs", { name: "Bug" }],
        label: { name: "production-bug" },
        issue: { labels: [{ name: "agent-ready" }, { name: "High" }] },
        object_attributes: { labels: [{ title: "customer-escalation" }] },
      }).sort(),
      ["agent-ready", "bug", "customer-escalation", "docs", "high", "production-bug"]
    );
    // matchesCriteria handles GitHub object label arrays via `has` (exact) and `contains` (substring)
    assert.equal(
      matchesCriteria(
        { action: "edited", issue: { labels: [{ name: "agent-ready" }, { name: "bug" }] } },
        { action: { in: ["labeled", "opened", "edited"] }, "issue.labels": { has: "agent-ready" } }
      ).ok,
      true
    );
    assert.equal(
      matchesCriteria(
        { action: "edited", issue: { labels: [{ name: "not-agent-ready" }] } },
        { action: { in: ["labeled", "opened", "edited"] }, "issue.labels": { has: "agent-ready" } }
      ).ok,
      false
    );
    assert.equal(
      matchesCriteria(
        { action: "edited", issue: { labels: [{ name: "agent-ready" }] } },
        { "issue.labels": { contains: "agent" } }
      ).ok,
      true
    );
    assert.equal(resolveEventPriority(5, ["docs", "bug"]), 1);
    assert.equal(resolveEventPriority(5, ["production-bug", "bug"]), 0);
    assert.equal(resolveEventPriority(5, ["bug"], { bug: 0 }), 0);
    assert.equal(resolveEventPriority(5, ["customer-escalation"], { "customer-escalation": 0 }), 0);
  });
});
