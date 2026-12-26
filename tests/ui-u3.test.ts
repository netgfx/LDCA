import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AuthSessionManager,
  createMultiWorkspaceHooksApp,
  FactoryDatabase,
  startGatewayServer,
} from "../packages/gateway/src/index.js";
import { loadAndResolveWorkspaceConfig, loadDaemonConfig } from "../packages/triggers/src/index.js";
import { createUiBffApp } from "../packages/ui/server/index.js";

test("U3 launch routes: queue .task.json with label priority, configure hooks, save encrypted secret, and pass signed test pings (GitHub, GitLab, Generic)", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "ldca-ui-u3-"));
  const ldcaHome = path.join(tmp, "home");
  const projDir = path.join(tmp, "repo");
  const outDir = path.join(tmp, "out");
  mkdirSync(ldcaHome, { recursive: true });
  mkdirSync(projDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    path.join(ldcaHome, "daemon.yaml"),
    `version: 1\ngrants:\n  egressAllowlist:\n    - api.anthropic.com\n  allowSubscriptionAuth: true\n`,
    "utf8"
  );

  // Spin up a real multi-workspace Hooks HTTP server on an ephemeral loopback port.
  const dbPath = path.join(ldcaHome, "factory.sqlite");
  const hooksDb = new FactoryDatabase(dbPath);
  const daemonCfg = await loadDaemonConfig(ldcaHome);
  const hooksApp = createMultiWorkspaceHooksApp({
    registry: hooksDb.registry,
    forWorkspace: (wsId) => hooksDb.forWorkspace(wsId),
    resolveWorkspaceConfig: async (wsId, hash) => {
      if (!hash) return null;
      const raw = hooksDb.forWorkspace(wsId).getConfigSnapshotSync(hash);
      if (raw) return JSON.parse(raw);
      const ws = await hooksDb.registry.getWorkspace(wsId);
      return ws ? loadAndResolveWorkspaceConfig({ daemon: daemonCfg, inputDir: ws.inputDir, workspaceId: ws.id }) : null;
    },
    getHookSecret: async (wsId, hookId) => {
      const mgr = new AuthSessionManager(hooksDb, ldcaHome, wsId);
      const tok = await mgr.getValidToken(
        {
          name: `hook:${hookId}`,
          enabled: true,
          mode: "gateway",
          transport: "http",
          headers: {},
          args: [],
          env: {},
          allowedTools: [],
          auth: { strategy: "bearer", refreshSkewSec: 0 },
        },
        Date.now(),
        wsId
      );
      return tok?.ok ? tok.token : null;
    },
  });
  const hooksSrv = await startGatewayServer(hooksApp, "127.0.0.1", 0);

  const { app, sessionId, csrfToken } = createUiBffApp({
    ldcaHome,
    expectedPort: 4320,
    allowNativePicker: false,
    hooksBaseUrlOverride: `http://127.0.0.1:${hooksSrv.port}`,
  });

  const post = (p: string, body: unknown) =>
    app.request(`http://127.0.0.1:4320${p}`, {
      method: "POST",
      headers: {
        host: "127.0.0.1:4320",
        origin: "http://127.0.0.1:4320",
        cookie: `ldca_ui_session=${sessionId}`,
        "x-ldca-csrf": csrfToken,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });

  try {
    // Attach workspace via U2 apply route
    const applyRes = await post("/api/wizard/apply", {
      inputDir: projDir,
      outputDir: outDir,
      slug: "hook-app",
      maxConcurrent: 1,
      format: "yaml",
      config: {
        version: 1,
        inboxDir: ".ldca-inbox",
        defaults: {
          agent: "demo-builder",
          authMode: "subscription",
          priority: 5,
          sandbox: { cpus: 1, memoryMb: 512, pidsLimit: 128, timeoutSec: 180, egressAllowlist: ["api.anthropic.com"] },
          verify: { kind: "html-artifact", requiredFile: "out.html", requiredTerms: ["LDCA"], visual: false },
        },
        labelPriorities: { "sev-alpha": 0 },
        agents: {
          "demo-builder": { adapter: "demo-builder", enabled: true },
          "claude-code": { adapter: "claude-code", enabled: true },
        },
        guardrails: [],
        skills: [],
        mcps: [],
        rules: [
          {
            id: "inbox-task",
            enabled: true,
            source: "fs:inbox",
            match: { kind: "task" },
            cooldownMs: 0,
            priority: 5,
            defaultAgent: "demo-builder",
            allowedAgents: ["demo-builder"],
            approvalRequired: false,
          },
        ],
        hooks: {},
      },
    });
    assert.equal(applyRes.status, 200);
    const { workspace } = (await applyRes.json()) as { workspace: { id: string } };

    // 1. Queue task rejects disallowed agent and computes labelPriority for valid task
    const badAgent = await post(`/api/workspaces/${workspace.id}/queue-task`, {
      title: "Disallowed",
      prompt: "Nope",
      agent: "claude-code",
      labels: [],
    });
    assert.equal(badAgent.status, 400);

    const qRes = await post(`/api/workspaces/${workspace.id}/queue-task`, {
      title: "Urgent Prod Fix",
      prompt: "Fix auth redirect loop",
      agent: "demo-builder",
      labels: ["sev-alpha"],
      verify: { kind: "none", requiredFile: "unused.html", requiredTerms: [], visual: false },
      approvalRequired: false,
    });
    assert.equal(qRes.status, 200);
    const qData = (await qRes.json()) as { ok: boolean; filePath: string; priority: number };
    assert.equal(qData.ok, true);
    assert.equal(qData.priority, 0);
    const written = JSON.parse(readFileSync(qData.filePath, "utf8")) as { kind: string; priority: number; title: string };
    assert.equal(written.kind, "task");
    assert.equal(written.priority, 0);
    assert.equal(written.title, "Urgent Prod Fix");

    // 2. Configure + secret + signed test ping for GitHub, GitLab, and Generic
    for (const provider of ["github", "gitlab", "generic"] as const) {
      const cfgRes = await post(`/api/workspaces/${workspace.id}/configure-hook`, {
        provider,
        hookId: provider,
        label: "agent-ready",
        cooldownMs: 0,
        defaultAgent: "demo-builder",
        approvalRequired: true,
      });
      assert.equal(cfgRes.status, 200, `configure-hook failed for ${provider}`);

      const secretVal = `hook-secret-${provider}-99887766`;
      const secRes = await post(`/api/workspaces/${workspace.id}/hook-secret`, {
        hookId: provider,
        secret: secretVal,
      });
      assert.equal(secRes.status, 200);
      assert.equal((await secRes.text()).includes(secretVal), false);

      // Launch context reflects secret presence without returning plaintext
      const lcRes = await app.request(`http://127.0.0.1:4320/api/workspaces/${workspace.id}/launch-context`, {
        headers: { host: "127.0.0.1:4320" },
      });
      const lcText = await lcRes.text();
      assert.equal(lcText.includes(secretVal), false);
      const lcJson = JSON.parse(lcText) as { hookSecrets: Record<string, { present: boolean }> };
      assert.equal(lcJson.hookSecrets[provider]?.present, true);

      // Fire real signed test ping -> expect 202 accepted from multi-workspace hooks router!
      const pingRes = await post(`/api/workspaces/${workspace.id}/test-hook`, {
        hookId: provider,
        label: "agent-ready",
      });
      assert.equal(pingRes.status, 200, `test-hook BFF status failed for ${provider}`);
      const pingJson = (await pingRes.json()) as {
        ok: boolean;
        status: number;
        response: { accepted?: boolean; taskId?: string };
      };
      assert.equal(pingJson.status, 202, `Expected 202 from hooks server for ${provider}, got ${JSON.stringify(pingJson)}`);
      assert.equal(pingJson.response?.accepted, true);
      assert.ok(pingJson.response?.taskId);
    }

    const storedTasks = await hooksDb.forWorkspace(workspace.id).listTasks({ limit: 50 });
    assert.equal(storedTasks.length, 3, "Expected 3 tasks created across GitHub, GitLab, and Generic test pings");
  } finally {
    await hooksSrv.close();
    hooksDb.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
