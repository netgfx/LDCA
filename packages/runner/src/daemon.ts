import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  buildRestartTaskEnvelope,
  TaskEnvelopeSchema,
  TaskQuestionAnswerInputSchema,
  TaskRestartRequestSchema,
  VerifyConfigSchema,
  type BlobStore,
  type HostProbe,
  type ResolvedWorkspaceConfig,
  type RuntimeAdapter,
  type StoredTaskRecord,
  type WorkspaceRecord,
} from "@ldca/contracts";
import {
  AuthSessionManager,
  createDaemonControlApp,
  createMemoryProvider,
  createMultiWorkspaceHooksApp,
  FactoryDatabase,
  loadOrCreateControlToken,
  MemoryService,
  startGatewayServer,
} from "@ldca/gateway";
import type { StorageLayout } from "@ldca/storage";
import {
  loadAndResolveWorkspaceConfig,
  type LoadedDaemonConfig,
} from "@ldca/triggers";
import { resolveEventPriority } from "@ldca/triggers/core";
import { InboxScanner, watchDirectoryHint } from "./inbox-source.js";
import { WfqScheduler } from "./scheduler.js";
import {
  ActiveRunRegistry,
  isRuntimeOutageError,
  RuntimeCircuitBreaker,
  Semaphore,
} from "./worker-pool.js";
import {
  detachWorkspace,
  reloadWorkspace,
  resolveWorkspace,
  setWorkspaceStatus,
  trustWorkspace,
} from "./workspaces.js";

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function acquireSingletonLock(ldcaHome: string): { lockPath: string; release: () => void } {
  mkdirSync(ldcaHome, { recursive: true });
  const lockPath = path.join(ldcaHome, "daemon.lock");

  if (existsSync(lockPath)) {
    const raw = readFileSync(lockPath, "utf8").trim();
    const existingPid = Number(raw);
    if (existingPid && isPidAlive(existingPid)) {
      throw new Error(`LDCA daemon is already running (pid=${existingPid}, lock=${lockPath})`);
    }
    // Stale lock from dead process -> recover cleanly.
    unlinkSync(lockPath);
  }

  writeFileSync(lockPath, `${process.pid}\n`, { flag: "wx" });
  return {
    lockPath,
    release: () => {
      try {
        if (existsSync(lockPath) && readFileSync(lockPath, "utf8").trim() === String(process.pid)) {
          unlinkSync(lockPath);
        }
      } catch {
        // ignore release errors
      }
    },
  };
}

export interface DaemonExecuteParams {
  workspace: WorkspaceRecord;
  task: StoredTaskRecord;
  config: ResolvedWorkspaceConfig;
  db: FactoryDatabase;
  blobStore: BlobStore;
  storage: StorageLayout;
  visualSemaphore: Semaphore;
  signal: AbortSignal;
}

export interface DaemonOptions {
  daemon: LoadedDaemonConfig;
  db: FactoryDatabase;
  blobStore: BlobStore;
  runtime?: RuntimeAdapter & { killContainer?: (name: string) => Promise<void> };
  hostProbe?: HostProbe;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
  stabilityMs?: number;
  drainTimeoutMs?: number;
  enableHttp?: boolean;
  execute?: (params: DaemonExecuteParams) => Promise<void>;
  onLog?: (msg: string) => void;
}

export class LdcaDaemon {
  readonly scheduler: WfqScheduler;
  readonly scanner: InboxScanner;
  readonly activeRuns = new ActiveRunRegistry();
  readonly circuitBreaker = new RuntimeCircuitBreaker();
  readonly visualSemaphore: Semaphore;
  readonly controlToken: string;

  private readonly loadedConfigs = new Map<string, ResolvedWorkspaceConfig>();
  private readonly watchers = new Map<string, () => void>();
  private readonly log: (msg: string) => void;
  private lock: { lockPath: string; release: () => void } | null = null;
  private servers: Array<{ port: number; close: () => Promise<void> }> = [];
  private pollTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private dispatchTimer: NodeJS.Timeout | null = null;
  private stopping = false;
  private controlPort: number | null = null;
  private hooksPort: number | null = null;
  private inFlightTasks: Promise<void>[] = [];
  private readonly authManager: AuthSessionManager;
  private readonly memoryService: MemoryService;

  constructor(private readonly opts: DaemonOptions) {
    this.scheduler = new WfqScheduler(opts.db);
    this.scanner = new InboxScanner(opts.stabilityMs ?? 500);
    this.visualSemaphore = new Semaphore(opts.daemon.config.concurrency.maxVisual);
    this.controlToken = loadOrCreateControlToken(opts.daemon.ldcaHome);
    this.authManager = new AuthSessionManager(opts.db, opts.daemon.ldcaHome);
    const memCfg = opts.daemon.config.memory;
    this.memoryService = new MemoryService({
      provider: createMemoryProvider(memCfg.provider, { factoryDb: opts.db }),
      enabled: memCfg.enabled,
      allowShared: memCfg.allowShared,
      trustedTriggers: memCfg.trustedTriggers,
      limits: memCfg.limits,
      auditSink: (workspaceId) => opts.db.forWorkspace(workspaceId),
    });
    this.log = opts.onLog ?? ((m) => console.log(`[daemon] ${m}`));
  }

  get activeControlPort(): number | null {
    return this.controlPort;
  }

  get activeHooksPort(): number | null {
    return this.hooksPort;
  }

  getConfigSnapshot(workspaceId: string, configHash: string): ResolvedWorkspaceConfig | null {
    const raw = this.opts.db.forWorkspace(workspaceId).getConfigSnapshotSync(configHash);
    if (raw) {
      try {
        return JSON.parse(raw) as ResolvedWorkspaceConfig;
      } catch {
        return null;
      }
    }
    return this.loadedConfigs.get(workspaceId) ?? null;
  }

  private async refreshWorkspaceRegistry(): Promise<void> {
    const all = await this.opts.db.registry.listWorkspaces();
    const seenIds = new Set<string>();
    for (const ws of all) {
      if (!ws.inputDir || ws.status === "detaching") continue;
      seenIds.add(ws.id);

      const rel = await reloadWorkspace({
        db: this.opts.db,
        daemon: this.opts.daemon,
        idOrSlug: ws.id,
      });
      if (rel.workspace.activeConfigHash) {
        const snap = this.getConfigSnapshot(ws.id, rel.workspace.activeConfigHash);
        if (snap) {
          this.loadedConfigs.set(ws.id, snap);
          if (!this.watchers.has(ws.id)) {
            this.watchers.set(
              ws.id,
              watchDirectoryHint(snap.inboxDir, () => {
                if (!this.stopping) void this.scanAndDispatch();
              })
            );
          }
        }
      }
      if (rel.status === "pending_trust") {
        this.log(`Workspace "${ws.slug}" pending trust: ${rel.expansions?.join(", ")}`);
      } else if (rel.status === "unavailable") {
        this.log(`Workspace "${ws.slug}" unavailable (${ws.inputDir})`);
      }
    }

    for (const [id, close] of this.watchers.entries()) {
      if (!seenIds.has(id)) {
        close();
        this.watchers.delete(id);
        this.loadedConfigs.delete(id);
      }
    }
  }

  async scanAndDispatch(): Promise<void> {
    if (this.stopping) return;
    const all = await this.opts.db.registry.listWorkspaces();
    for (const ws of all) {
      if (ws.status !== "active" || !ws.inputDir) continue;
      let cfg = this.loadedConfigs.get(ws.id);
      if (!cfg && ws.activeConfigHash) {
        cfg = this.getConfigSnapshot(ws.id, ws.activeConfigHash) ?? undefined;
        if (cfg) this.loadedConfigs.set(ws.id, cfg);
      }
      if (!cfg) {
        try {
          cfg = await loadAndResolveWorkspaceConfig({
            daemon: this.opts.daemon,
            inputDir: ws.inputDir,
            workspaceId: ws.id,
          });
          this.loadedConfigs.set(ws.id, cfg);
        } catch {
          continue;
        }
      }
      const res = await this.scanner.scanWorkspace({
        db: this.opts.db,
        workspace: ws,
        config: cfg,
      });
      if (res && res.accepted.length > 0) {
        this.log(`Queued ${res.accepted.length} task(s) from "${ws.slug}"`);
      }
      if (res && res.quarantined.length > 0) {
        for (const q of res.quarantined) {
          this.log(`Quarantined ${ws.slug}/${q.filename}: ${q.error}`);
        }
      }
    }
    this.dispatchTick();
  }

  dispatchTick(): void {
    if (this.stopping || this.circuitBreaker.isOpen()) return;
    const { maxGlobal, maxMemoryMb } = this.opts.daemon.config.concurrency;

    while (this.activeRuns.size < maxGlobal) {
      const availableMemoryMb = Math.max(0, maxMemoryMb - this.activeRuns.usedMemoryMb);
      const claimed = this.scheduler.claimNextFairTask("ldca-daemon", {
        availableMemoryMb,
      });
      if (!claimed) break;

      const { workspace, task } = claimed;
      const cfg =
        (task.configHash ? this.getConfigSnapshot(workspace.id, task.configHash) : null) ??
        this.loadedConfigs.get(workspace.id);
      if (!cfg) {
        this.opts.db.forWorkspace(workspace.id).transitionTaskSync({
          taskId: task.id,
          leaseEpoch: task.leaseEpoch,
          allowedFrom: ["provisioning"],
          toState: "failed",
          message: `No config snapshot available for task ${task.id}`,
        });
        continue;
      }

      const abort = new AbortController();
      const containerName = `ldca-agent-${task.id}`;
      this.activeRuns.register({
        taskId: task.id,
        workspaceId: workspace.id,
        containerName,
        leaseEpoch: task.leaseEpoch,
        memoryMb: task.envelope.sandbox.memoryMb,
        abort,
      });

      const runPromise = this.runSingleTask(workspace, task, cfg, abort.signal)
        .finally(() => {
          this.activeRuns.unregister(task.id);
          this.inFlightTasks = this.inFlightTasks.filter((p) => p !== runPromise);
          if (!this.stopping) {
            queueMicrotask(() => this.dispatchTick());
          }
        });
      this.inFlightTasks.push(runPromise);
    }
  }

  private async runSingleTask(
    workspace: WorkspaceRecord,
    task: StoredTaskRecord,
    config: ResolvedWorkspaceConfig,
    signal: AbortSignal
  ): Promise<void> {
    if (!this.opts.execute) {
      this.opts.db.forWorkspace(workspace.id).transitionTaskSync({
        taskId: task.id,
        leaseEpoch: task.leaseEpoch,
        allowedFrom: ["provisioning"],
        toState: "failed",
        message: "Daemon executor not configured",
      });
      return;
    }

    const storage = {
      rootDir: workspace.inputDir,
      outputDirName: workspace.outputDir,
      stateDirName: this.opts.daemon.ldcaHome,
      inboxDirName: config.inboxDir,
      stateDir: this.opts.daemon.ldcaHome,
      dbPath: path.join(this.opts.daemon.ldcaHome, "factory.sqlite"),
      blobsDir: path.join(this.opts.daemon.ldcaHome, "blobs"),
      inboxDir: config.inboxDir,
      getOutputBundleDir: (taskId: string, createdAtIso: string) => {
        const id6 = workspace.id.replace(/^ws_/, "").slice(-6).toLowerCase();
        return path.resolve(
          workspace.outputDir,
          `${workspace.slug}--${id6}`,
          createdAtIso.slice(0, 10),
          taskId
        );
      },
      ensureLocalDirs: async () => {},
    } as unknown as StorageLayout;

    try {
      await this.opts.execute({
        workspace,
        task,
        config,
        db: this.opts.db,
        blobStore: this.opts.blobStore,
        storage,
        visualSemaphore: this.visualSemaphore,
        signal,
      });
      this.circuitBreaker.recordSuccess();
    } catch (err) {
      if (isRuntimeOutageError(err)) {
        const opened = this.circuitBreaker.recordRuntimeFailure();
        this.scheduler.requeueWithoutAttemptPenalty({
          workspaceId: workspace.id,
          taskId: task.id,
          leaseEpoch: task.leaseEpoch,
          delayMs: 15_000,
          reason: err instanceof Error ? err.message : String(err),
        });
        if (opened) {
          this.log("Runtime circuit breaker OPENED (pausing claims; attempts preserved)");
        }
      } else {
        this.log(
          `Task ${task.id} (${workspace.slug}) failed: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  }

  private heartbeatTick(): void {
    const owned = this.activeRuns.ownedTaskIds();
    for (const run of this.activeRuns.list()) {
      this.opts.db.forWorkspace(run.workspaceId).heartbeatTaskSync(run.taskId, run.leaseEpoch);
    }
    const recovered = this.scheduler.recoverExpiredLeases({ ownedTaskIds: owned });
    if (recovered.requeued.length > 0 || recovered.deadLettered.length > 0) {
      this.log(
        `Lease recovery: requeued=${recovered.requeued.length} dead_lettered=${recovered.deadLettered.length}`
      );
    }
  }

  private async findTaskWorkspace(
    workspaceIdHint: string | undefined,
    taskId: string
  ): Promise<{ workspace: WorkspaceRecord; task: StoredTaskRecord } | null> {
    if (workspaceIdHint) {
      const ws = await resolveWorkspace(this.opts.db, workspaceIdHint);
      if (!ws) return null;
      const task = await this.opts.db.forWorkspace(ws.id).getTask(taskId);
      return task ? { workspace: ws, task } : null;
    }
    const all = await this.opts.db.registry.listWorkspaces();
    for (const ws of all) {
      const task = await this.opts.db.forWorkspace(ws.id).getTask(taskId);
      if (task) return { workspace: ws, task };
    }
    return null;
  }

  private async summarizeWorkspace(ws: WorkspaceRecord) {
    const tasks = await this.opts.db.forWorkspace(ws.id).listTasks({ limit: 500 });
    let queued = 0;
    let running = 0;
    let waitingForResponse = 0;
    let awaitingReview = 0;
    for (const t of tasks) {
      if (t.state === "queued") queued++;
      else if (t.state === "provisioning" || t.state === "running" || t.state === "verifying") running++;
      else if (t.state === "waiting_for_response") waitingForResponse++;
      else if (t.state === "awaiting_review") awaitingReview++;
    }
    let approvedCaps: unknown = null;
    try {
      approvedCaps = JSON.parse(ws.approvedCapsJson);
    } catch {
      approvedCaps = null;
    }
    return {
      ...ws,
      approvedCaps,
      counts: { queued, running, waitingForResponse, awaitingReview, total: tasks.length },
    };
  }

  private buildControlApp() {
    const { concurrency, runtime } = this.opts.daemon.config;
    return createDaemonControlApp({
      controlToken: this.controlToken,
      getHealth: () => ({
        ok: true,
        service: "ldca-daemon",
        pid: process.pid,
        ldcaHome: this.opts.daemon.ldcaHome,
        runtime: runtime.preferred,
        controlPort: this.controlPort,
        hooksPort: this.hooksPort,
        activeRuns: this.activeRuns.size,
        usedMemoryMb: this.activeRuns.usedMemoryMb,
        maxGlobal: concurrency.maxGlobal,
        maxMemoryMb: concurrency.maxMemoryMb,
        circuitBreaker: this.circuitBreaker.state,
        stopping: this.stopping,
      }),
      listWorkspaces: async () => {
        const list = await this.opts.db.registry.listWorkspaces();
        return Promise.all(list.map((ws) => this.summarizeWorkspace(ws)));
      },
      getWorkspace: async (idOrSlug) => {
        const ws = await resolveWorkspace(this.opts.db, idOrSlug);
        if (!ws) return null;
        const summary = await this.summarizeWorkspace(ws);
        const snap = ws.activeConfigHash ? this.getConfigSnapshot(ws.id, ws.activeConfigHash) : null;
        return { workspace: summary, config: snap };
      },
      setWorkspaceStatus: async (idOrSlug, status) => {
        try {
          const ws = await setWorkspaceStatus(this.opts.db, idOrSlug, status);
          if (status === "active") queueMicrotask(() => this.dispatchTick());
          return { ok: true, body: { workspace: await this.summarizeWorkspace(ws) } };
        } catch (err) {
          return { ok: false, status: 404, error: err instanceof Error ? err.message : String(err) };
        }
      },
      trustWorkspace: async (idOrSlug) => {
        try {
          const res = await trustWorkspace({ db: this.opts.db, daemon: this.opts.daemon, idOrSlug });
          this.loadedConfigs.set(res.workspace.id, res.config);
          queueMicrotask(() => void this.scanAndDispatch());
          return { ok: true, body: { workspace: await this.summarizeWorkspace(res.workspace) } };
        } catch (err) {
          return { ok: false, status: 400, error: err instanceof Error ? err.message : String(err) };
        }
      },
      reloadWorkspace: async (idOrSlug) => {
        try {
          const res = await reloadWorkspace({ db: this.opts.db, daemon: this.opts.daemon, idOrSlug });
          if (res.workspace.activeConfigHash) {
            const snap = this.getConfigSnapshot(res.workspace.id, res.workspace.activeConfigHash);
            if (snap) this.loadedConfigs.set(res.workspace.id, snap);
          }
          return {
            ok: true,
            body: {
              workspace: await this.summarizeWorkspace(res.workspace),
              status: res.status,
              expansions: res.expansions,
              error: res.error,
            },
          };
        } catch (err) {
          return { ok: false, status: 404, error: err instanceof Error ? err.message : String(err) };
        }
      },
      detachWorkspace: async (idOrSlug, opts) => {
        try {
          const ws = await detachWorkspace({
            db: this.opts.db,
            idOrSlug,
            cancelRunning: opts.cancelRunning,
            purge: opts.purge,
          });
          if (opts.cancelRunning) {
            for (const run of this.activeRuns.list()) {
              if (run.workspaceId === ws.id) run.abort.abort();
            }
          }
          const closeWatch = this.watchers.get(ws.id);
          if (closeWatch) {
            closeWatch();
            this.watchers.delete(ws.id);
          }
          this.loadedConfigs.delete(ws.id);
          return { ok: true, body: { workspace: ws, purged: Boolean(opts.purge) } };
        } catch (err) {
          return { ok: false, status: 404, error: err instanceof Error ? err.message : String(err) };
        }
      },
      listTasks: async ({ workspaceId, limit = 100 }) => {
        const attachQuestion = (wsId: string, wsSlug: string, t: StoredTaskRecord) => {
          const openQ = t.state === "waiting_for_response"
            ? this.opts.db.questions.getOpenQuestionForTask(wsId, t.id)
            : null;
          return {
            ...t,
            workspaceSlug: wsSlug,
            ...(openQ ? { openQuestion: openQ } : {}),
          };
        };
        if (workspaceId) {
          const ws = await resolveWorkspace(this.opts.db, workspaceId);
          if (!ws) return [];
          const rows = await this.opts.db.forWorkspace(ws.id).listTasks({ limit });
          return rows.map((t) => attachQuestion(ws.id, ws.slug, t));
        }
        const allWs = await this.opts.db.registry.listWorkspaces();
        const combined: Array<Record<string, unknown> & { updatedAt: string }> = [];
        for (const ws of allWs) {
          const rows = await this.opts.db.forWorkspace(ws.id).listTasks({ limit });
          for (const t of rows) combined.push(attachQuestion(ws.id, ws.slug, t));
        }
        combined.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        return combined.slice(0, limit);
      },
      getTask: async (workspaceId, taskId) => {
        const found = await this.findTaskWorkspace(workspaceId, taskId);
        if (!found) return null;
        const store = this.opts.db.forWorkspace(found.workspace.id);
        return {
          task: { ...found.task, workspaceSlug: found.workspace.slug },
          events: await store.listEvents(found.task.id),
          artifacts: await store.listArtifacts(found.task.id),
          questions: this.opts.db.questions.listQuestionsForTask(found.workspace.id, found.task.id),
        };
      },
      listQuestions: async (workspaceId) => {
        if (workspaceId) {
          const ws = await resolveWorkspace(this.opts.db, workspaceId);
          return ws ? this.opts.db.questions.listOpenQuestions(ws.id) : [];
        }
        return this.opts.db.questions.listOpenQuestions();
      },
      answerTask: async (workspaceId, taskId, body) => {
        const parsed = TaskQuestionAnswerInputSchema.safeParse(body);
        if (!parsed.success) {
          return {
            ok: false,
            status: 400,
            error: parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "),
          };
        }
        const found = await this.findTaskWorkspace(workspaceId, taskId);
        if (!found) return { ok: false, status: 404, error: "Task not found" };
        if (found.task.state !== "waiting_for_response") {
          return {
            ok: false,
            status: 409,
            error: `Task state is "${found.task.state}", not waiting_for_response`,
          };
        }
        const answered = this.opts.db.questions.answerAndRequeueTask({
          workspaceId: found.workspace.id,
          taskId: found.task.id,
          questionId: parsed.data.questionId,
          answer: parsed.data.answer,
          answeredBy: parsed.data.answeredBy ?? "operator",
          answerSource: "api",
        });
        if (!answered) {
          return { ok: false, status: 409, error: "No open question found for this task" };
        }
        queueMicrotask(() => this.dispatchTick());
        const updatedTask = await this.opts.db.forWorkspace(found.workspace.id).getTask(found.task.id);
        return { ok: true, body: { ok: true, question: answered, task: updatedTask } };
      },
      enqueueTask: async (idOrSlug, body) => {
        const ws = await resolveWorkspace(this.opts.db, idOrSlug);
        if (!ws) return { ok: false, status: 404, error: `Unknown workspace: ${idOrSlug}` };
        if (ws.status !== "active") {
          return { ok: false, status: 409, error: `Workspace "${ws.slug}" is ${ws.status}` };
        }
        const cfg =
          (ws.activeConfigHash ? this.getConfigSnapshot(ws.id, ws.activeConfigHash) : null) ??
          this.loadedConfigs.get(ws.id);
        if (!cfg) {
          return { ok: false, status: 409, error: `Workspace "${ws.slug}" has no loaded config` };
        }
        const title = typeof body.title === "string" ? body.title.trim() : "";
        const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
        if (!title || !prompt) {
          return { ok: false, status: 400, error: "Both title and prompt are required" };
        }
        const agent =
          typeof body.agent === "string" && body.agent.trim()
            ? body.agent.trim()
            : cfg.resolved.defaults.agent;
        if (!cfg.resolved.agents[agent]) {
          return { ok: false, status: 400, error: `Unknown agent profile "${agent}"` };
        }
        const labels = Array.isArray(body.labels)
          ? body.labels.filter((l): l is string => typeof l === "string" && l.trim().length > 0)
          : [];
        const rawPriority = body.priority ?? cfg.resolved.defaults.priority;
        if (
          typeof rawPriority !== "number" ||
          !Number.isInteger(rawPriority) ||
          rawPriority < 0 ||
          rawPriority > 9
        ) {
          return { ok: false, status: 400, error: "priority must be an integer between 0 and 9" };
        }
        const priority = resolveEventPriority(
          rawPriority,
          labels,
          cfg.resolved.labelPriorities,
          this.opts.daemon.config.labelPriorities
        );
        const verifyInput =
          body.verify && typeof body.verify === "object" && !Array.isArray(body.verify)
            ? body.verify
            : cfg.resolved.defaults.verify;
        const verifyParsed = VerifyConfigSchema.safeParse(verifyInput);
        if (!verifyParsed.success) {
          return { ok: false, status: 400, error: verifyParsed.error.message };
        }
        const nowMs = Date.now();
        const taskId = `task_${nowMs.toString(36)}_${randomBytes(4).toString("hex")}`;
        const idempotencyKey =
          typeof body.idempotencyKey === "string" && body.idempotencyKey.trim()
            ? body.idempotencyKey.trim()
            : `api:${taskId}`;
        const envelope = TaskEnvelopeSchema.parse({
          id: taskId,
          idempotencyKey,
          title,
          prompt,
          trigger: { source: "api:control", ruleId: "direct-api" },
          agent,
          authMode: cfg.resolved.defaults.authMode,
          sandbox: cfg.resolved.defaults.sandbox,
          verify: verifyParsed.data,
          approvalRequired: Boolean(body.approvalRequired),
          priority,
          createdAt: new Date(nowMs).toISOString(),
          metadata: { labels },
        });
        const accepted = await this.opts.db.forWorkspace(ws.id).acceptEvent({
          dedupeKey: idempotencyKey,
          cooldownMs: 0,
          nowMs,
          envelope,
          configHash: cfg.configHash,
        });
        if (!accepted.accepted || !accepted.task) {
          return { ok: false, status: 409, error: accepted.reason };
        }
        queueMicrotask(() => this.dispatchTick());
        return {
          ok: true,
          status: 202,
          body: { accepted: true, task: { ...accepted.task, workspaceSlug: ws.slug } },
        };
      },
      approveTask: async (workspaceId, taskId) => {
        const found = await this.findTaskWorkspace(workspaceId, taskId);
        if (!found) return { ok: false, status: 404, error: "Task not found" };
        if (found.task.state !== "awaiting_review") {
          return {
            ok: false,
            status: 409,
            error: `Task state is "${found.task.state}", not awaiting_review`,
          };
        }
        const store = this.opts.db.forWorkspace(found.workspace.id);
        const ok = await store.transitionTask({
          taskId: found.task.id,
          leaseEpoch: found.task.leaseEpoch,
          allowedFrom: ["awaiting_review"],
          toState: "completed",
          message: "Approved by operator",
        });
        if (!ok) return { ok: false, status: 409, error: "Task state changed concurrently" };
        return { ok: true, body: { task: await store.getTask(found.task.id) } };
      },
      cancelTask: async (workspaceId, taskId) => {
        const found = await this.findTaskWorkspace(workspaceId, taskId);
        if (!found) return { ok: false, status: 404, error: "Task not found" };
        const store = this.opts.db.forWorkspace(found.workspace.id);
        const updated = await store.requestCancel(found.task.id, {
          message: "Cancelled by operator",
        });
        if (!updated) return { ok: false, status: 404, error: "Task not found" };
        for (const run of this.activeRuns.list()) {
          if (run.taskId === found.task.id && run.workspaceId === found.workspace.id) {
            run.abort.abort();
          }
        }
        return { ok: true, body: { task: updated } };
      },
      restartTask: async (workspaceId, taskId, body) => {
        const parsed = TaskRestartRequestSchema.safeParse(body);
        if (!parsed.success) {
          return {
            ok: false,
            status: 400,
            error: parsed.error.issues
              .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
              .join("; "),
          };
        }
        const overrides = parsed.data;
        const found = await this.findTaskWorkspace(workspaceId, taskId);
        if (!found) return { ok: false, status: 404, error: "Task not found" };
        const { workspace: ws, task: source } = found;
        if (ws.status !== "active") {
          return { ok: false, status: 409, error: `Workspace "${ws.slug}" is ${ws.status}` };
        }
        const targetHash = overrides.useLatestConfig
          ? ws.activeConfigHash ?? source.configHash
          : source.configHash || ws.activeConfigHash;
        const cfg =
          (targetHash ? this.getConfigSnapshot(ws.id, targetHash) : null) ??
          this.loadedConfigs.get(ws.id);
        if (!cfg) {
          return { ok: false, status: 409, error: `Workspace "${ws.slug}" has no loaded config` };
        }
        const chosenAgent = overrides.agent?.trim() || source.envelope.agent;
        if (!cfg.resolved.agents[chosenAgent]) {
          return {
            ok: false,
            status: 400,
            error: `Unknown agent profile "${chosenAgent}" in workspace "${ws.slug}"`,
          };
        }
        const nowMs = Date.now();
        const newTaskId = `task_${nowMs.toString(36)}_${randomBytes(4).toString("hex")}`;
        const envelope = buildRestartTaskEnvelope({
          source,
          overrides,
          newTaskId,
          nowMs,
          resolvedDefaults: cfg.resolved.defaults,
        });
        const store = this.opts.db.forWorkspace(ws.id);
        const accepted = await store.acceptEvent({
          dedupeKey: envelope.idempotencyKey,
          cooldownMs: 0,
          nowMs,
          envelope,
          configHash: cfg.configHash,
        });
        if (!accepted.accepted || !accepted.task) {
          return { ok: false, status: 409, error: accepted.reason };
        }
        await store.appendEvent(
          {
            ts: new Date(nowMs).toISOString(),
            taskId: accepted.task.id,
            source: "gateway",
            kind: "info",
            message: `Restarted from ${source.id} (agent=${chosenAgent}, config=${overrides.useLatestConfig ? "latest" : "pinned"})`,
            data: {
              restartedFromTaskId: source.id,
              restartRootTaskId: envelope.metadata.restartRootTaskId,
              agent: chosenAgent,
              useLatestConfig: overrides.useLatestConfig,
            },
          },
          { attempt: 1 }
        );
        queueMicrotask(() => this.dispatchTick());
        return {
          ok: true,
          status: 202,
          body: {
            accepted: true,
            restartedFromTaskId: source.id,
            task: { ...accepted.task, workspaceSlug: ws.slug },
          },
        };
      },
      memoryService: this.memoryService,
      resolveWorkspaceScope: async (idOrSlug) => (await resolveWorkspace(this.opts.db, idOrSlug))?.id ?? null,
      reloadAll: () => this.refreshWorkspaceRegistry(),
      requestShutdown: () => setTimeout(() => void this.stop(), 50),
    });
  }

  async start(): Promise<void> {
    this.lock = acquireSingletonLock(this.opts.daemon.ldcaHome);
    const recovered = this.scheduler.recoverExpiredLeases({ ownedTaskIds: new Set() });
    if (recovered.requeued.length > 0 || recovered.deadLettered.length > 0) {
      this.log(
        `Startup recovery: requeued=${recovered.requeued.length} dead_lettered=${recovered.deadLettered.length}`
      );
    }

    await this.refreshWorkspaceRegistry();

    if (this.opts.enableHttp !== false) {
      const { controlHost, controlPort, hooksHost, hooksPort } = this.opts.daemon.config.gateway;
      const srv = await startGatewayServer(this.buildControlApp(), controlHost, controlPort);
      this.controlPort = srv.port;
      this.servers.push(srv);

      const hooksApp = createMultiWorkspaceHooksApp({
        registry: this.opts.db.registry,
        forWorkspace: (wsId) => this.opts.db.forWorkspace(wsId),
        resolveWorkspaceConfig: async (wsId, hash) =>
          hash ? this.getConfigSnapshot(wsId, hash) : this.loadedConfigs.get(wsId) ?? null,
        getHookSecret: async (wsId, hookId) => {
          const res = await this.authManager.getValidToken(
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
          return res?.ok ? res.token : null;
        },
        isDraining: () => this.stopping,
        onAccepted: () => queueMicrotask(() => this.dispatchTick()),
        onIssueComment: async ({ workspaceId, provider, repoOrProject, issueNumber, commentBody, authorLogin, authorAssociation }) => {
          const openQ = this.opts.db.questions.findOpenForIssue(
            workspaceId,
            provider,
            repoOrProject,
            issueNumber
          );
          if (!openQ) return { answered: false };

          const expectedCreator = openQ.externalRef?.creatorLogin?.toLowerCase();
          const actualAuthor = authorLogin?.toLowerCase();
          const trustedAssoc =
            provider === "github" &&
            authorAssociation !== null &&
            ["OWNER", "MEMBER", "COLLABORATOR"].includes(authorAssociation.toUpperCase());
          if (expectedCreator && actualAuthor !== expectedCreator && !trustedAssoc) {
            return {
              answered: false,
              reason: `Ignored reply from @${authorLogin ?? "unknown"} (awaiting creator @${openQ.externalRef?.creatorLogin})`,
            };
          }

          const answered = this.opts.db.questions.answerAndRequeueTask({
            workspaceId,
            taskId: openQ.taskId,
            questionId: openQ.id,
            answer: commentBody,
            answeredBy: authorLogin ? `@${authorLogin}` : provider,
            answerSource: provider,
          });
          if (!answered) return { answered: false };
          return { answered: true, questionId: answered.id, taskId: answered.taskId };
        },
      });
      const hooksSrv = await startGatewayServer(hooksApp, hooksHost, hooksPort);
      this.hooksPort = hooksSrv.port;
      this.servers.push(hooksSrv);

      writeFileSync(
        path.join(this.opts.daemon.ldcaHome, "daemon.port"),
        `${srv.port}\n`,
        "utf8"
      );
      this.log(
        `Daemon control API: http://${controlHost}:${srv.port} (token in ${path.join(this.opts.daemon.ldcaHome, "control.token")})`
      );
      this.log(`Daemon hooks API:   http://${hooksHost}:${hooksSrv.port}/w/:workspaceId/hooks/:hookId`);
    }

    const pollMs = this.opts.pollIntervalMs ?? 10_000;
    const heartbeatMs = this.opts.heartbeatIntervalMs ?? 15_000;

    await this.scanAndDispatch();
    this.pollTimer = setInterval(() => {
      void this.refreshWorkspaceRegistry().then(() => this.scanAndDispatch());
    }, pollMs);
    this.heartbeatTimer = setInterval(() => this.heartbeatTick(), heartbeatMs);
    this.dispatchTimer = setInterval(() => this.dispatchTick(), 1_000);
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;

    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.dispatchTimer) clearInterval(this.dispatchTimer);
    for (const close of this.watchers.values()) close();
    this.watchers.clear();

    const drainMs = this.opts.drainTimeoutMs ?? 30_000;
    if (this.inFlightTasks.length > 0) {
      await Promise.race([
        Promise.allSettled(this.inFlightTasks),
        new Promise<void>((r) => setTimeout(r, drainMs)),
      ]);
    }

    for (const run of this.activeRuns.list()) {
      run.abort.abort();
      if (this.opts.runtime?.killContainer) {
        await this.opts.runtime.killContainer(run.containerName).catch(() => {});
      }
    }

    await Promise.allSettled(this.servers.map((s) => s.close()));
    this.servers = [];
    try {
      this.opts.db.raw.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    } catch {
      // ignore if db already closed
    }
    const portFile = path.join(this.opts.daemon.ldcaHome, "daemon.port");
    if (existsSync(portFile)) {
      try {
        unlinkSync(portFile);
      } catch {
        // ignore
      }
    }
    this.lock?.release();
    this.lock = null;
  }
}
