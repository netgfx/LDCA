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

  const configHash = "cfg_u4_hash1";
  const db = new FactoryDatabase(path.join(ldcaHome, "factory.sqlite"));
  await db.registry.upsertWorkspace({
    id: wsId,
    slug,
    inputDir: repoDir,
    inputKey: repoDir.toLowerCase(),
    outputDir: outDir,
    configPath: path.join(repoDir, "ldca.yaml"),
    activeConfigHash: configHash,
    approvedCapsJson: "{}",
    status: "active",
    statusDetail: null,
    maxConcurrent: 1,
    weight: 1,
    vtime: 0,
  });

  const wsStore = db.forWorkspace(wsId);
  await wsStore.saveConfigSnapshot(
    configHash,
    JSON.stringify({
      configHash,
      resolved: {
        defaults: {
          agent: "demo-builder",
          authMode: "subscription",
          priority: 5,
          sandbox: {
            runtime: "podman",
            cpus: 1,
            memoryMb: 512,
            pidsLimit: 128,
            timeoutSec: 180,
            egressAllowlist: ["api.anthropic.com"],
          },
          verify: { kind: "none", requiredFile: "index.html", requiredTerms: [], visual: false },
        },
        agents: {
          "demo-builder": { name: "demo-builder", adapter: "demo-builder", enabled: true },
          "codex-cli": { name: "codex-cli", adapter: "codex-cli", enabled: true },
        },
      },
    })
  );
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
      rawYaml: "version: 1\nruntime:\n  preferred: podman\n  gitMode: isolated-ref\nconcurrency:\n  maxGlobal: 4\n  maxVisual: 2\n  maxMemoryMb: 8192\n",
    });
    assert.equal(goodCfg.status, 200);
    const savedPath = path.join(ldcaHome, "daemon.yaml");
    assert.equal(existsSync(savedPath), true);
    assert.match(readFileSync(savedPath, "utf8"), /maxGlobal: 4/);
    assert.match(readFileSync(savedPath, "utf8"), /gitMode: isolated-ref/);
    // 6. Large stream-json logs preserve head + tail and extract final result + untracked files
    const bigMiddleLine = JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", content: "x".repeat(300 * 1024) }] },
    });
    const bigLogs = [
      "[bootstrap] Starting task in mode=claude-code",
      bigMiddleLine,
      JSON.stringify({
        type: "result",
        is_error: false,
        num_turns: 12,
        duration_ms: 45000,
        total_cost_usd: 1.23,
        stop_reason: "end_turn",
        modelUsage: { "claude-opus-5-6": {} },
        result: "Wrote docs/PROJECT_SUMMARY.md.",
      }),
      "?? docs/PROJECT_SUMMARY.md",
      "[stderr]",
      "Cloning into '/workspace/repo'...",
      "=== VERIFIER CONTAINER (0ms, passed=true) ===",
    ].join("\n");
    writeFileSync(path.join(bundleDir, "logs.txt"), bigLogs, "utf8");
    const bigDetailRes = await app.request(
      `http://127.0.0.1:4320/api/runs/${taskId}?workspaceId=${wsId}`,
      { headers: { host: "127.0.0.1:4320" } }
    );
    assert.equal(bigDetailRes.status, 200);
    const bigDetail = (await bigDetailRes.json()) as {
      bundle: {
        logsText: string;
        logsTruncated: boolean;
        logsTotalBytes: number;
        agentResult: {
          text: string;
          isError: boolean;
          model: string | null;
          numTurns: number | null;
          totalCostUsd: number | null;
          untrackedFiles: string[];
        } | null;
      };
    };
    assert.equal(bigDetail.bundle.logsTruncated, true);
    assert.ok(bigDetail.bundle.logsTotalBytes > 256 * 1024);
    assert.match(bigDetail.bundle.logsText, /^\[bootstrap\] Starting task/);
    assert.match(bigDetail.bundle.logsText, /omitted from middle of logs\.txt/);
    assert.match(bigDetail.bundle.logsText, /VERIFIER CONTAINER/);
    assert.ok(bigDetail.bundle.agentResult);
    assert.equal(bigDetail.bundle.agentResult.text, "Wrote docs/PROJECT_SUMMARY.md.");
    assert.equal(bigDetail.bundle.agentResult.isError, false);
    assert.equal(bigDetail.bundle.agentResult.model, "claude-opus-5-6");
    assert.equal(bigDetail.bundle.agentResult.numTurns, 12);
    assert.deepEqual(bigDetail.bundle.agentResult.untrackedFiles, ["docs/PROJECT_SUMMARY.md"]);

    // 7. Nested uncommitted artifact export is listed recursively and served safely via artifact-file
    const nestedDir = path.join(bundleDir, "artifacts", "uncommitted", "docs");
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(path.join(nestedDir, "PROJECT_SUMMARY.md"), "# Recovered Summary\n", "utf8");
    writeFileSync(path.join(nestedDir, "evil.html"), "<script>alert(1)</script>", "utf8");
    writeFileSync(
      path.join(bundleDir, "artifacts", "uncommitted-manifest.json"),
      JSON.stringify({
        version: 1,
        exportedPrefix: "uncommitted/",
        patchFile: "patch.diff",
        files: [
          {
            path: "docs/PROJECT_SUMMARY.md",
            status: "??",
            bytes: 20,
            sha256: "abc",
            exportedAs: "uncommitted/docs/PROJECT_SUMMARY.md",
          },
        ],
        skipped: [],
      }),
      "utf8"
    );
    const nestedDetailRes = await app.request(
      `http://127.0.0.1:4320/api/runs/${taskId}?workspaceId=${wsId}`,
      { headers: { host: "127.0.0.1:4320" } }
    );
    assert.equal(nestedDetailRes.status, 200);
    const nestedDetail = (await nestedDetailRes.json()) as {
      bundle: {
        artifacts: string[];
        htmlPreviewFile: string | null;
        uncommittedManifest: { files: Array<{ exportedAs: string }> } | null;
      };
    };
    assert.ok(nestedDetail.bundle.artifacts.includes("uncommitted/docs/PROJECT_SUMMARY.md"));
    assert.equal(nestedDetail.bundle.htmlPreviewFile, "index.html");
    assert.equal(
      nestedDetail.bundle.uncommittedManifest?.files[0]?.exportedAs,
      "uncommitted/docs/PROJECT_SUMMARY.md"
    );

    const viewMdRes = await app.request(
      `http://127.0.0.1:4320/api/runs/${taskId}/artifact-file?path=uncommitted%2Fdocs%2FPROJECT_SUMMARY.md&workspaceId=${wsId}`,
      { headers: { host: "127.0.0.1:4320" } }
    );
    assert.equal(viewMdRes.status, 200);
    assert.match(await viewMdRes.text(), /Recovered Summary/);
    assert.match(viewMdRes.headers.get("content-security-policy") ?? "", /sandbox/i);

    // Inline HTML view under uncommitted/ is downgraded to text/plain so scripts never run
    const viewHtmlRes = await app.request(
      `http://127.0.0.1:4320/api/runs/${taskId}/artifact-file?path=uncommitted%2Fdocs%2Fevil.html&workspaceId=${wsId}`,
      { headers: { host: "127.0.0.1:4320" } }
    );
    assert.equal(viewHtmlRes.status, 200);
    assert.match(viewHtmlRes.headers.get("content-type") ?? "", /^text\/plain/);

    // Traversal rejected on artifact-file
    const badRelRes = await app.request(
      `http://127.0.0.1:4320/api/runs/${taskId}/artifact-file?path=..%2Flogs.txt&workspaceId=${wsId}`,
      { headers: { host: "127.0.0.1:4320" } }
    );
    assert.equal(badRelRes.status, 400);

    // 8. Restart task creates a new immutable run with agent override & lineage tracking
    const badRestartKey = await post(`/api/runs/${taskId}/restart?workspaceId=${wsId}`, {
      unknownOption: true,
    });
    assert.equal(badRestartKey.status, 400);

    const badRestartAgent = await post(`/api/runs/${taskId}/restart?workspaceId=${wsId}`, {
      agent: "nonexistent-agent",
    });
    assert.equal(badRestartAgent.status, 400);

    const restart1Res = await post(`/api/runs/${taskId}/restart?workspaceId=${wsId}`, {
      agent: "codex-cli",
      priority: 2,
      approvalRequired: false,
      metadata: { evalSuite: "deepeval-v1" },
    });
    assert.equal(restart1Res.status, 202);
    const restart1 = (await restart1Res.json()) as {
      accepted: boolean;
      restartedFromTaskId: string;
      daemonRunning: boolean;
      task: {
        id: string;
        state: string;
        priority: number;
        envelope: {
          title: string;
          prompt: string;
          agent: string;
          approvalRequired: boolean;
          trigger: { source: string; ruleId: string };
          metadata: Record<string, unknown>;
        };
      };
    };
    assert.equal(restart1.accepted, true);
    assert.equal(restart1.restartedFromTaskId, taskId);
    assert.equal(restart1.daemonRunning, false);
    assert.notEqual(restart1.task.id, taskId);
    assert.equal(restart1.task.state, "queued");
    assert.equal(restart1.task.priority, 2);
    assert.equal(restart1.task.envelope.title, "Review U4 Artifact");
    assert.equal(restart1.task.envelope.prompt, "Render HTML");
    assert.equal(restart1.task.envelope.agent, "codex-cli");
    assert.equal(restart1.task.envelope.approvalRequired, false);
    assert.equal(restart1.task.envelope.trigger.source, "api:restart");
    assert.equal(restart1.task.envelope.metadata.restartedFromTaskId, taskId);
    assert.equal(restart1.task.envelope.metadata.restartRootTaskId, taskId);
    assert.equal(restart1.task.envelope.metadata.evalSuite, "deepeval-v1");

    // Second-hop restart preserves original restartRootTaskId
    const restart2Res = await post(`/api/runs/${restart1.task.id}/restart?workspaceId=${wsId}`, {
      agent: "demo-builder",
      useLatestConfig: false,
    });
    assert.equal(restart2Res.status, 202);
    const restart2 = (await restart2Res.json()) as {
      task: { id: string; envelope: { metadata: Record<string, unknown> } };
    };
    assert.equal(restart2.task.envelope.metadata.restartedFromTaskId, restart1.task.id);
    assert.equal(restart2.task.envelope.metadata.restartRootTaskId, taskId);

    // Original completed task remains immutable
    const origCheck = await app.request(
      `http://127.0.0.1:4320/api/runs/${taskId}?workspaceId=${wsId}`,
      { headers: { host: "127.0.0.1:4320" } }
    );
    const origJson = (await origCheck.json()) as { task: { state: string; envelope: { agent: string } } };
    assert.equal(origJson.task.state, "completed");
    assert.equal(origJson.task.envelope.agent, "demo-builder");

    // 9. live.log takes precedence over logs.txt and streams parsed thinking/tools live
    const liveLogPath = path.join(bundleDir, "live.log");
    writeFileSync(
      liveLogPath,
      [
        JSON.stringify({ type: "system", subtype: "thinking_tokens", estimated_tokens: 88 }),
        JSON.stringify({
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", id: "t1", name: "Read", input: { file_path: "README.md" } },
            ],
          },
        }),
      ].join("\n") + "\n",
      "utf8"
    );
    const liveRes = await app.request(
      `http://127.0.0.1:4320/api/runs/${taskId}?workspaceId=${wsId}`,
      { headers: { host: "127.0.0.1:4320" } }
    );
    assert.equal(liveRes.status, 200);
    const liveJson = (await liveRes.json()) as {
      bundle: {
        liveActivity: {
          isLive: boolean;
          source: string | null;
          totalItems: number;
          items: Array<{ kind: string; summary: string }>;
        };
      };
    };
    assert.equal(liveJson.bundle.liveActivity.isLive, true);
    assert.equal(liveJson.bundle.liveActivity.source, "live.log");
    assert.equal(liveJson.bundle.liveActivity.totalItems, 2);
    assert.equal(liveJson.bundle.liveActivity.items[0]?.summary, "Thinking (~88 tokens)");
    assert.equal(liveJson.bundle.liveActivity.items[1]?.summary, "README.md");

    // 10. gitDiff surfaces configured gitMode from daemon.yaml
    const modeDetailRes = await app.request(
      `http://127.0.0.1:4320/api/runs/${taskId}?workspaceId=${wsId}`,
      { headers: { host: "127.0.0.1:4320" } }
    );
    const modeDetail = (await modeDetailRes.json()) as { gitDiff: { gitMode: string } };
    assert.equal(modeDetail.gitDiff.gitMode, "isolated-ref");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
