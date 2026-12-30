import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  buildAgentSessionPlan,
  buildComposedSystemPrompt,
  buildMemoryHelperSource,
  MEMORY_HELPER_PATH,
} from "../packages/agents/src/index.js";
import {
  buildRestartTaskEnvelope,
  DaemonConfigSchema,
  SHARED_MEMORY_SCOPE,
  TaskEnvelopeSchema,
  type MemoryEntry,
  type MemoryKind,
  type MemoryProvider,
  type MemoryScope,
  type MemoryStatus,
  type MemoryStore,
  type ResolvedAgentProfile,
} from "../packages/contracts/src/index.js";
import {
  createBrokerApp,
  createDaemonControlApp,
  createMemoryProvider,
  FactoryDatabase,
  listMemoryProviders,
  MemoryError,
  MemoryService,
  registerMemoryProvider,
  runMigrations,
  startGatewayServer,
} from "../packages/gateway/src/index.js";
import {
  isCapabilitySubset,
  loadAndResolveWorkspaceConfig,
  loadDaemonConfig,
} from "../packages/triggers/src/index.js";
import { createUiBffApp } from "../packages/ui/server/index.js";

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function makeProfile(adapter: ResolvedAgentProfile["adapter"], extraArgs: string[] = []): ResolvedAgentProfile {
  return {
    name: adapter,
    adapter,
    enabled: true,
    extraArgs,
    env: {},
    guardrails: [{ name: "safety", path: "safety.md", content: "Never leak secrets." }],
    skills: [{ name: "docs", path: "docs.md", content: "Write concise docs." }],
  };
}

function makeTask(id: string, triggerSource = "cli:manual", metadata: Record<string, unknown> = {}) {
  return TaskEnvelopeSchema.parse({
    id,
    idempotencyKey: `idem:${id}`,
    title: "Refactor auth token rotation",
    prompt: "Check sqlite WAL settings and rotate tokens safely",
    trigger: { source: triggerSource, ruleId: "test-rule" },
    agent: "claude-code",
    authMode: "subscription",
    sandbox: {
      runtime: "podman",
      cpus: 1,
      memoryMb: 512,
      pidsLimit: 128,
      timeoutSec: 120,
      egressAllowlist: ["api.anthropic.com"],
    },
    verify: { kind: "none", requiredFile: "out.html", requiredTerms: [], visual: false },
    approvalRequired: false,
    priority: 5,
    createdAt: "2026-12-29T00:00:00.000Z",
    metadata,
  });
}

/** Minimal in-memory reference MemoryStore proving the contract is swappable. */
class InMemoryMemoryStore implements MemoryStore {
  constructor(
    private readonly backing: Map<string, MemoryEntry>,
    readonly scope: MemoryScope
  ) {}

  async put(entry: MemoryEntry) {
    for (const row of this.backing.values()) {
      if (
        row.scope === this.scope &&
        row.contentHash === entry.contentHash &&
        (row.status === "active" || row.status === "pending")
      ) {
        return { entry: { ...row }, deduplicated: true };
      }
    }
    const stored = { ...entry, scope: this.scope };
    this.backing.set(`${this.scope}:${stored.id}`, stored);
    return { entry: { ...stored }, deduplicated: false };
  }

  async get(id: string, opts?: { incrementUse?: boolean }) {
    const key = `${this.scope}:${id}`;
    const row = this.backing.get(key);
    if (!row) return null;
    if (opts?.incrementUse) {
      row.useCount += 1;
    }
    return { ...row };
  }

  async findByContentHash(contentHash: string) {
    for (const row of this.backing.values()) {
      if (
        row.scope === this.scope &&
        row.contentHash === contentHash &&
        (row.status === "active" || row.status === "pending")
      ) {
        return { ...row };
      }
    }
    return null;
  }

  async findByNormalizedTitle(normalizedTitle: string) {
    const matches = [...this.backing.values()]
      .filter(
        (r) =>
          r.scope === this.scope &&
          r.normalizedTitle === normalizedTitle &&
          (r.status === "active" || r.status === "pending")
      )
      .sort((a, b) => b.updatedMs - a.updatedMs);
    return matches[0] ? { ...matches[0] } : null;
  }

  async list(opts?: { statuses?: MemoryStatus[]; kind?: MemoryKind; limit?: number }) {
    return [...this.backing.values()]
      .filter((r) => {
        if (r.scope !== this.scope) return false;
        if (opts?.statuses?.length && !opts.statuses.includes(r.status)) return false;
        if (opts?.kind && r.kind !== opts.kind) return false;
        return true;
      })
      .sort((a, b) => b.updatedMs - a.updatedMs)
      .slice(0, opts?.limit ?? 200)
      .map((r) => ({ ...r }));
  }

  async count(opts?: { statuses?: MemoryStatus[] }) {
    return (await this.list({ statuses: opts?.statuses, limit: 10_000 })).length;
  }

  async setStatus(
    id: string,
    status: MemoryStatus,
    opts?: { expectedStatuses?: MemoryStatus[]; updatedAt?: string; updatedMs?: number }
  ) {
    const row = this.backing.get(`${this.scope}:${id}`);
    if (!row) return false;
    if (opts?.expectedStatuses?.length && !opts.expectedStatuses.includes(row.status)) return false;
    row.status = status;
    row.updatedMs = opts?.updatedMs ?? Date.now();
    row.updatedAt = opts?.updatedAt ?? new Date(row.updatedMs).toISOString();
    return true;
  }

  async evictLeastUseful(maxActive: number) {
    const actives = [...this.backing.values()].filter(
      (r) => r.scope === this.scope && r.status === "active"
    );
    const excess = actives.length - maxActive;
    if (excess <= 0) return [];
    const victims = actives
      .filter((r) => r.trust === "agent")
      .sort((a, b) => a.useCount - b.useCount || a.importance - b.importance || a.updatedMs - b.updatedMs)
      .slice(0, excess);
    for (const v of victims) v.status = "archived";
    return victims.map((v) => v.id);
  }

  async delete(id: string) {
    return this.backing.delete(`${this.scope}:${id}`);
  }

  async purge() {
    let removed = 0;
    for (const [k, r] of this.backing.entries()) {
      if (r.scope === this.scope) {
        this.backing.delete(k);
        removed++;
      }
    }
    return removed;
  }
}

class InMemoryMemoryProvider implements MemoryProvider {
  readonly id = "in-memory-test";
  private readonly rows = new Map<string, MemoryEntry>();
  forScope(scope: MemoryScope): MemoryStore {
    return new InMemoryMemoryStore(this.rows, scope);
  }
}

async function runConformanceSuite(provider: MemoryProvider, label: string) {
  const wsA = provider.forScope("ws_a");
  const wsB = provider.forScope("ws_b");
  const base: MemoryEntry = {
    id: "m1",
    scope: "ws_a",
    kind: "decision",
    title: "Use WAL mode for sqlite",
    normalizedTitle: "use wal mode for sqlite",
    body: "Better read concurrency.",
    tags: ["sqlite"],
    importance: 4,
    status: "active",
    trust: "agent",
    contentHash: "hash1",
    supersedesId: null,
    source: { workspaceId: "ws_a", taskId: "t1", agent: "claude-code", trigger: "cli:run" },
    createdAt: "2026-12-29T00:00:00.000Z",
    updatedAt: "2026-12-29T00:00:00.000Z",
    updatedMs: 1000,
    useCount: 0,
  };

  const put1 = await wsA.put(base);
  assert.equal(put1.deduplicated, false, `${label}: initial put`);
  const putDup = await wsA.put({ ...base, id: "m2" });
  assert.equal(putDup.deduplicated, true, `${label}: dedupe by contentHash`);
  assert.equal(putDup.entry.id, "m1");
  assert.equal(await wsB.get("m1"), null, `${label}: cross-scope get blocked`);

  const got = await wsA.get("m1", { incrementUse: true });
  assert.equal(got?.useCount, 1, `${label}: incrementUse`);

  // Operator entry must never be evicted
  await wsA.put({
    ...base,
    id: "op1",
    contentHash: "hash_op",
    title: "Operator rule",
    normalizedTitle: "operator rule",
    trust: "operator",
    importance: 1,
    updatedMs: 500,
  });
  await wsA.put({
    ...base,
    id: "ag2",
    contentHash: "hash_ag2",
    title: "Agent note two",
    normalizedTitle: "agent note two",
    trust: "agent",
    importance: 5,
    updatedMs: 2000,
  });
  const evicted = await wsA.evictLeastUseful(2);
  assert.deepEqual(evicted, ["ag2"], `${label}: evicts lowest-use agent row, never operator`);
  assert.equal((await wsA.get("op1"))?.status, "active");

  assert.equal(await wsA.delete("op1"), true);
  assert.equal(await wsA.purge() > 0, true);
  assert.equal(await wsA.count(), 0);
}

test("migration 002 preserves v1 database rows and creates memories table", () => {
  const dir = tempDir("ldca-mem-mig-");
  try {
    const dbPath = path.join(dir, "factory.sqlite");
    const raw = new DatabaseSync(dbPath);
    // Simulate an existing v1 database (only migration 1 applied).
    raw.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations VALUES (1, '001_phase1_scoped_storage', '2026-12-01T00:00:00.000Z');
      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE COLLATE NOCASE, input_dir TEXT NOT NULL,
        input_key TEXT NOT NULL UNIQUE, output_dir TEXT NOT NULL, config_path TEXT NOT NULL,
        active_config_hash TEXT, approved_caps_json TEXT NOT NULL, status TEXT NOT NULL,
        status_detail TEXT, max_concurrent INTEGER NOT NULL DEFAULT 1, weight INTEGER NOT NULL DEFAULT 1,
        vtime REAL NOT NULL DEFAULT 0
      );
      INSERT INTO workspaces VALUES ('ws_legacy', 'legacy', '/repo', 'k1', '/out', '/repo/ldca.yaml', 'h1', '{}', 'active', NULL, 1, 1, 0);
    `);
    runMigrations(raw);
    const ws = raw.prepare("SELECT slug FROM workspaces WHERE id = 'ws_legacy'").get() as { slug: string };
    assert.equal(ws.slug, "legacy");
    const mig2 = raw.prepare("SELECT version FROM schema_migrations WHERE version = 2").get() as { version: number };
    assert.equal(mig2.version, 2);
    const table = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memories'").get() as { name: string };
    assert.equal(table.name, "memories");
    raw.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("memory provider conformance passes on SQLite and in-memory stores", async () => {
  const dir = tempDir("ldca-mem-conf-");
  try {
    const db = new FactoryDatabase(path.join(dir, "factory.sqlite"));
    await runConformanceSuite(db.memory, "sqlite");
    await runConformanceSuite(new InMemoryMemoryProvider(), "in-memory");
    db.close();

    // Registry seam works and rejects unknown providers cleanly.
    registerMemoryProvider("in-memory-test", () => new InMemoryMemoryProvider());
    assert.ok(listMemoryProviders().includes("sqlite"));
    assert.ok(listMemoryProviders().includes("in-memory-test"));
    assert.equal(createMemoryProvider("in-memory-test").id, "in-memory-test");
    assert.throws(() => createMemoryProvider("nonexistent-db"), /Registered providers:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scope isolation, shared opt-in, secrets gate, email redaction, caps, dedupe, supersede, webhook trust", async () => {
  const dir = tempDir("ldca-mem-policy-");
  try {
    const db = new FactoryDatabase(path.join(dir, "factory.sqlite"));
    const hookWrites: string[] = [];
    const svc = new MemoryService({
      provider: db.memory,
      enabled: true,
      allowShared: true,
      limits: { maxEntriesPerScope: 3, maxWritesPerTask: 3, maxBodyBytes: 512, indexLimit: 10 },
      auditSink: (wsId) => db.forWorkspace(wsId),
      hooks: {
        afterWrite: ({ entry }) => {
          hookWrites.push(entry.id);
          // Simulated external hook failure (e.g. Cognee down) must NOT fail save!
          throw new Error("Simulated Cognee outage");
        },
      },
    });

    const ctxA = {
      workspaceId: "ws_a",
      taskId: "t_a1",
      attempt: 1,
      agent: "claude-code",
      triggerSource: "cli:manual",
      taskToken: "tok_live_secret_value_12345",
      readShared: false,
      taskTitle: "SQLite WAL",
      taskPrompt: "Check locking",
    };
    const ctxB = { ...ctxA, workspaceId: "ws_b", taskId: "t_b1" };

    // Secret gate rejects without echoing matched value and never writes audit events containing secrets.
    const fakeKey = "sk-ant-" + "abcdefghijklmnop123456";
    for (const [badBody, expectedLabel] of [
      [`key is ${fakeKey}`, "anthropic-key"],
      ["-----BEGIN RSA PRIVATE KEY-----\nMIIE...", "private-key"],
      ["token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk", "jwt"],
      ["https://admin:supersecret@db.internal/app", "credentialed-url"],
      ["password=mysecretpassword123", "secret-assignment"],
      ["leaked tok_live_secret_value_12345", "task-token"],
    ] as const) {
      await assert.rejects(
        () => svc.saveForAgent(ctxA, { kind: "fact", title: "Bad secret note", body: badBody }),
        (err: unknown) => {
          assert.ok(err instanceof MemoryError && err.status === 422);
          assert.match(err.message, new RegExp(expectedLabel));
          assert.ok(!err.message.includes(fakeKey));
          assert.ok(!err.message.includes("supersecret"));
          assert.ok(!err.message.includes("tok_live_secret_value_12345"));
          return true;
        }
      );
    }
    const eventsAfterSecrets = await db.forWorkspace("ws_a").listEvents("t_a1");
    assert.equal(eventsAfterSecrets.length, 0);

    // Save + email redaction + afterWrite resilience
    const saved1 = await svc.saveForAgent(ctxA, {
      kind: "decision",
      title: "Use WAL mode for SQLite",
      body: "Contact alice@example.com for details; WAL avoids reader blocking.",
      tags: ["SQLite", "DB"],
      importance: 5,
    });
    assert.equal(saved1.deduplicated, false);
    assert.equal(saved1.entry.status, "active");
    assert.ok(saved1.entry.body.includes("[redacted-email]"));
    assert.ok(!saved1.entry.body.includes("alice@example.com"));
    assert.ok(hookWrites.includes(saved1.entry.id));

    // Exact dedupe returns existing ID
    const dup = await svc.saveForAgent(ctxA, {
      kind: "decision",
      title: "Use WAL mode for SQLite",
      body: "Contact alice@example.com for details; WAL avoids reader blocking.",
      tags: ["sqlite"],
    });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.entry.id, saved1.entry.id);

    // Same title with different body -> 409 conflict
    await assert.rejects(
      () =>
        svc.saveForAgent(ctxA, {
          kind: "decision",
          title: "use wal mode for sqlite",
          body: "Updated rationale with busy_timeout.",
        }),
      (err: unknown) => err instanceof MemoryError && err.status === 409 && err.details?.existingId === saved1.entry.id
    );

    // Supersede works for trusted agent on agent memory
    const saved2 = await svc.saveForAgent(ctxA, {
      kind: "decision",
      title: "Use WAL mode for SQLite",
      body: "Updated rationale with busy_timeout=5000.",
      supersedesId: saved1.entry.id,
    });
    assert.equal((await svc.getForOperator("ws_a", saved1.entry.id))?.status, "superseded");
    assert.equal(saved2.entry.status, "active");

    // Workspace B cannot read or archive A's memory
    await assert.rejects(
      () => svc.getForAgent(ctxB, saved2.entry.id),
      (err: unknown) => err instanceof MemoryError && err.status === 404
    );
    await assert.rejects(
      () => svc.archiveForAgent(ctxB, saved2.entry.id),
      (err: unknown) => err instanceof MemoryError && err.status === 404
    );

    // Shared memory hidden unless readShared=true
    const shared = await svc.shareFromWorkspace("ws_a", saved2.entry.id);
    assert.equal(shared.entry.scope, SHARED_MEMORY_SCOPE);
    assert.equal(shared.entry.trust, "operator");
    await assert.rejects(
      () => svc.getForAgent(ctxB, shared.entry.id),
      (err: unknown) => err instanceof MemoryError && err.status === 404
    );
    const ctxBShared = { ...ctxB, readShared: true };
    const seenShared = await svc.getForAgent(ctxBShared, shared.entry.id);
    assert.equal(seenShared.id, shared.entry.id);
    // Agents cannot archive operator memory (even in same scope)
    const opA = await svc.createForOperator("ws_a", {
      kind: "fact",
      title: "Pinned operator invariant",
      body: "Do not change port 4312.",
    });
    await assert.rejects(
      () => svc.archiveForAgent({ ...ctxA, taskId: "t_a2" }, opA.entry.id),
      (err: unknown) => err instanceof MemoryError && err.status === 403
    );

    // Per-task write cap (3 writes/archives on t_a1: saved1, saved2 done; 1 more ok, 4th -> 429)
    await svc.saveForAgent(ctxA, {
      kind: "gotcha",
      title: "Windows path separators",
      body: "Normalize paths with POSIX slashes before hashing.",
    });
    await assert.rejects(
      () =>
        svc.saveForAgent(ctxA, {
          kind: "gotcha",
          title: "Fourth write blocked",
          body: "Should hit per-task cap.",
        }),
      (err: unknown) => err instanceof MemoryError && err.status === 429
    );

    // Webhook task AND api:restart of a webhook task both produce pending entries!
    const whTask = makeTask("t_wh", "webhook:github");
    const restartEnv = buildRestartTaskEnvelope({
      source: {
        id: whTask.id,
        workspaceId: "ws_a",
        configHash: "h1",
        idempotencyKey: whTask.idempotencyKey,
        state: "completed",
        envelope: whTask,
        priority: 5,
        queuedMs: 0,
        notBeforeMs: 0,
        attempts: 1,
        maxAttempts: 2,
        leaseOwner: null,
        leaseEpoch: 1,
        leaseExpiresMs: null,
        cancelRequestedMs: null,
        failureClass: null,
        updatedAt: whTask.createdAt,
      },
      overrides: { useLatestConfig: true },
      newTaskId: "t_wh_r",
      nowMs: 1000,
    });
    const origTrigger =
      typeof restartEnv.metadata.originalTrigger === "object" && restartEnv.metadata.originalTrigger
        ? (restartEnv.metadata.originalTrigger as { source: string }).source
        : undefined;
    const whCtx = {
      ...ctxA,
      taskId: restartEnv.id,
      triggerSource: restartEnv.trigger.source,
      originalTriggerSource: origTrigger,
    };
    const pendingRes = await svc.saveForAgent(whCtx, {
      kind: "gotcha",
      title: "Webhook discovered note",
      body: "Replaces older WAL note once promoted.",
      supersedesId: saved2.entry.id,
    });
    assert.equal(pendingRes.entry.status, "pending");
    // Active target is NOT superseded until operator promotes the pending entry!
    assert.equal((await svc.getForOperator("ws_a", saved2.entry.id))?.status, "active");
    // Untrusted pending entry is invisible to agents
    await assert.rejects(
      () => svc.getForAgent(ctxA, pendingRes.entry.id),
      (err: unknown) => err instanceof MemoryError && err.status === 404
    );
    // Untrusted task cannot archive active memory
    await assert.rejects(
      () => svc.archiveForAgent(whCtx, saved2.entry.id),
      (err: unknown) => err instanceof MemoryError && err.status === 403
    );
    // Promoting applies supersede atomically
    await svc.promoteForOperator("ws_a", pendingRes.entry.id);
    assert.equal((await svc.getForOperator("ws_a", pendingRes.entry.id))?.status, "active");
    assert.equal((await svc.getForOperator("ws_a", saved2.entry.id))?.status, "superseded");

    // Deleting a workspace purges its memories while leaving shared and other workspaces intact.
    await db.registry.upsertWorkspace({
      id: "ws_a",
      slug: "alpha",
      inputDir: "/a",
      inputKey: "ka",
      outputDir: "/oa",
      configPath: "/a/ldca.yaml",
      activeConfigHash: null,
      approvedCapsJson: "{}",
      status: "active",
      statusDetail: null,
      maxConcurrent: 1,
      weight: 1,
      vtime: 0,
    });
    await db.registry.deleteWorkspace("ws_a");
    assert.equal((await svc.listForOperator("ws_a")).length, 0);
    assert.ok((await svc.listForOperator(SHARED_MEMORY_SCOPE)).length >= 1);

    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("all 4 LLM adapters receive memory instruction & helper without titles; disabled & demo-builder omit them", () => {
  const task = makeTask("t_plan");

  // Legacy buildComposedSystemPrompt output unchanged
  const legacyPrompt = buildComposedSystemPrompt(makeProfile("claude-code")) ?? "";
  assert.ok(!legacyPrompt.includes("Persistent memory"));

  for (const adapter of ["claude-code", "codex-cli", "gemini-cli", "antigravity-cli"] as const) {
    const planOn = buildAgentSessionPlan({
      task,
      profile: makeProfile(adapter),
      gatewayBaseUrl: "http://ldca-relay-t:4312",
      memory: { count: 7 },
    });
    const helperFile = planOn.filesToWrite.find((f) => f.path === MEMORY_HELPER_PATH);
    assert.ok(helperFile, `${adapter} should include ldca-memory.mjs`);

    const instrFile = planOn.filesToWrite.find(
      (f) => f.path.endsWith("system-prompt.md") || f.path.endsWith("AGENTS.md") || f.path.endsWith("GEMINI.md")
    );
    assert.ok(instrFile, `${adapter} should include instruction file`);
    assert.ok(instrFile.content.includes("It holds 7 entries."));
    // Placed BEFORE skills so long skills cannot truncate it
    assert.ok(
      instrFile.content.indexOf("## Persistent memory") < instrFile.content.indexOf("## Skills"),
      `${adapter} memory instruction should precede skills`
    );

    if (adapter === "codex-cli") {
      const cfg = planOn.filesToWrite.find((f) => f.path.endsWith("config.toml"))!;
      assert.ok(cfg.content.includes('sandbox_mode = "danger-full-access"'));
      assert.ok(cfg.content.includes('approval_policy = "never"'));
      assert.ok(cfg.content.includes("[shell_environment_policy]"));
      assert.ok(cfg.content.includes("ignore_default_excludes = true"));
    }
    if (adapter === "gemini-cli") {
      assert.ok(planOn.cliCommand.includes("--approval-mode"));
      assert.ok(planOn.cliCommand.includes("yolo"));
    }

    // Disabled omits helper and instruction
    const planOff = buildAgentSessionPlan({
      task,
      profile: makeProfile(adapter),
      gatewayBaseUrl: "http://ldca-relay-t:4312",
    });
    assert.equal(planOff.filesToWrite.find((f) => f.path === MEMORY_HELPER_PATH), undefined);
  }

  // Gemini respects explicit extraArgs approval mode override
  const gemCustom = buildAgentSessionPlan({
    task,
    profile: makeProfile("gemini-cli", ["--approval-mode", "auto_edit"]),
    memory: { count: 1 },
  });
  assert.equal(gemCustom.cliCommand.filter((x) => x === "--approval-mode").length, 1);

  // demo-builder never gets memory helper
  const demoPlan = buildAgentSessionPlan({
    task,
    profile: makeProfile("demo-builder"),
    memory: { count: 3 },
  });
  assert.equal(demoPlan.filesToWrite.length, 0);
});

test("generated ldca-memory.mjs helper works end-to-end against live HTTP broker", async () => {
  const dir = tempDir("ldca-mem-e2e-");
  const db = new FactoryDatabase(path.join(dir, "factory.sqlite"));
  const helperPath = path.join(dir, "ldca-memory.mjs");
  writeFileSync(helperPath, buildMemoryHelperSource(), "utf8");

  const wsId = "ws_live";
  const task = makeTask("t_live", "cli:manual");
  await db.forWorkspace(wsId).enqueueTask(task as never);
  const taskToken = await db.forWorkspace(wsId).mintToken(task.id, { attempt: 1 });
  const memoryService = new MemoryService({
    provider: db.memory,
    enabled: true,
    allowShared: false,
    auditSink: (id) => db.forWorkspace(id),
  });

  const broker = await startGatewayServer(
    createBrokerApp(db, { memoryService, readSharedMemory: false }, wsId),
    "127.0.0.1",
    0
  );

  const runHelper = (args: string[], stdinText = "") =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, [helperPath, ...args], {
        env: {
          ...process.env,
          LDCA_GATEWAY_URL: `http://127.0.0.1:${broker.port}`,
          LDCA_TASK_TOKEN: taskToken,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      if (stdinText) child.stdin.write(stdinText);
      child.stdin.end();
      child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    });

  try {
    const saveRes = await runHelper(
      ["save", "--kind", "command", "--title", "Run LDCA tests", "--tags", "test,node"],
      "Use pnpm test to run all suites."
    );
    assert.equal(saveRes.code, 0, saveRes.stderr);
    const idMatch = saveRes.stdout.match(/saved (mem_[a-z0-9_]+) \(status=active\)/);
    assert.ok(idMatch, `unexpected save output: ${saveRes.stdout}`);
    const memId = idMatch[1]!;

    const idxRes = await runHelper(["index"]);
    assert.equal(idxRes.code, 0);
    assert.ok(idxRes.stdout.includes("Run LDCA tests"));

    const searchRes = await runHelper(["search", "tests"]);
    assert.equal(searchRes.code, 0);
    assert.ok(searchRes.stdout.includes(memId));

    const getRes = await runHelper(["get", memId]);
    assert.equal(getRes.code, 0);
    assert.ok(getRes.stdout.includes("Use pnpm test to run all suites."));

    const forgetRes = await runHelper(["forget", memId]);
    assert.equal(forgetRes.code, 0);
    assert.ok(forgetRes.stdout.includes(`archived ${memId}`));

    // Control API hard delete + shared listing
    const control = createDaemonControlApp({
      controlToken: "ctrl_test_token",
      getHealth: () => ({ ok: true }),
      listWorkspaces: async () => [],
      memoryService,
      resolveWorkspaceScope: async (id) => (id === "live" ? wsId : null),
      reloadAll: async () => {},
      requestShutdown: () => {},
    });
    const delRes = await control.request(`/workspaces/live/memories/${memId}`, {
      method: "DELETE",
      headers: { authorization: "Bearer ctrl_test_token" },
    });
    assert.equal(delRes.status, 200);
    assert.equal(await memoryService.getForOperator(wsId, memId), null);
  } finally {
    await broker.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("memory-only ldca.yaml edit changes configHash and readShared triggers trust expansion", async () => {
  const dir = tempDir("ldca-mem-cfg-");
  const ldcaHome = path.join(dir, "home");
  const wsDir = path.join(dir, "repo");
  try {
    writeFileSync(path.join(dir, "dummy"), ""); // ensure dir
    const parsedDefaultDaemon = DaemonConfigSchema.parse({});
    assert.equal(parsedDefaultDaemon.memory.enabled, true);
    assert.equal(parsedDefaultDaemon.memory.provider, "sqlite");
    assert.equal(parsedDefaultDaemon.memory.allowShared, false);

    // Load with empty daemon.yaml + allowShared enabled
    const { mkdirSync } = await import("node:fs");
    mkdirSync(ldcaHome, { recursive: true });
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(
      path.join(ldcaHome, "daemon.yaml"),
      "version: 1\nmemory:\n  enabled: true\n  provider: sqlite\n  allowShared: true\n",
      "utf8"
    );
    const daemon = await loadDaemonConfig(ldcaHome);

    writeFileSync(path.join(wsDir, "ldca.yaml"), "version: 1\nname: demo\n", "utf8");
    const c0 = await loadAndResolveWorkspaceConfig({ daemon, inputDir: wsDir, workspaceId: "ws1" });

    writeFileSync(
      path.join(wsDir, "ldca.yaml"),
      "version: 1\nname: demo\nmemory:\n  enabled: true\n  readShared: false\n",
      "utf8"
    );
    const c1 = await loadAndResolveWorkspaceConfig({ daemon, inputDir: wsDir, workspaceId: "ws1" });
    assert.notEqual(c0.configHash, c1.configHash);

    writeFileSync(
      path.join(wsDir, "ldca.yaml"),
      "version: 1\nname: demo\nmemory:\n  enabled: true\n  readShared: true\n",
      "utf8"
    );
    const c2 = await loadAndResolveWorkspaceConfig({ daemon, inputDir: wsDir, workspaceId: "ws1" });
    assert.notEqual(c1.configHash, c2.configHash);
    assert.deepEqual(c2.capabilities.memoryScopes, ["shared"]);

    // Legacy approved capabilities lacking memoryScopes must require re-trust on readShared: true
    const legacyApproved = { ...c0.capabilities };
    delete legacyApproved.memoryScopes;
    const check = isCapabilitySubset(c2.capabilities, legacyApproved);
    assert.equal(check.ok, false);
    assert.ok(check.expansions.some((e) => e.includes("memoryScopes: +shared")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("UI BFF /api/memories serves metrics, enforces CSRF, and runs create/promote/share/archive/delete", async () => {
  const dir = tempDir("ldca-mem-ui-");
  const { mkdirSync } = await import("node:fs");
  const ldcaHome = path.join(dir, "home");
  mkdirSync(ldcaHome, { recursive: true });
  const db = new FactoryDatabase(path.join(ldcaHome, "factory.sqlite"));
  try {
    await db.registry.upsertWorkspace({
      id: "ws_ui",
      slug: "ui-ws",
      inputDir: "/ui",
      inputKey: "k_ui",
      outputDir: "/out",
      configPath: "/ui/ldca.yaml",
      activeConfigHash: null,
      approvedCapsJson: "{}",
      status: "active",
      statusDetail: null,
      maxConcurrent: 1,
      weight: 1,
      vtime: 0,
    });
    const svc = new MemoryService({ provider: db.memory, enabled: true, allowShared: true });
    const pending = await svc.saveForAgent(
      {
        workspaceId: "ws_ui",
        taskId: "t_wh_ui",
        attempt: 1,
        agent: "claude-code",
        triggerSource: "webhook:github",
        readShared: false,
      },
      { kind: "gotcha", title: "Webhook quarantined memory", body: "Verify before promoting.", tags: ["hook"] }
    );
    assert.equal(pending.entry.status, "pending");
  } finally {
    db.close();
  }

  try {
    const { app } = createUiBffApp({ ldcaHome, repoRoot: dir, allowNativePicker: false });
    const hostHeaders = { host: "127.0.0.1:4320" };

    // Initialize session cookie + CSRF token
    const sessRes = await app.request("/api/session", { headers: hostHeaders });
    assert.equal(sessRes.status, 200);
    const cookie = (sessRes.headers.get("set-cookie") ?? "").split(";")[0]!;
    const { csrfToken } = (await sessRes.json()) as { csrfToken: string };
    const authHeaders = { ...hostHeaders, cookie, "x-ldca-csrf": csrfToken, "content-type": "application/json" };

    // CSRF required for mutating memory route
    const noCsrf = await app.request("/api/memories", {
      method: "POST",
      headers: { ...hostHeaders, cookie, "content-type": "application/json" },
      body: JSON.stringify({ scope: "ws_ui", kind: "fact", title: "Blocked", body: "No csrf" }),
    });
    assert.equal(noCsrf.status, 403);

    // Create operator memory via UI BFF
    const createRes = await app.request("/api/memories", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        scope: "ws_ui",
        kind: "decision",
        title: "Keep WAL mode enabled",
        body: "Needed for concurrent UI and daemon reads.",
        tags: ["sqlite"],
        importance: 5,
      }),
    });
    assert.equal(createRes.status, 201);
    const created = (await createRes.json()) as { entry: { id: string } };

    // Fetch metrics
    const listRes = await app.request("/api/memories?scope=ws_ui", { headers: hostHeaders });
    assert.equal(listRes.status, 200);
    const listed = (await listRes.json()) as {
      source: string;
      metrics: {
        total: number;
        byStatus: Record<string, number>;
        byKind: Record<string, number>;
        byTrust: Record<string, number>;
        totalBytes: number;
        capacityUsed: number;
      };
      entries: Array<{ id: string; status: string; bodyBytes: number }>;
    };
    assert.equal(listed.source, "offline");
    assert.equal(listed.metrics.total, 2);
    assert.equal(listed.metrics.byStatus.active, 1);
    assert.equal(listed.metrics.byStatus.pending, 1);
    assert.equal(listed.metrics.byKind.decision, 1);
    assert.equal(listed.metrics.byKind.gotcha, 1);
    assert.equal(listed.metrics.byTrust.operator, 1);
    assert.equal(listed.metrics.byTrust.agent, 1);
    assert.ok(listed.metrics.totalBytes > 40);
    assert.equal(listed.metrics.capacityUsed, 1);

    // Promote pending entry
    const pendingId = listed.entries.find((e) => e.status === "pending")!.id;
    const promRes = await app.request(`/api/memories/${pendingId}/promote`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ scope: "ws_ui" }),
    });
    assert.equal(promRes.status, 200);

    // Share operator entry -> shared scope
    const shareRes = await app.request(`/api/memories/${created.entry.id}/share`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ scope: "ws_ui" }),
    });
    assert.equal(shareRes.status, 201);
    const shared = (await shareRes.json()) as { entry: { id: string } };

    // Archive + hard delete
    const archRes = await app.request(`/api/memories/${created.entry.id}/archive`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ scope: "ws_ui" }),
    });
    assert.equal(archRes.status, 200);

    const delRes = await app.request(`/api/memories/${created.entry.id}?scope=ws_ui`, {
      method: "DELETE",
      headers: authHeaders,
    });
    assert.equal(delRes.status, 200);

    const sharedList = await app.request("/api/memories?scope=shared", { headers: hostHeaders });
    assert.equal(sharedList.status, 200);
    const sharedBody = (await sharedList.json()) as { entries: Array<{ id: string }> };
    assert.ok(sharedBody.entries.some((e) => e.id === shared.entry.id));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
