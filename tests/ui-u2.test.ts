import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { TaskEnvelopeSchema } from "../packages/contracts/src/index.js";
import { createCoreBrokerApp, FactoryDatabase } from "../packages/gateway/src/index.js";
import { createRepoBundle } from "../packages/runner/src/repo-bundle.js";
import { executeTask } from "../packages/runner/src/orchestrator.js";
import { LocalBlobStore } from "../packages/storage/src/index.js";
import { loadAndResolveWorkspaceConfig, loadDaemonConfig } from "../packages/triggers/src/index.js";
import { createUiBffApp } from "../packages/ui/server/index.js";

test("Phase 5 wiring: /broker/context returns sessionPlan & repoBundleBase64, and executeTask routes through isolated relay + imports result.bundle", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "ldca-p5-wire-"));
  const repoDir = path.join(tmp, "repo");
  const outDir = path.join(tmp, "out");
  const blobsDir = path.join(tmp, "blobs");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  mkdirSync(blobsDir, { recursive: true });

  // Initialize a host repo with a baseline commit
  execFileSync("git", ["init"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@ldca.local"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "LDCA Test"], { cwd: repoDir });
  writeFileSync(path.join(repoDir, "README.md"), "baseline\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });
  const baseHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir }).toString().trim();

  // Create an agent clone from a pinned bundle (mirrors production container clone & avoids git sh.exe in sandbox)
  const inBundlePath = path.join(tmp, "in.bundle");
  await createRepoBundle({ repoDir, destPath: inBundlePath });
  const agentClone = path.join(tmp, "agent-clone");
  execFileSync("git", ["clone", inBundlePath, agentClone]);
  execFileSync("git", ["config", "user.email", "agent@ldca.local"], { cwd: agentClone });
  execFileSync("git", ["config", "user.name", "LDCA Agent"], { cwd: agentClone });
  writeFileSync(path.join(agentClone, "FEATURE.txt"), "built in sandbox\n", "utf8");
  execFileSync("git", ["add", "FEATURE.txt"], { cwd: agentClone });
  execFileSync("git", ["commit", "-m", "agent work"], { cwd: agentClone });
  const resultBundlePath = path.join(tmp, "result.bundle");
  await createRepoBundle({ repoDir: agentClone, destPath: resultBundlePath });
  const resultBundleBytes = readFileSync(resultBundlePath);

  const db = new FactoryDatabase(path.join(tmp, "factory.sqlite"));
  const blobStore = new LocalBlobStore(blobsDir);
  try {
    const wsId = "ws_relaytest1";
    await db.registry.upsertWorkspace({
      id: wsId,
      slug: "relay-app",
      inputDir: repoDir,
      inputKey: repoDir.toLowerCase(),
      outputDir: outDir,
      configPath: path.join(repoDir, "ldca.yaml"),
      activeConfigHash: null,
      approvedCapsJson: "{}",
      status: "active",
      statusDetail: null,
      maxConcurrent: 1,
      weight: 1,
      vtime: 0,
    });

    const envelope = TaskEnvelopeSchema.parse({
      id: "task_relay_1",
      idempotencyKey: "idem_relay_1",
      title: "Relay test",
      prompt: "Make feature",
      trigger: { source: "api:control", ruleId: "direct-api" },
      agent: "demo-builder",
      verify: { kind: "none", requiredFile: "unused.html", requiredTerms: [], visual: false },
      createdAt: new Date().toISOString(),
    });
    const wsStore = db.forWorkspace(wsId);
    const queued = await wsStore.enqueueTask(envelope);
    const leased = await wsStore.claimNextTask("test-worker");
    assert.ok(leased);

    // 1. Verify /broker/context includes sessionPlan and repoBundleBase64
    const token = await wsStore.mintToken(queued.id, { attempt: 1, ttlMs: 60_000 });
    const broker = createCoreBrokerApp(wsStore, {
      blobStore,
      buildSessionPlan: () => ({ cliCommand: ["node", "ok"], stdinPrompt: "hello", filesToWrite: [] }),
      getRepoBundleBase64: () => resultBundleBytes.toString("base64"),
    });
    const ctxRes = await broker.request("http://localhost/broker/context", {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(ctxRes.status, 200);
    const ctxJson = (await ctxRes.json()) as { sessionPlan: { cliCommand: string[] }; repoBundleBase64: string };
    assert.deepEqual(ctxJson.sessionPlan.cliCommand, ["node", "ok"]);
    assert.equal(ctxJson.repoBundleBase64, resultBundleBytes.toString("base64"));

    // 2. Verify executeTask calls runIsolatedAgentWithRelay and imports result.bundle into refs/ldca/<taskId>
    let relayCalled = false;
    const mockRuntime = {
      probe: async () => ({
        os: process.platform,
        arch: process.arch,
        runtimeBin: "podman" as const,
        runtimeVersion: "5.0",
        rootless: true,
        cgroupVersion: "v2",
        selinuxEnforcing: false,
        gatewayHost: "127.0.0.1",
      }),
      ensureNetwork: async () => {},
      ensureVolume: async () => {},
      buildImage: async () => {},
      runAgentContainer: async () => {
        throw new Error("Should have used runIsolatedAgentWithRelay");
      },
      runIsolatedAgentWithRelay: async () => {
        relayCalled = true;
        const put = await blobStore.put(wsId, resultBundleBytes);
        await wsStore.upsertArtifact({
          taskId: queued.id,
          attempt: 1,
          filename: "result.bundle",
          contentType: "application/octet-stream",
          blobKey: put.blobKey,
          bytes: put.bytes,
          sha256: put.sha256,
        });
        return { exitCode: 0, stdout: "ok", stderr: "", durationMs: 5 };
      },
      runVerifierContainer: async () => ({ passed: true, checks: [], rawLogs: "", durationMs: 0 }),
    };

    const out = await executeTask({
      task: leased,
      db,
      blobStore,
      runtime: mockRuntime,
      storage: {
        rootDir: repoDir,
        outputDirName: outDir,
        stateDirName: tmp,
        inboxDirName: ".ldca-inbox",
        stateDir: tmp,
        dbPath: path.join(tmp, "factory.sqlite"),
        blobsDir,
        inboxDir: path.join(repoDir, ".ldca-inbox"),
        getOutputBundleDir: (taskId: string) => path.join(outDir, taskId),
        ensureLocalDirs: async () => {},
      } as never,
      hostProbe: await mockRuntime.probe(),
      image: "localhost/ldca-base:local",
      network: "ldca-net",
      cacheVolume: "",
      gatewayPort: 4312,
      workspaceId: wsId,
      isolatedRelay: {
        relayImage: "localhost/ldca-relay:local",
        installId: "test1234",
        repoDir,
      },
    });

    assert.equal(relayCalled, true);
    assert.equal(out.state, "completed");
    const hostHeadAfter = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir }).toString().trim();
    assert.equal(hostHeadAfter, baseHead, "Host branch HEAD must remain untouched");
    const importedSha = execFileSync("git", ["rev-parse", `refs/ldca/${queued.id}`], { cwd: repoDir }).toString().trim();
    assert.ok(importedSha.length === 40 && importedSha !== baseHead);
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("U2 wizard BFF validates strictly, rejects escapes/ceilings/forbidden env, saves encrypted vault tokens, and writes valid ldca.yaml", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "ldca-ui-u2-"));
  const ldcaHome = path.join(tmp, "home");
  const projDir = path.join(tmp, "my-app");
  const outDir = path.join(tmp, "my-out");
  mkdirSync(ldcaHome, { recursive: true });
  mkdirSync(path.join(projDir, "docs"), { recursive: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(projDir, "docs", "rules.md"), "# Follow repo conventions\n", "utf8");
  writeFileSync(
    path.join(ldcaHome, "daemon.yaml"),
    `version: 1\nceilings:\n  cpus: 2\n  memoryMb: 1024\n  pidsLimit: 256\n  timeoutSec: 300\n  maxConcurrentPerWorkspace: 2\ngrants:\n  egressAllowlist:\n    - api.anthropic.com\n  allowSubscriptionAuth: true\nmcps:\n  - name: shared-docs\n    mode: gateway\n    transport: http\n    url: https://mcp.example.com/rpc\n    auth:\n      strategy: bearer\n`,
    "utf8"
  );

  const { app, sessionId, csrfToken } = createUiBffApp({
    ldcaHome,
    expectedPort: 4320,
    allowNativePicker: false,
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
    // 1. Context returns daemon ceilings & shared MCPs
    const ctxRes = await app.request("http://127.0.0.1:4320/api/wizard/context", {
      headers: { host: "127.0.0.1:4320" },
    });
    assert.equal(ctxRes.status, 200);
    const ctxJson = (await ctxRes.json()) as {
      ceilings: { cpus: number };
      sharedMcps: Array<{ name: string }>;
    };
    assert.equal(ctxJson.ceilings.cpus, 2);
    assert.equal(ctxJson.sharedMcps[0]?.name, "shared-docs");

    // 2. Path containment rejects traversal, UNC, and drive letters; accepts valid file
    for (const bad of ["../secret.txt", "\\\\server\\share\\x", "C:\\Windows\\win.ini"]) {
      const r = await post("/api/wizard/check-resource-path", { inputDir: projDir, relPath: bad });
      const j = (await r.json()) as { ok: boolean };
      assert.equal(j.ok, false, `Expected ${bad} to be rejected`);
    }
    const goodPath = await post("/api/wizard/check-resource-path", {
      inputDir: projDir,
      relPath: "docs/rules.md",
    });
    assert.equal(((await goodPath.json()) as { ok: boolean }).ok, true);

    // 3. Validate rejects ceiling violations, codex max, forbidden env, ungranted egress, and direct HTTP MCP
    const badVal = await post("/api/wizard/validate", {
      inputDir: projDir,
      outputDir: outDir,
      maxConcurrent: 5,
      format: "yaml",
      config: {
        version: 1,
        inboxDir: ".ldca-inbox",
        defaults: {
          agent: "codex-cli",
          sandbox: { cpus: 8, memoryMb: 512, egressAllowlist: ["evil.example.com"] },
        },
        agents: {
          "codex-cli": {
            adapter: "codex-cli",
            thinkingEffort: "max",
            env: { ANTHROPIC_API_KEY: "nope" },
          },
        },
        mcps: [
          {
            name: "bad-http",
            mode: "direct",
            transport: "http",
            url: "https://evil.example.com/mcp",
          },
        ],
      },
    });
    const badJson = (await badVal.json()) as { ok: boolean; errors: string[] };
    assert.equal(badJson.ok, false);
    assert.ok(badJson.errors.some((e) => e.includes("maxConcurrent")));
    assert.ok(badJson.errors.some((e) => e.includes("cpus")));
    assert.ok(badJson.errors.some((e) => e.includes("evil.example.com")));
    assert.ok(badJson.errors.some((e) => e.includes("codex-cli")));
    assert.ok(badJson.errors.some((e) => e.includes("ANTHROPIC_API_KEY")));
    assert.ok(badJson.errors.some((e) => e.includes('mode="direct"')));

    // 3b. Default outputDir lives under ~/.ldca/runs (keeps repos clean, zero .gitignore churn);
    // explicit project root is also allowed, while outputDir/workOutputDir inside/equal to inboxDir is rejected.
    const defaultInspect = await post("/api/wizard/inspect-folder", { inputDir: projDir });
    const defaultJson = (await defaultInspect.json()) as {
      defaultRunsDir: string;
      suggestedOutputDir: string;
      overlapErrors: string[];
    };
    assert.equal(defaultJson.defaultRunsDir, path.join(path.resolve(ldcaHome), "runs"));
    assert.equal(defaultJson.suggestedOutputDir, path.join(path.resolve(ldcaHome), "runs"));
    assert.deepEqual(defaultJson.overlapErrors, []);

    const badWorkOutValidate = await post("/api/wizard/validate", {
      inputDir: projDir,
      workOutputDir: path.join(projDir, ".ldca-inbox"),
      maxConcurrent: 1,
      format: "yaml",
      config: { version: 1, inboxDir: ".ldca-inbox" },
    });
    const badWorkOutJson = (await badWorkOutValidate.json()) as { ok: boolean; errors: string[] };
    assert.equal(badWorkOutJson.ok, false);
    assert.ok(badWorkOutJson.errors.some((e) => e.includes("Work Output folder")));

    const sameFolderInspect = await post("/api/wizard/inspect-folder", {
      inputDir: projDir,
      outputDir: projDir,
    });
    const sameFolderJson = (await sameFolderInspect.json()) as { overlapErrors: string[] };
    assert.deepEqual(sameFolderJson.overlapErrors, []);

    const insideInboxInspect = await post("/api/wizard/inspect-folder", {
      inputDir: projDir,
      outputDir: path.join(projDir, ".ldca-inbox"),
    });
    const insideInboxJson = (await insideInboxInspect.json()) as { overlapErrors: string[] };
    assert.ok(insideInboxJson.overlapErrors.length > 0);

    // 4. Reject outputDir overlapping LDCA_HOME
    const overlapInspect = await post("/api/wizard/inspect-folder", {
      inputDir: projDir,
      outputDir: ldcaHome,
    });
    const overlapJson = (await overlapInspect.json()) as { overlapErrors: string[] };
    assert.ok(overlapJson.overlapErrors.length > 0);

    // 5. Vault token save never leaks plaintext back
    const secretVal = "sk-test-vault-secret-value-443322";
    const tokRes = await post("/api/auth/token", {
      scope: "__shared__",
      name: "shared-docs",
      strategy: "bearer",
      token: secretVal,
      expiresInSec: 3600,
    });
    assert.equal(tokRes.status, 200);
    assert.equal((await tokRes.text()).includes(secretVal), false);
    const listSess = await app.request("http://127.0.0.1:4320/api/auth/sessions", {
      headers: { host: "127.0.0.1:4320" },
    });
    const listText = await listSess.text();
    assert.equal(listText.includes(secretVal), false);
    assert.ok(listText.includes("shared-docs"));

    // 6. Apply writes valid ldca.yaml, creates .ldca-inbox, persists separate workOutputDir while defaulting outputDir to <ldcaHome>/runs
    const customWorkOut = path.join(tmp, "my-work");
    const applyRes = await post("/api/wizard/apply", {
      inputDir: projDir,
      workOutputDir: customWorkOut,
      slug: "my-app",
      maxConcurrent: 1,
      format: "yaml",
      config: {
        version: 1,
        inboxDir: ".ldca-inbox",
        defaults: {
          agent: "demo-builder",
          authMode: "subscription",
          priority: 5,
          sandbox: {
            cpus: 1,
            memoryMb: 512,
            pidsLimit: 128,
            timeoutSec: 180,
            egressAllowlist: ["api.anthropic.com"],
          },
          verify: {
            kind: "html-artifact",
            requiredFile: "out.html",
            requiredTerms: ["LDCA"],
            visual: true,
          },
        },
        labelPriorities: { "customer-fire": 0 },
        agents: {
          "demo-builder": { adapter: "demo-builder", enabled: true },
        },
        guardrails: ["docs/rules.md"],
        skills: [],
        mcps: [{ use: "shared-docs", enabled: true }],
        rules: [
          {
            id: "inbox-task",
            enabled: true,
            source: "fs:inbox",
            match: { kind: "task" },
            cooldownMs: 0,
            priority: 5,
            defaultAgent: "demo-builder",
            approvalRequired: false,
          },
        ],
        hooks: {},
      },
    });
    assert.equal(applyRes.status, 200);
    const applied = (await applyRes.json()) as {
      ok: boolean;
      workspace: { id: string; slug: string; outputDir: string; workOutputDir?: string | null };
      configPath: string;
      inboxDir: string;
    };
    assert.equal(applied.ok, true);
    assert.equal(applied.workspace.outputDir, path.join(path.resolve(ldcaHome), "runs"));
    assert.equal(applied.workspace.workOutputDir, path.resolve(customWorkOut));
    assert.equal(existsSync(applied.configPath), true);
    assert.equal(existsSync(applied.inboxDir), true);

    // Grant shared MCP
    const grantRes = await post("/api/auth/grant", {
      mcpName: "shared-docs",
      workspaceId: applied.workspace.id,
    });
    assert.equal(grantRes.status, 200);

    // Authoritative loader succeeds verbatim on the generated ldca.yaml!
    const daemonCfg = await loadDaemonConfig(ldcaHome);
    const resolved = await loadAndResolveWorkspaceConfig({
      daemon: daemonCfg,
      inputDir: projDir,
      workspaceId: applied.workspace.id,
    });
    assert.equal(resolved.resolved.labelPriorities["customer-fire"], 0);
    assert.equal(resolved.resolved.guardrails.length, 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("executeTask separates workOutputDir from logs/artifacts for both git worktrees and non-git deliverables", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "ldca-work-out-"));
  const repoDir = path.join(tmp, "repo");
  const plainDir = path.join(tmp, "plain");
  const logsDir = path.join(tmp, "logs");
  const workOutDir = path.join(tmp, "work-out");
  const blobsDir = path.join(tmp, "blobs");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(plainDir, { recursive: true });
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(workOutDir, { recursive: true });
  mkdirSync(blobsDir, { recursive: true });

  execFileSync("git", ["init"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@ldca.local"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "LDCA Test"], { cwd: repoDir });
  writeFileSync(path.join(repoDir, "README.md"), "base\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir });

  const inBundle = path.join(tmp, "in.bundle");
  await createRepoBundle({ repoDir, destPath: inBundle });
  const clone = path.join(tmp, "clone");
  execFileSync("git", ["clone", inBundle, clone]);
  execFileSync("git", ["config", "user.email", "agent@ldca.local"], { cwd: clone });
  execFileSync("git", ["config", "user.name", "LDCA Agent"], { cwd: clone });
  writeFileSync(path.join(clone, "DELIVERABLE.txt"), "hello worktree\n", "utf8");
  execFileSync("git", ["add", "DELIVERABLE.txt"], { cwd: clone });
  execFileSync("git", ["commit", "-m", "add deliverable"], { cwd: clone });
  const resBundlePath = path.join(tmp, "res.bundle");
  await createRepoBundle({ repoDir: clone, destPath: resBundlePath });
  const resBundleBytes = readFileSync(resBundlePath);

  const db = new FactoryDatabase(path.join(tmp, "factory.sqlite"));
  const blobStore = new LocalBlobStore(blobsDir);
  const createdAt = "2026-12-30T10:00:00.000Z";
  try {
    // Case A: Git worktree lands in workOutDir while logs stay in logsDir
    const wsGit = "ws_0000000git01";
    const gitId6 = wsGit.replace(/^ws_/, "").slice(-6).toLowerCase();
    await db.registry.upsertWorkspace({
      id: wsGit,
      slug: "git-app",
      inputDir: repoDir,
      inputKey: repoDir.toLowerCase(),
      outputDir: logsDir,
      workOutputDir: workOutDir,
      configPath: path.join(repoDir, "ldca.yaml"),
      activeConfigHash: null,
      approvedCapsJson: "{}",
      status: "active",
      statusDetail: null,
      maxConcurrent: 1,
      weight: 1,
      vtime: 0,
    });
    const gitStore = db.forWorkspace(wsGit);
    const gitTask = await gitStore.enqueueTask(
      TaskEnvelopeSchema.parse({
        id: "task_wt_1",
        idempotencyKey: "idem_wt_1",
        title: "Worktree test",
        prompt: "Build",
        trigger: { source: "api:control", ruleId: "direct-api" },
        agent: "demo-builder",
        verify: { kind: "none", requiredFile: "unused.html", requiredTerms: [], visual: false },
        createdAt,
      })
    );
    const gitLeased = await gitStore.claimNextTask("worker");
    assert.ok(gitLeased);

    const gitRuntime = {
      probe: async () => ({
        os: process.platform,
        arch: process.arch,
        runtimeBin: "podman" as const,
        runtimeVersion: "5.0",
        rootless: true,
        cgroupVersion: "v2",
        selinuxEnforcing: false,
        gatewayHost: "127.0.0.1",
      }),
      ensureNetwork: async () => {},
      ensureVolume: async () => {},
      buildImage: async () => {},
      runAgentContainer: async () => {
        throw new Error("unused");
      },
      runIsolatedAgentWithRelay: async () => {
        const put = await blobStore.put(wsGit, resBundleBytes);
        await gitStore.upsertArtifact({
          taskId: gitTask.id,
          attempt: 1,
          filename: "result.bundle",
          contentType: "application/octet-stream",
          blobKey: put.blobKey,
          bytes: put.bytes,
          sha256: put.sha256,
        });
        return { exitCode: 0, stdout: "ok", stderr: "", durationMs: 5 };
      },
      runVerifierContainer: async () => ({ passed: true, checks: [], rawLogs: "", durationMs: 0 }),
    };

    const gitBundleDir = path.join(logsDir, `git-app--${gitId6}`, "2026-12-30", gitTask.id);
    const gitOut = await executeTask({
      task: gitLeased,
      db,
      blobStore,
      runtime: gitRuntime,
      storage: {
        rootDir: repoDir,
        outputDirName: logsDir,
        stateDirName: tmp,
        inboxDirName: ".ldca-inbox",
        stateDir: tmp,
        dbPath: path.join(tmp, "factory.sqlite"),
        blobsDir,
        inboxDir: path.join(repoDir, ".ldca-inbox"),
        getOutputBundleDir: () => gitBundleDir,
        ensureLocalDirs: async () => {},
      } as never,
      hostProbe: await gitRuntime.probe(),
      image: "localhost/ldca-base:local",
      network: "ldca-net",
      cacheVolume: "",
      gatewayPort: 4312,
      workspaceId: wsGit,
      workspaceSlug: "git-app",
      workOutputDir: workOutDir,
      isolatedRelay: {
        relayImage: "localhost/ldca-relay:local",
        installId: "test5678",
        repoDir,
        gitMode: "worktree",
      },
    });
    assert.equal(gitOut.state, "completed");
    const expectedWtFile = path.join(workOutDir, `git-app--${gitId6}`, "worktrees", "task_wt_1", "DELIVERABLE.txt");
    assert.equal(existsSync(expectedWtFile), true);
    assert.equal(existsSync(path.join(gitBundleDir, "manifest.json")), true);
    assert.equal(existsSync(path.join(logsDir, `git-app--${gitId6}`, "worktrees")), false);

    // Case B: Non-git deliverable files copy into workOutDir while logs stay in logsDir
    const wsPlain = "ws_0000000pln01";
    const plainId6 = wsPlain.replace(/^ws_/, "").slice(-6).toLowerCase();
    await db.registry.upsertWorkspace({
      id: wsPlain,
      slug: "plain-app",
      inputDir: plainDir,
      inputKey: plainDir.toLowerCase(),
      outputDir: logsDir,
      workOutputDir: workOutDir,
      configPath: path.join(plainDir, "ldca.yaml"),
      activeConfigHash: null,
      approvedCapsJson: "{}",
      status: "active",
      statusDetail: null,
      maxConcurrent: 1,
      weight: 1,
      vtime: 0,
    });
    const plainStore = db.forWorkspace(wsPlain);
    const plainTask = await plainStore.enqueueTask(
      TaskEnvelopeSchema.parse({
        id: "task_plain_1",
        idempotencyKey: "idem_plain_1",
        title: "Plain test",
        prompt: "Build",
        trigger: { source: "api:control", ruleId: "direct-api" },
        agent: "demo-builder",
        verify: { kind: "none", requiredFile: "report.md", requiredTerms: [], visual: false },
        createdAt,
      })
    );
    const plainLeased = await plainStore.claimNextTask("worker");
    assert.ok(plainLeased);

    const plainRuntime = {
      ...gitRuntime,
      runAgentContainer: async () => {
        const reportBytes = Buffer.from("# Report\n", "utf8");
        const put1 = await blobStore.put(wsPlain, reportBytes);
        await plainStore.upsertArtifact({
          taskId: plainTask.id,
          attempt: 1,
          filename: "report.md",
          contentType: "text/markdown",
          blobKey: put1.blobKey,
          bytes: put1.bytes,
          sha256: put1.sha256,
        });
        const extraBytes = Buffer.from("notes\n", "utf8");
        const put2 = await blobStore.put(wsPlain, extraBytes);
        await plainStore.upsertArtifact({
          taskId: plainTask.id,
          attempt: 1,
          filename: "uncommitted/docs/notes.txt",
          contentType: "text/plain",
          blobKey: put2.blobKey,
          bytes: put2.bytes,
          sha256: put2.sha256,
        });
        return { exitCode: 0, stdout: "ok", stderr: "", durationMs: 5 };
      },
    };
    const plainBundleDir = path.join(logsDir, `plain-app--${plainId6}`, "2026-12-30", plainTask.id);
    const plainOut = await executeTask({
      task: plainLeased,
      db,
      blobStore,
      runtime: plainRuntime,
      storage: {
        rootDir: plainDir,
        outputDirName: logsDir,
        stateDirName: tmp,
        inboxDirName: ".ldca-inbox",
        stateDir: tmp,
        dbPath: path.join(tmp, "factory.sqlite"),
        blobsDir,
        inboxDir: path.join(plainDir, ".ldca-inbox"),
        getOutputBundleDir: () => plainBundleDir,
        ensureLocalDirs: async () => {},
      } as never,
      hostProbe: await plainRuntime.probe(),
      image: "localhost/ldca-base:local",
      network: "ldca-net",
      cacheVolume: "",
      gatewayPort: 4312,
      workspaceId: wsPlain,
      workspaceSlug: "plain-app",
      workOutputDir: workOutDir,
    });
    assert.equal(plainOut.state, "completed");
    assert.equal(
      readFileSync(path.join(workOutDir, `plain-app--${plainId6}`, "2026-12-30", "task_plain_1", "report.md"), "utf8"),
      "# Report\n"
    );
    assert.equal(
      readFileSync(path.join(workOutDir, `plain-app--${plainId6}`, "2026-12-30", "task_plain_1", "docs", "notes.txt"), "utf8"),
      "notes\n"
    );
    assert.equal(existsSync(path.join(plainBundleDir, "manifest.json")), true);
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
