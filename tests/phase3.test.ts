import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { TaskEnvelope } from "../packages/contracts/src/index.js";
import { FactoryDatabase } from "../packages/gateway/src/index.js";
import { acquireSingletonLock, LdcaDaemon } from "../packages/runner/src/daemon.js";
import { InboxScanner } from "../packages/runner/src/inbox-source.js";
import {
  createRepoBundle,
  getHeadCommit,
  importRepoBundleResult,
  isGitRepository,
} from "../packages/runner/src/repo-bundle.js";
import { WfqScheduler } from "../packages/runner/src/scheduler.js";
import { attachWorkspace, initWorkspaceTemplate } from "../packages/runner/src/workspaces.js";
import { LocalBlobStore } from "../packages/storage/src/index.js";
import { loadDaemonConfig } from "../packages/triggers/src/index.js";

const execFileAsync = promisify(execFile);

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ldca-p3-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeEnv(id: string, priority = 5): TaskEnvelope {
  return {
    id,
    idempotencyKey: `k_${id}`,
    title: `Task ${id}`,
    prompt: "Run",
    trigger: { source: "fs:inbox", ruleId: "r1" },
    agent: "demo-builder",
    authMode: "subscription",
    sandbox: {
      runtime: "podman",
      cpus: 1,
      memoryMb: 512,
      pidsLimit: 128,
      timeoutSec: 180,
      egressAllowlist: [],
    },
    verify: { kind: "none", requiredFile: "out.html", requiredTerms: [], visual: false },
    approvalRequired: false,
    priority,
    createdAt: "2026-12-26T12:00:00.000Z",
    metadata: {},
  };
}

test("WFQ scheduler prevents 100 tasks in A from starving 1 task in B and recovers leases safely", async () => {
  await withTempDir(async (dir) => {
    const db = new FactoryDatabase(path.join(dir, "factory.sqlite"));
    try {
      const wsBase = {
        outputDir: path.join(dir, "out"),
        activeConfigHash: null,
        approvedCapsJson: "{}",
        status: "active" as const,
        statusDetail: null,
        maxConcurrent: 2,
        weight: 1,
        vtime: 0,
      };
      await db.registry.upsertWorkspace({ ...wsBase, id: "ws_a", slug: "a", inputDir: "/a", inputKey: "/a", configPath: "/a/ldca.yaml" });
      await db.registry.upsertWorkspace({ ...wsBase, id: "ws_b", slug: "b", inputDir: "/b", inputKey: "/b", configPath: "/b/ldca.yaml" });

      const storeA = db.forWorkspace("ws_a");
      const storeB = db.forWorkspace("ws_b");
      for (let i = 0; i < 100; i++) {
        await storeA.enqueueTask(makeEnv(`a-${i}`, 0), { nowMs: 1_000 + i });
      }
      await storeB.enqueueTask(makeEnv("b-0", 5), { nowMs: 2_000 });

      const sched = new WfqScheduler(db);
      const c1 = sched.claimNextFairTask("w1", { nowMs: 5_000 });
      const c2 = sched.claimNextFairTask("w1", { nowMs: 5_001 });
      const workspacesClaimed = [c1?.workspace.id, c2?.workspace.id].sort();
      assert.deepEqual(workspacesClaimed, ["ws_a", "ws_b"]);

      // Lease recovery: skip owned live run, requeue clean orphan, dead-letter side-effect orphan
      const c3 = sched.claimNextFairTask("w1", { nowMs: 5_002 })!;
      await storeA.appendEvent({
        ts: new Date().toISOString(),
        taskId: c1!.task.id,
        source: "mcp",
        kind: "mcp_call",
        message: "mutated external state",
      });

      const rec = sched.recoverExpiredLeases({
        nowMs: 120_000,
        ownedTaskIds: new Set([c2!.task.id]),
      });
      assert.ok(rec.deadLettered.includes(c1!.task.id));
      assert.ok(rec.requeued.includes(c3.task.id));
      assert.ok(!rec.requeued.includes(c2!.task.id) && !rec.deadLettered.includes(c2!.task.id));
      assert.equal((await storeA.getTask(c1!.task.id))?.state, "dead_letter");
      assert.equal((await storeA.getTask(c3.task.id))?.state, "queued");

      // Podman outage requeue preserves attempts count
      const before = (await storeA.getTask(c3.task.id))!;
      const reClaimed = sched.claimNextFairTask("w1", { nowMs: 130_000 })!;
      assert.equal(reClaimed.task.attempts, before.attempts + 1);
      sched.requeueWithoutAttemptPenalty({
        workspaceId: reClaimed.workspace.id,
        taskId: reClaimed.task.id,
        leaseEpoch: reClaimed.task.leaseEpoch,
        delayMs: 1000,
        nowMs: 131_000,
        reason: "Cannot connect to Podman",
      });
      assert.equal((await storeA.getTask(reClaimed.task.id))?.attempts, before.attempts);
    } finally {
      db.close();
    }
  });
});

test("InboxScanner waits for partial-write stability and accepts file exactly once", async () => {
  await withTempDir(async (dir) => {
    const ldcaHome = path.join(dir, "home");
    const repo = path.join(dir, "repo");
    const out = path.join(dir, "out");
    await mkdir(ldcaHome, { recursive: true });
    await initWorkspaceTemplate(repo, { name: "scan-test" });

    const daemon = await loadDaemonConfig(ldcaHome);
    const db = new FactoryDatabase(path.join(ldcaHome, "factory.sqlite"));
    try {
      const { workspace, config } = await attachWorkspace({ db, daemon, inputDir: repo, outputDir: out, slug: "scan-test" });
      const scanner = new InboxScanner(500);
      const taskPath = path.join(config.inboxDir, "01.task.json");

      // First write -> pending stability
      await writeFile(taskPath, '{"kind":"task"');
      const r1 = await scanner.scanWorkspace({ db, workspace, config, nowMs: 1_000 });
      assert.deepEqual(r1?.accepted, []);
      assert.deepEqual(r1?.pendingStability, ["01.task.json"]);

      // File finishes writing (size changed) -> resets stability timer
      await writeFile(taskPath, JSON.stringify({ kind: "task", title: "Ready", prompt: "Go" }));
      const r2 = await scanner.scanWorkspace({ db, workspace, config, nowMs: 1_300 });
      assert.deepEqual(r2?.accepted, []);
      assert.deepEqual(r2?.pendingStability, ["01.task.json"]);

      // Unchanged for >= 500ms -> accepted once
      const r3 = await scanner.scanWorkspace({ db, workspace, config, nowMs: 1_900 });
      assert.equal(r3?.accepted.length, 1);

      // Subsequent scan does not duplicate
      const r4 = await scanner.scanWorkspace({ db, workspace, config, nowMs: 2_900 });
      assert.equal(r4?.accepted.length, 0);
    } finally {
      db.close();
    }
  });
});

test("git bundle snapshot excludes untracked secrets and imports agent commit safely to refs/ldca/<taskId>", async () => {
  await withTempDir(async (dir) => {
    const hostRepo = path.join(dir, "host-repo");
    const cloneDir = path.join(dir, "container-clone");
    const inBundle = path.join(dir, "in.bundle");
    const outBundle = path.join(dir, "out.bundle");
    await mkdir(hostRepo, { recursive: true });

    await execFileAsync("git", ["init", hostRepo]);
    await execFileAsync("git", ["-C", hostRepo, "config", "user.name", "LDCA Test"]);
    await execFileAsync("git", ["-C", hostRepo, "config", "user.email", "test@ldca.local"]);
    await writeFile(path.join(hostRepo, "app.ts"), "export const v = 1;\n");
    await execFileAsync("git", ["-C", hostRepo, "add", "app.ts"]);
    await execFileAsync("git", ["-C", hostRepo, "commit", "-m", "initial"]);
    // Untracked secret and inbox file must NOT be bundled
    await writeFile(path.join(hostRepo, ".env"), "SECRET=never-ship\n");
    await mkdir(path.join(hostRepo, ".ldca-inbox"), { recursive: true });
    await writeFile(path.join(hostRepo, ".ldca-inbox", "t.task.json"), "{}");

    assert.equal(await isGitRepository(hostRepo), true);
    const hostHeadBefore = await getHeadCommit(hostRepo);
    const bundled = await createRepoBundle({ repoDir: hostRepo, destPath: inBundle });
    assert.equal(bundled.commitSha, hostHeadBefore);
    assert.ok(bundled.bytes > 0);

    // Simulate container clone
    await execFileAsync("git", ["clone", inBundle, cloneDir]);
    const hasEnv = await import("node:fs").then((m) => m.existsSync(path.join(cloneDir, ".env")));
    assert.equal(hasEnv, false);

    await execFileAsync("git", ["-C", cloneDir, "config", "user.name", "Agent"]);
    await execFileAsync("git", ["-C", cloneDir, "config", "user.email", "agent@ldca.local"]);
    await writeFile(path.join(cloneDir, "app.ts"), "export const v = 2;\n");
    await execFileAsync("git", ["-C", cloneDir, "add", "app.ts"]);
    await execFileAsync("git", ["-C", cloneDir, "commit", "-m", "agent change"]);
    await createRepoBundle({ repoDir: cloneDir, destPath: outBundle });

    // Import into refs/ldca/task-xyz without mutating host HEAD or working tree
    const imported = await importRepoBundleResult({
      repoDir: hostRepo,
      resultBundlePath: outBundle,
      taskId: "task-xyz",
    });
    assert.equal(imported.refName, "refs/ldca/task-xyz");
    assert.equal(await getHeadCommit(hostRepo), hostHeadBefore);
    const hostAppContent = await import("node:fs/promises").then((m) =>
      m.readFile(path.join(hostRepo, "app.ts"), "utf8")
    );
    assert.equal(hostAppContent, "export const v = 1;\n");
    const importedApp = await execFileAsync("git", ["-C", hostRepo, "show", `${imported.refName}:app.ts`]);
    assert.equal(importedApp.stdout, "export const v = 2;\n");
  });
});

test("daemon singleton lock, hot-reload config snapshot pinning, and graceful circuit breaker", async () => {
  await withTempDir(async (dir) => {
    const ldcaHome = path.join(dir, "home");
    const repo = path.join(dir, "repo");
    const out = path.join(dir, "out");
    await mkdir(ldcaHome, { recursive: true });
    await initWorkspaceTemplate(repo, { name: "pin" });

    // Singleton lock rejects second concurrent holder and recovers stale dead-PID locks
    const lock1 = acquireSingletonLock(ldcaHome);
    assert.throws(() => acquireSingletonLock(ldcaHome), /already running/i);
    lock1.release();
    await writeFile(path.join(ldcaHome, "daemon.lock"), "999999\n");
    const lock2 = acquireSingletonLock(ldcaHome);
    lock2.release();

    const daemonCfg = await loadDaemonConfig(ldcaHome);
    const db = new FactoryDatabase(path.join(ldcaHome, "factory.sqlite"));
    const blobs = new LocalBlobStore(path.join(ldcaHome, "blobs"));
    const observedSnapshots: string[] = [];

    try {
      const { workspace, config } = await attachWorkspace({ db, daemon: daemonCfg, inputDir: repo, outputDir: out, slug: "pin" });
      await db.forWorkspace(workspace.id).enqueueTask(makeEnv("pinned-1"), { configHash: config.configHash });

      // Edit workspace config AFTER task queued (within approved caps)
      const { readFile } = await import("node:fs/promises");
      const updatedYaml = await readFile(path.join(repo, "ldca.yaml"), "utf8");
      await writeFile(
        path.join(repo, "ldca.yaml"),
        updatedYaml.replace("priority: 5 # 0 (highest) to 9 (lowest)", "priority: 4 # 0 (highest) to 9 (lowest)")
      );

      let outageOnce = true;
      const daemon = new LdcaDaemon({
        daemon: daemonCfg,
        db,
        blobStore: blobs,
        enableHttp: false,
        pollIntervalMs: 60_000,
        heartbeatIntervalMs: 60_000,
        drainTimeoutMs: 5_000,
        execute: async ({ task, config: taskCfg }) => {
          observedSnapshots.push(taskCfg.configHash);
          if (outageOnce) {
            outageOnce = false;
            throw new Error("Cannot connect to Podman socket");
          }
          await db.forWorkspace(task.workspaceId).transitionTask({
            taskId: task.id,
            leaseEpoch: task.leaseEpoch,
            allowedFrom: ["provisioning"],
            toState: "completed",
          });
        },
        onLog: () => {},
      });

      await daemon.start();
      await new Promise((r) => setTimeout(r, 150));
      await daemon.stop();

      // In-flight task stayed pinned to original configHash snapshot even after reload
      assert.equal(observedSnapshots[0], config.configHash);
      const after = await db.forWorkspace(workspace.id).getTask("pinned-1");
      assert.equal(after?.state, "queued");
      assert.equal(after?.attempts, 0); // Podman outage consumed zero attempts!
    } finally {
      db.close();
    }
  });
});
