import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { DEFAULT_WORKSPACE_ID, SHARED_AUTH_SCOPE, type TaskEnvelope } from "../packages/contracts/src/index.js";
import { createBrokerApp, FactoryDatabase } from "../packages/gateway/src/index.js";
import { LocalBlobStore } from "../packages/storage/src/index.js";

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ldca-p1-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function makeEnvelope(overrides: Partial<TaskEnvelope> = {}): TaskEnvelope {
  return {
    id: overrides.id ?? `task_${Math.random().toString(36).slice(2, 10)}`,
    idempotencyKey: overrides.idempotencyKey ?? `key_${Math.random().toString(36).slice(2, 10)}`,
    title: overrides.title ?? "Phase 1 test",
    prompt: overrides.prompt ?? "Run check",
    trigger: overrides.trigger ?? { source: "fs:inbox", ruleId: "r1" },
    agent: overrides.agent ?? "demo-builder",
    authMode: overrides.authMode ?? "subscription",
    sandbox: overrides.sandbox ?? {
      runtime: "podman",
      cpus: 1,
      memoryMb: 512,
      pidsLimit: 128,
      timeoutSec: 180,
      egressAllowlist: [],
    },
    verify: overrides.verify ?? {
      kind: "none",
      requiredFile: "out.html",
      requiredTerms: [],
      visual: false,
    },
    approvalRequired: overrides.approvalRequired ?? false,
    priority: overrides.priority ?? 5,
    createdAt: overrides.createdAt ?? "2026-12-26T10:00:00.000Z",
    metadata: overrides.metadata ?? {},
  };
}

test("workspace isolation: identical events create separate tasks, dedupe slots, and cooldown re-fires cleanly", async () => {
  await withTempDir(async (dir) => {
    const db = new FactoryDatabase(path.join(dir, "factory.sqlite"));
    try {
      const wsA = db.forWorkspace("ws_alpha");
      const wsB = db.forWorkspace("ws_beta");

      const firstA = await wsA.acceptEvent({
        dedupeKey: "r1:abc",
        cooldownMs: 60_000,
        nowMs: 1_000,
        envelope: makeEnvelope({ id: "t-a1", idempotencyKey: "r1:abc:1000" }),
        delivery: { hookId: "gh", deliveryId: "del-1", bodySha256: "sha1" },
      });
      const firstB = await wsB.acceptEvent({
        dedupeKey: "r1:abc",
        cooldownMs: 60_000,
        nowMs: 1_000,
        envelope: makeEnvelope({ id: "t-b1", idempotencyKey: "r1:abc:1000" }),
        delivery: { hookId: "gh", deliveryId: "del-1", bodySha256: "sha1" },
      });
      assert.equal(firstA.accepted, true);
      assert.equal(firstB.accepted, true);

      // Duplicate delivery returns original task id
      const dupDel = await wsA.acceptEvent({
        dedupeKey: "r1:abc",
        cooldownMs: 60_000,
        nowMs: 2_000,
        envelope: makeEnvelope({ id: "t-a-dup", idempotencyKey: "r1:abc:2000" }),
        delivery: { hookId: "gh", deliveryId: "del-1", bodySha256: "sha1" },
      });
      assert.equal(dupDel.accepted, false);
      assert.equal(dupDel.duplicateDelivery, true);
      assert.equal(dupDel.existingTaskId, "t-a1");

      // Inside cooldown rejected
      const insideCooldown = await wsA.acceptEvent({
        dedupeKey: "r1:abc",
        cooldownMs: 60_000,
        nowMs: 30_000,
        envelope: makeEnvelope({ id: "t-a-cool", idempotencyKey: "r1:abc:30000" }),
      });
      assert.equal(insideCooldown.accepted, false);

      // After cooldown accepted cleanly
      const afterCooldown = await wsA.acceptEvent({
        dedupeKey: "r1:abc",
        cooldownMs: 60_000,
        nowMs: 65_000,
        envelope: makeEnvelope({ id: "t-a2", idempotencyKey: "r1:abc:65000" }),
      });
      assert.equal(afterCooldown.accepted, true);
      assert.equal((await wsA.listTasks()).length, 2);
      assert.equal((await wsB.listTasks()).length, 1);
    } finally {
      db.close();
    }
  });
});

test("fencing, aged priority claim, and cancel-beats-completion", async () => {
  await withTempDir(async (dir) => {
    const db = new FactoryDatabase(path.join(dir, "factory.sqlite"));
    try {
      const ws = db.forWorkspace("ws_fence");

      // Low priority (9) queued earlier, high priority (0) queued later -> p0 claimed first
      await ws.enqueueTask(makeEnvelope({ id: "t-low", priority: 9 }), { nowMs: 1_000 });
      await ws.enqueueTask(makeEnvelope({ id: "t-high", priority: 0 }), { nowMs: 2_000 });

      const c1 = await ws.claimNextTask("w1", { nowMs: 3_000 });
      assert.equal(c1?.id, "t-high");
      assert.equal(c1?.leaseEpoch, 1);

      // Stale epoch cannot heartbeat or transition
      assert.equal(await ws.heartbeatTask("t-high", 0), false);
      assert.equal(
        await ws.transitionTask({
          taskId: "t-high",
          leaseEpoch: 0,
          allowedFrom: ["provisioning"],
          toState: "running",
        }),
        false
      );
      assert.equal(
        await ws.transitionTask({
          taskId: "t-high",
          leaseEpoch: 1,
          allowedFrom: ["provisioning"],
          toState: "running",
        }),
        true
      );

      // Cancel request blocks completion
      await ws.requestCancel("t-high", { nowMs: 4_000 });
      assert.equal(
        await ws.transitionTask({
          taskId: "t-high",
          leaseEpoch: 1,
          allowedFrom: ["running"],
          toState: "completed",
          requireNotCancelled: true,
        }),
        false
      );
      assert.equal(
        await ws.transitionTask({
          taskId: "t-high",
          leaseEpoch: 1,
          allowedFrom: ["running"],
          toState: "cancelled",
        }),
        true
      );
      assert.equal((await ws.getTask("t-high"))?.state, "cancelled");
    } finally {
      db.close();
    }
  });
});

test("LocalBlobStore + artifact UNIQUE upsert + sealing guarantees verified hash === published hash", async () => {
  await withTempDir(async (dir) => {
    const db = new FactoryDatabase(path.join(dir, "factory.sqlite"));
    const blobs = new LocalBlobStore(path.join(dir, "blobs"));
    try {
      const ws = db.forWorkspace(DEFAULT_WORKSPACE_ID);
      await ws.enqueueTask(makeEnvelope({ id: "t-art" }));
      const tok = await ws.mintToken("t-art", { attempt: 1 });
      const broker = createBrokerApp(db, { blobStore: blobs });
      const hdr = { authorization: `Bearer ${tok}`, "content-type": "application/json" };

      // Upload v1 then v2 of same filename before seal -> UNIQUE upserts v2
      const v1 = await broker.request("/broker/artifact", {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({
          filename: "report.html",
          contentType: "text/html",
          contentBase64: Buffer.from("<h1>v1</h1>").toString("base64"),
        }),
      });
      assert.equal(v1.status, 200);

      const v2Text = "<h1>v2 final</h1>";
      const v2Sha = createHash("sha256").update(v2Text).digest("hex");
      const v2 = await broker.request("/broker/artifact", {
        method: "POST",
        headers: hdr,
        body: JSON.stringify({
          filename: "REPORT.html",
          contentType: "text/html",
          contentBase64: Buffer.from(v2Text).toString("base64"),
        }),
      });
      assert.equal(v2.status, 200);

      const beforeSeal = await ws.listArtifacts("t-art", 1);
      assert.equal(beforeSeal.length, 1);
      assert.equal(beforeSeal[0]?.sha256, v2Sha);
      assert.equal(beforeSeal[0]?.sealed, false);

      // Seal locks uploads
      assert.equal(await ws.sealArtifacts("t-art", 1), 1);
      await assert.rejects(() =>
        ws.upsertArtifact({
          taskId: "t-art",
          attempt: 1,
          filename: "report.html",
          contentType: "text/html",
          blobKey: `${DEFAULT_WORKSPACE_ID}/${v2Sha}`,
          bytes: 5,
          sha256: v2Sha,
        })
      );

      // Verify blob bytes on disk match sealed hash and content_base64 column does not exist
      const loaded = await blobs.get(beforeSeal[0]!.blobKey);
      assert.equal(Buffer.from(loaded!).toString("utf8"), v2Text);
      const cols = db.raw.prepare("PRAGMA table_info(staged_artifacts)").all() as Array<{ name: string }>;
      assert.ok(!cols.some((c) => c.name === "content_base64"));
    } finally {
      db.close();
    }
  });
});

test("migrates legacy pre-Phase-1 SQLite schema cleanly and spills base64 blobs to disk", async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, "legacy.sqlite");
    const blobsDir = path.join(dir, "blobs");
    const legacyContent = "<html>legacy artifact</html>";
    const legacySha = createHash("sha256").update(legacyContent).digest("hex");

    const seed = new DatabaseSync(dbPath);
    seed.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT UNIQUE NOT NULL,
        state TEXT NOT NULL,
        envelope_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        lease_owner TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        source TEXT NOT NULL,
        kind TEXT NOT NULL,
        message TEXT NOT NULL,
        data_json TEXT
      );
      CREATE TABLE tokens (
        token_hash TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE dedupe (
        dedupe_key TEXT PRIMARY KEY,
        last_seen_ms INTEGER NOT NULL
      );
      CREATE TABLE staged_artifacts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        content_type TEXT NOT NULL,
        content_base64 TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE auth_sessions (
        session_key TEXT PRIMARY KEY,
        strategy TEXT NOT NULL,
        secret_enc TEXT NOT NULL,
        refresh_token_enc TEXT,
        token_type TEXT,
        metadata_json TEXT,
        issued_at TEXT NOT NULL,
        expires_at TEXT,
        version INTEGER NOT NULL DEFAULT 1
      );
    `);
    seed
      .prepare("INSERT INTO tasks VALUES (?, ?, 'completed', ?, 1, 'local', ?)")
      .run("t-leg", "k-leg", JSON.stringify(makeEnvelope({ id: "t-leg", priority: 2 })), "2026-12-23T10:00:00.000Z");
    seed
      .prepare("INSERT INTO staged_artifacts (task_id, filename, content_type, content_base64, bytes, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("t-leg", "old.html", "text/html", Buffer.from(legacyContent).toString("base64"), legacyContent.length, legacySha, "2026-12-23T10:00:00.000Z");
    seed
      .prepare("INSERT INTO auth_sessions VALUES ('mcp:github', 'bearer', 'enc', NULL, 'Bearer', NULL, '2026-12-23T10:00:00.000Z', NULL, 3)")
      .run();
    seed.close();

    const written = new Map<string, Uint8Array>();
    const migrated = new FactoryDatabase(dbPath, {
      writeLegacyBlob: (wsId, bytes) => {
        const sha = createHash("sha256").update(bytes).digest("hex");
        const blobKey = `${wsId}/${sha}`;
        written.set(blobKey, bytes);
        return { blobKey, bytes: bytes.byteLength, sha256: sha };
      },
    });
    try {
      const task = migrated.getTask("t-leg");
      assert.equal(task?.workspaceId, DEFAULT_WORKSPACE_ID);
      assert.equal(task?.priority, 2);

      const arts = migrated.listArtifacts("t-leg");
      assert.equal(arts.length, 1);
      assert.equal(arts[0]?.sealed, true);
      assert.equal(arts[0]?.sha256, legacySha);
      assert.equal(Buffer.from(written.get(arts[0]!.blobKey)!).toString("utf8"), legacyContent);

      const auth = migrated.getAuthSession(SHARED_AUTH_SCOPE, "github");
      assert.equal(auth?.version, 3);
      assert.equal(auth?.strategy, "bearer");
      void blobsDir;
    } finally {
      migrated.close();
    }
  });
});

test("core modules contain zero Node built-in imports (Cloudflare Workers parity)", async () => {
  const coreFiles = [
    path.resolve("packages/contracts/src/index.ts"),
    path.resolve("packages/triggers/src/core.ts"),
    path.resolve("packages/gateway/src/core.ts"),
  ];
  for (const file of coreFiles) {
    const src = await readFile(file, "utf8");
    assert.ok(!/from\s+["']node:/.test(src), `Found node:* import in ${file}`);
    assert.ok(!/@hono\/node-server/.test(src), `Found @hono/node-server import in ${file}`);
    assert.ok(!/process\.env/.test(src), `Found process.env access in ${file}`);
  }
});
