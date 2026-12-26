import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { TaskEnvelopeSchema } from "../packages/contracts/src/index.js";
import { FactoryDatabase } from "../packages/gateway/src/index.js";
import { createRepoBundle, importRepoBundleResult } from "../packages/runner/src/repo-bundle.js";
import { createUiBffApp } from "../packages/ui/server/index.js";

test("U4 runs inspector serves sandboxed HTML with CSP, screenshots, read-only refs/ldca diff, approve, and strict daemon.yaml editor", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "ldca-ui-u4-"));
  const ldcaHome = path.join(tmp, "home");
  const repoDir = path.join(tmp, "repo");
  const outDir = path.join(tmp, "out");
  mkdirSync(ldcaHome, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });

  // Prepare host repo + isolated refs/ldca/<taskId> commit (cloned from bundle to avoid Windows sandbox sh.exe)
  execFileSync("git", ["init"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@ldca.local"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "LDCA Test"], { cwd: repoDir });
  writeFileSync(path.join(repoDir, "app.txt"), "v1\n", "utf8");
  execFileSync("git", ["add", "app.txt"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "base"], { cwd: repoDir });
  const baseHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir }).toString().trim();

  const inBundle = path.join(tmp, "in.bundle");
  await createRepoBundle({ repoDir, destPath: inBundle });
  const cloneDir = path.join(tmp, "clone");
  execFileSync("git", ["clone", inBundle, cloneDir]);
  execFileSync("git", ["config", "user.email", "agent@ldca.local"], { cwd: cloneDir });
  execFileSync("git", ["config", "user.name", "LDCA Agent"], { cwd: cloneDir });
  writeFileSync(path.join(cloneDir, "app.txt"), "v2 from agent\n", "utf8");
  execFileSync("git", ["add", "app.txt"], { cwd: cloneDir });
  execFileSync("git", ["commit", "-m", "agent change"], { cwd: cloneDir });
  const outBundle = path.join(tmp, "out.bundle");
  await createRepoBundle({ repoDir: cloneDir, destPath: outBundle });

  const wsId = "ws_01TESTU4ABCDEF";
  const slug = "demo-u4";
  const id6 = wsId.replace(/^ws_/, "").slice(-6).toLowerCase();
  const createdAt = "2026-12-26T12:00:00.000Z";
  const taskId = "task_u4_review1";

  await importRepoBundleResult({ repoDir, resultBundlePath: outBundle, taskId });

  const db = new FactoryDatabase(path.join(ldcaHome, "factory.sqlite"));
  await db.registry.upsertWorkspace({
    id: wsId,
    slug,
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

  const wsStore = db.forWorkspace(wsId);
  const env = TaskEnvelopeSchema.parse({
    id: taskId,
    idempotencyKey: "idem_u4_1",
    title: "Review U4 Artifact",
    prompt: "Render HTML",
    trigger: { source: "fs:inbox", ruleId: "inbox" },
    agent: "demo-builder",
    approvalRequired: true,
    createdAt,
  });
  await wsStore.enqueueTask(env);
  const leased = await wsStore.claimNextTask("worker");
  assert.ok(leased);
  await wsStore.transitionTask({
    taskId,
    leaseEpoch: leased.leaseEpoch,
    allowedFrom: ["provisioning"],
    toState: "awaiting_review",
    message: "Ready for review",
  });
  db.close();

  // Write output bundle (HTML artifact + PNG screenshot + logs + manifest)
  const bundleDir = path.join(outDir, `${slug}--${id6}`, "2026-12-26", taskId);
  mkdirSync(path.join(bundleDir, "artifacts"), { recursive: true });
  mkdirSync(path.join(bundleDir, "screenshots"), { recursive: true });
  writeFileSync(path.join(bundleDir, "logs.txt"), "build ok\n", "utf8");
  writeFileSync(path.join(bundleDir, "summary.md"), "# Summary\n", "utf8");
  writeFileSync(path.join(bundleDir, "manifest.json"), JSON.stringify({ taskId, ok: true }), "utf8");
  writeFileSync(
    path.join(bundleDir, "artifacts", "index.html"),
    "<html><body><h1>Hello</h1><script>alert(1)</script></body></html>",
    "utf8"
  );
  // Minimal PNG signature bytes
  writeFileSync(path.join(bundleDir, "screenshots", "desktop.png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

  const { app, sessionId, csrfToken } = createUiBffApp({
    ldcaHome,
    expectedPort: 4320,
    allowNativePicker: false,
  });

  const post = (p: string, body?: unknown) =>
    app.request(`http://127.0.0.1:4320${p}`, {
      method: "POST",
      headers: {
        host: "127.0.0.1:4320",
        origin: "http://127.0.0.1:4320",
        cookie: `ldca_ui_session=${sessionId}`,
        "x-ldca-csrf": csrfToken,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

  try {
    // 1. Run detail returns bundle + read-only git diff
    const detailRes = await app.request(
      `http://127.0.0.1:4320/api/runs/${taskId}?workspaceId=${wsId}`,
      { headers: { host: "127.0.0.1:4320" } }
    );
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as {
      bundle: { htmlPreviewFile: string; screenshots: string[]; logsText: string };
      gitDiff: { available: boolean; refName: string; diff: string };
    };
    assert.equal(detail.bundle.htmlPreviewFile, "index.html");
    assert.deepEqual(detail.bundle.screenshots, ["desktop.png"]);
    assert.match(detail.bundle.logsText, /build ok/);
    assert.equal(detail.gitDiff.available, true);
    assert.equal(detail.gitDiff.refName, `refs/ldca/${taskId}`);
    assert.match(detail.gitDiff.diff, /v2 from agent/);

    // Host branch HEAD remains completely untouched
    assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoDir }).toString().trim(), baseHead);

    // 2. HTML artifact served with strict sandbox CSP + traversal blocked
    const htmlRes = await app.request(
      `http://127.0.0.1:4320/api/runs/${taskId}/artifact/index.html?workspaceId=${wsId}`,
      { headers: { host: "127.0.0.1:4320" } }
    );
    assert.equal(htmlRes.status, 200);
    const csp = htmlRes.headers.get("content-security-policy") ?? "";
    assert.match(csp, /sandbox/i);
    assert.match(csp, /default-src 'none'/i);
    assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");

    const travRes = await app.request(
      `http://127.0.0.1:4320/api/runs/${taskId}/artifact/..%2Flogs.txt?workspaceId=${wsId}`,
      { headers: { host: "127.0.0.1:4320" } }
    );
    assert.equal(travRes.status, 400);

    // 3. Screenshot served as image/png
    const shotRes = await app.request(
      `http://127.0.0.1:4320/api/runs/${taskId}/screenshot/desktop.png?workspaceId=${wsId}`,
      { headers: { host: "127.0.0.1:4320" } }
    );
    assert.equal(shotRes.status, 200);
    assert.equal(shotRes.headers.get("content-type"), "image/png");

    // 4. Approve transitions awaiting_review -> completed
    const appRes = await post(`/api/runs/${taskId}/approve?workspaceId=${wsId}`);
    assert.equal(appRes.status, 200);
    const appJson = (await appRes.json()) as { task: { state: string } };
    assert.equal(appJson.task.state, "completed");

    // 5. Daemon settings rejects unknown keys (.strict()) and writes valid daemon.yaml atomically
    const badCfg = await post("/api/settings/daemon", { rawYaml: "version: 1\nunknownKey: true\n" });
    assert.equal(badCfg.status, 400);

    const goodCfg = await post("/api/settings/daemon", {
      rawYaml: "version: 1\nconcurrency:\n  maxGlobal: 4\n  maxVisual: 2\n  maxMemoryMb: 8192\n",
    });
    assert.equal(goodCfg.status, 200);
    const savedPath = path.join(ldcaHome, "daemon.yaml");
    assert.equal(existsSync(savedPath), true);
    assert.match(readFileSync(savedPath, "utf8"), /maxGlobal: 4/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
