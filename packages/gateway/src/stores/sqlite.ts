import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { SqliteMemoryProvider } from "./sqlite-memory.js";
import type {
  AcceptEventParams,
  AcceptEventResult,
  AgentEvent,
  AuthVaultStore,
  StoredArtifactRecord,
  StoredAuthSessionRecord,
  StoredTaskRecord,
  TaskEnvelope,
  TaskState,
  TransitionTaskParams,
  WorkspaceRecord,
  WorkspaceRegistryStore,
  WorkspaceStore,
} from "@ldca/contracts";

interface TaskRow {
  id: string;
  workspace_id: string;
  config_hash: string;
  idempotency_key: string;
  state: TaskState;
  envelope_json: string;
  priority: number;
  queued_ms: number;
  not_before_ms: number;
  attempts: number;
  max_attempts: number;
  lease_owner: string | null;
  lease_epoch: number;
  lease_expires_ms: number | null;
  cancel_requested_ms: number | null;
  failure_class: string | null;
  updated_at: string;
}

function mapTaskRow(row: TaskRow): StoredTaskRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    configHash: row.config_hash,
    idempotencyKey: row.idempotency_key,
    state: row.state,
    envelope: JSON.parse(row.envelope_json) as TaskEnvelope,
    priority: row.priority,
    queuedMs: row.queued_ms,
    notBeforeMs: row.not_before_ms,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    leaseOwner: row.lease_owner,
    leaseEpoch: row.lease_epoch,
    leaseExpiresMs: row.lease_expires_ms,
    cancelRequestedMs: row.cancel_requested_ms,
    failureClass: row.failure_class,
    updatedAt: row.updated_at,
  };
}

interface ArtifactRow {
  id: number;
  workspace_id: string;
  task_id: string;
  attempt: number;
  filename: string;
  content_type: string;
  blob_key: string;
  bytes: number;
  sha256: string;
  sealed: number;
  created_at: string;
}

function mapArtifactRow(row: ArtifactRow): StoredArtifactRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    taskId: row.task_id,
    attempt: row.attempt,
    filename: row.filename,
    contentType: row.content_type,
    blobKey: row.blob_key,
    bytes: row.bytes,
    sha256: row.sha256,
    sealed: row.sealed !== 0,
    createdAt: row.created_at,
  };
}

interface AuthSessionRow {
  scope: string;
  name: string;
  strategy: StoredAuthSessionRecord["strategy"];
  binding_hash: string;
  version: number;
  secret_enc: string;
  refresh_token_enc: string | null;
  token_type: string | null;
  metadata_json: string | null;
  issued_at: string;
  expires_at: string | null;
}

function mapAuthRow(row: AuthSessionRow): StoredAuthSessionRecord {
  return {
    scope: row.scope,
    name: row.name,
    strategy: row.strategy,
    bindingHash: row.binding_hash,
    version: row.version,
    secretEnc: row.secret_enc,
    refreshTokenEnc: row.refresh_token_enc,
    tokenType: row.token_type,
    metadataJson: row.metadata_json,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
  };
}

export class SqliteTxRunner {
  private depth = 0;

  constructor(private readonly db: DatabaseSync) {}

  runSync<T>(fn: () => T): T {
    if (this.depth > 0) {
      this.depth++;
      try {
        return fn();
      } finally {
        this.depth--;
      }
    }
    this.db.exec("BEGIN IMMEDIATE;");
    this.depth = 1;
    try {
      const result = fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    } finally {
      this.depth = 0;
    }
  }

  async run<T>(fn: () => Promise<T> | T): Promise<T> {
    if (this.depth > 0) {
      this.depth++;
      try {
        return await fn();
      } finally {
        this.depth--;
      }
    }
    this.db.exec("BEGIN IMMEDIATE;");
    this.depth = 1;
    try {
      const result = await fn();
      this.db.exec("COMMIT;");
      return result;
    } catch (err) {
      this.db.exec("ROLLBACK;");
      throw err;
    } finally {
      this.depth = 0;
    }
  }
}

const WS_INTERNALS = new WeakMap<
  SqliteWorkspaceStore,
  { db: DatabaseSync; tx: SqliteTxRunner }
>();

export class SqliteWorkspaceStore implements WorkspaceStore {
  readonly workspaceId: string;

  constructor(db: DatabaseSync, tx: SqliteTxRunner, workspaceId: string) {
    this.workspaceId = workspaceId;
    WS_INTERNALS.set(this, { db, tx });
  }

  private get db(): DatabaseSync {
    return WS_INTERNALS.get(this)!.db;
  }

  private get tx(): SqliteTxRunner {
    return WS_INTERNALS.get(this)!.tx;
  }

  acceptEventSync(params: AcceptEventParams): AcceptEventResult {
    return this.tx.runSync(() => {
      if (params.delivery) {
        const existingDelivery = this.db
          .prepare(
            "SELECT task_id FROM hook_deliveries WHERE workspace_id = ? AND hook_id = ? AND delivery_id = ?"
          )
          .get(this.workspaceId, params.delivery.hookId, params.delivery.deliveryId) as
          | { task_id: string | null }
          | undefined;
        if (existingDelivery) {
          return {
            accepted: false,
            duplicateDelivery: true,
            existingTaskId: existingDelivery.task_id,
            reason: `duplicate delivery ignored (${params.delivery.deliveryId})`,
          };
        }
      }

      const dedupeRow = this.db
        .prepare(
          `INSERT INTO dedupe (workspace_id, dedupe_key, last_seen_ms)
           VALUES (?, ?, ?)
           ON CONFLICT(workspace_id, dedupe_key) DO UPDATE SET last_seen_ms = excluded.last_seen_ms
             WHERE ? > 0 AND excluded.last_seen_ms - dedupe.last_seen_ms >= ?
           RETURNING 1 AS ok`
        )
        .get(
          this.workspaceId,
          params.dedupeKey,
          params.nowMs,
          params.cooldownMs,
          params.cooldownMs
        ) as { ok: number } | undefined;

      if (!dedupeRow) {
        return {
          accepted: false,
          reason:
            params.cooldownMs > 0
              ? `cooldown active for ${params.dedupeKey}`
              : `duplicate event ignored (${params.dedupeKey})`,
        };
      }

      const task = this.enqueueTaskSync(params.envelope, {
        configHash: params.configHash,
        maxAttempts: params.maxAttempts,
        nowMs: params.nowMs,
      });

      if (params.delivery) {
        this.db
          .prepare(
            `INSERT INTO hook_deliveries (workspace_id, hook_id, delivery_id, body_sha256, task_id, received_ms)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(
            this.workspaceId,
            params.delivery.hookId,
            params.delivery.deliveryId,
            params.delivery.bodySha256,
            task.id,
            params.nowMs
          );
      }

      return { accepted: true, task, reason: `accepted (${params.envelope.trigger.ruleId})` };
    });
  }

  async acceptEvent(params: AcceptEventParams): Promise<AcceptEventResult> {
    return this.acceptEventSync(params);
  }

  enqueueTaskSync(
    envelope: TaskEnvelope,
    opts: { configHash?: string; maxAttempts?: number; nowMs?: number } = {}
  ): StoredTaskRecord {
    const nowMs = opts.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const priority = Math.max(0, Math.min(9, Math.round(envelope.priority)));

    this.db
      .prepare(
        `INSERT INTO tasks (
          id, workspace_id, config_hash, idempotency_key, state, envelope_json,
          priority, queued_ms, not_before_ms, attempts, max_attempts, lease_owner,
          lease_epoch, lease_expires_ms, cancel_requested_ms, failure_class, updated_at
        ) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, 0, 0, ?, NULL, 0, NULL, NULL, NULL, ?)`
      )
      .run(
        envelope.id,
        this.workspaceId,
        opts.configHash ?? "",
        envelope.idempotencyKey,
        JSON.stringify(envelope),
        priority,
        nowMs,
        opts.maxAttempts ?? 2,
        nowIso
      );

    this.appendEventSync(
      {
        ts: nowIso,
        taskId: envelope.id,
        source: "gateway",
        kind: "state",
        message: `Enqueued task "${envelope.title}" for agent "${envelope.agent}"`,
        data: { state: "queued", ruleId: envelope.trigger.ruleId, priority },
      },
      { attempt: 0 }
    );

    return this.getTaskSync(envelope.id)!;
  }

  async enqueueTask(
    envelope: TaskEnvelope,
    opts?: { configHash?: string; maxAttempts?: number; nowMs?: number }
  ): Promise<StoredTaskRecord> {
    return this.enqueueTaskSync(envelope, opts);
  }

  getTaskSync(taskId: string): StoredTaskRecord | null {
    const row = this.db
      .prepare("SELECT * FROM tasks WHERE workspace_id = ? AND id = ?")
      .get(this.workspaceId, taskId) as TaskRow | undefined;
    return row ? mapTaskRow(row) : null;
  }

  async getTask(taskId: string): Promise<StoredTaskRecord | null> {
    return this.getTaskSync(taskId);
  }

  listTasksSync(opts: { limit?: number; state?: TaskState } = {}): StoredTaskRecord[] {
    const limit = Math.max(1, Math.min(500, opts.limit ?? 100));
    const rows = opts.state
      ? (this.db
          .prepare(
            "SELECT * FROM tasks WHERE workspace_id = ? AND state = ? ORDER BY updated_at DESC LIMIT ?"
          )
          .all(this.workspaceId, opts.state, limit) as unknown as TaskRow[])
      : (this.db
          .prepare(
            "SELECT * FROM tasks WHERE workspace_id = ? ORDER BY updated_at DESC LIMIT ?"
          )
          .all(this.workspaceId, limit) as unknown as TaskRow[]);
    return rows.map(mapTaskRow);
  }

  async listTasks(opts?: { limit?: number; state?: TaskState }): Promise<StoredTaskRecord[]> {
    return this.listTasksSync(opts);
  }

  claimNextTaskSync(
    workerId: string,
    opts: { nowMs?: number; leaseDurationMs?: number } = {}
  ): StoredTaskRecord | null {
    const nowMs = opts.nowMs ?? Date.now();
    const leaseMs = opts.leaseDurationMs ?? 60_000;
    const nowIso = new Date(nowMs).toISOString();

    return this.tx.runSync(() => {
      const row = this.db
        .prepare(
          `UPDATE tasks
           SET state = 'provisioning',
               lease_owner = ?,
               lease_epoch = lease_epoch + 1,
               lease_expires_ms = ?,
               attempts = attempts + 1,
               updated_at = ?
           WHERE id = (
             SELECT id FROM tasks
             WHERE workspace_id = ? AND state = 'queued' AND not_before_ms <= ? AND cancel_requested_ms IS NULL
             ORDER BY priority - ((? - queued_ms) / 300000.0), queued_ms ASC, id ASC
             LIMIT 1
           )
           RETURNING *`
        )
        .get(workerId, nowMs + leaseMs, nowIso, this.workspaceId, nowMs, nowMs) as
        | TaskRow
        | undefined;

      if (!row) return null;
      this.appendEventSync(
        {
          ts: nowIso,
          taskId: row.id,
          source: "gateway",
          kind: "state",
          message: `Lease claimed by ${workerId} (epoch=${row.lease_epoch}, attempt=${row.attempts})`,
          data: { state: "provisioning", leaseEpoch: row.lease_epoch, attempt: row.attempts },
        },
        { attempt: row.attempts }
      );
      return mapTaskRow(row);
    });
  }

  async claimNextTask(
    workerId: string,
    opts?: { nowMs?: number; leaseDurationMs?: number }
  ): Promise<StoredTaskRecord | null> {
    return this.claimNextTaskSync(workerId, opts);
  }

  heartbeatTaskSync(
    taskId: string,
    leaseEpoch: number,
    opts: { nowMs?: number; leaseDurationMs?: number } = {}
  ): boolean {
    const nowMs = opts.nowMs ?? Date.now();
    const leaseMs = opts.leaseDurationMs ?? 60_000;
    const res = this.db
      .prepare(
        `UPDATE tasks
         SET lease_expires_ms = ?, updated_at = ?
         WHERE workspace_id = ? AND id = ? AND lease_epoch = ?
           AND state IN ('provisioning', 'running', 'verifying')`
      )
      .run(nowMs + leaseMs, new Date(nowMs).toISOString(), this.workspaceId, taskId, leaseEpoch);
    return Number(res.changes) > 0;
  }

  async heartbeatTask(
    taskId: string,
    leaseEpoch: number,
    opts?: { nowMs?: number; leaseDurationMs?: number }
  ): Promise<boolean> {
    return this.heartbeatTaskSync(taskId, leaseEpoch, opts);
  }

  transitionTaskSync(params: TransitionTaskParams): boolean {
    if (params.allowedFrom.length === 0) return false;
    const nowIso = new Date().toISOString();
    const placeholders = params.allowedFrom.map(() => "?").join(", ");
    const cancelGuard = params.requireNotCancelled ? "AND cancel_requested_ms IS NULL" : "";
    const clearLease = [
      "completed",
      "waiting_for_response",
      "awaiting_review",
      "failed",
      "cancelled",
      "dead_letter",
      "queued",
    ].includes(params.toState);

    return this.tx.runSync(() => {
      const res = this.db
        .prepare(
          `UPDATE tasks
           SET state = ?,
               lease_owner = CASE WHEN ? THEN NULL ELSE lease_owner END,
               lease_expires_ms = CASE WHEN ? THEN NULL ELSE lease_expires_ms END,
               failure_class = COALESCE(?, failure_class),
               not_before_ms = COALESCE(?, not_before_ms),
               updated_at = ?
           WHERE workspace_id = ? AND id = ? AND lease_epoch = ?
             AND state IN (${placeholders}) ${cancelGuard}`
        )
        .run(
          params.toState,
          clearLease ? 1 : 0,
          clearLease ? 1 : 0,
          params.failureClass ?? null,
          params.notBeforeMs ?? null,
          nowIso,
          this.workspaceId,
          params.taskId,
          params.leaseEpoch,
          ...params.allowedFrom
        );

      if (Number(res.changes) === 0) return false;
      if (params.message) {
        const task = this.getTaskSync(params.taskId);
        this.appendEventSync(
          {
            ts: nowIso,
            taskId: params.taskId,
            source: "gateway",
            kind: "state",
            message: params.message,
            data: { state: params.toState, leaseEpoch: params.leaseEpoch },
          },
          { attempt: task?.attempts ?? 1 }
        );
      }
      return true;
    });
  }

  async transitionTask(params: TransitionTaskParams): Promise<boolean> {
    return this.transitionTaskSync(params);
  }

  requestCancelSync(
    taskId: string,
    opts: { nowMs?: number; message?: string } = {}
  ): StoredTaskRecord | null {
    const nowMs = opts.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    return this.tx.runSync(() => {
      const existing = this.getTaskSync(taskId);
      if (!existing) return null;
      this.revokeTokensSync(taskId);

      if (["completed", "failed", "cancelled", "dead_letter"].includes(existing.state)) {
        return existing;
      }

      const nextState: TaskState =
        existing.state === "queued" ||
        existing.state === "awaiting_review" ||
        existing.state === "waiting_for_response"
          ? "cancelled"
          : existing.state;
      this.db
        .prepare(
          `UPDATE task_questions
           SET status = 'cancelled', answered_at = COALESCE(answered_at, ?)
           WHERE workspace_id = ? AND task_id = ? AND status = 'open'`
        )
        .run(nowIso, this.workspaceId, taskId);
      this.db
        .prepare(
          `UPDATE tasks
           SET cancel_requested_ms = COALESCE(cancel_requested_ms, ?),
               state = ?,
               lease_owner = CASE WHEN ? = 'cancelled' THEN NULL ELSE lease_owner END,
               lease_expires_ms = CASE WHEN ? = 'cancelled' THEN NULL ELSE lease_expires_ms END,
               updated_at = ?
           WHERE workspace_id = ? AND id = ?`
        )
        .run(nowMs, nextState, nextState, nextState, nowIso, this.workspaceId, taskId);

      this.appendEventSync(
        {
          ts: nowIso,
          taskId,
          source: "gateway",
          kind: "state",
          message: opts.message ?? (nextState === "cancelled" ? "Cancelled by operator" : "Cancellation requested"),
          data: { state: nextState, cancelRequestedMs: nowMs },
        },
        { attempt: existing.attempts }
      );
      return this.getTaskSync(taskId);
    });
  }

  async requestCancel(
    taskId: string,
    opts?: { nowMs?: number; message?: string }
  ): Promise<StoredTaskRecord | null> {
    return this.requestCancelSync(taskId, opts);
  }

  appendEventSync(event: AgentEvent, opts: { attempt?: number } = {}): void {
    this.db
      .prepare(
        `INSERT INTO events (workspace_id, task_id, attempt, ts, source, kind, message, data_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        this.workspaceId,
        event.taskId,
        opts.attempt ?? 1,
        event.ts,
        event.source,
        event.kind,
        event.message,
        event.data ? JSON.stringify(event.data) : null
      );
  }

  async appendEvent(event: AgentEvent, opts?: { attempt?: number }): Promise<void> {
    this.appendEventSync(event, opts);
  }

  listEventsSync(taskId: string): AgentEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM events WHERE workspace_id = ? AND task_id = ? ORDER BY seq ASC")
      .all(this.workspaceId, taskId) as Array<{
      task_id: string;
      ts: string;
      source: AgentEvent["source"];
      kind: AgentEvent["kind"];
      message: string;
      data_json: string | null;
    }>;
    return rows.map((r) => ({
      ts: r.ts,
      taskId: r.task_id,
      source: r.source,
      kind: r.kind,
      message: r.message,
      ...(r.data_json ? { data: JSON.parse(r.data_json) as Record<string, unknown> } : {}),
    }));
  }

  async listEvents(taskId: string): Promise<AgentEvent[]> {
    return this.listEventsSync(taskId);
  }

  mintTokenSync(
    taskId: string,
    opts: { attempt?: number; ttlMs?: number; nowMs?: number } = {}
  ): string {
    const nowMs = opts.nowMs ?? Date.now();
    const token = `ldca_tok_${randomBytes(24).toString("hex")}`;
    const hash = createHash("sha256").update(token).digest("hex");
    const expiresMs = opts.ttlMs && opts.ttlMs > 0 ? nowMs + opts.ttlMs : null;
    this.db
      .prepare(
        `INSERT INTO tokens (token_hash, workspace_id, task_id, attempt, revoked, created_at, expires_ms)
         VALUES (?, ?, ?, ?, 0, ?, ?)`
      )
      .run(hash, this.workspaceId, taskId, opts.attempt ?? 1, new Date(nowMs).toISOString(), expiresMs);
    return token;
  }

  async mintToken(
    taskId: string,
    opts?: { attempt?: number; ttlMs?: number; nowMs?: number }
  ): Promise<string> {
    return this.mintTokenSync(taskId, opts);
  }

  verifyTokenSync(
    token: string,
    nowMs = Date.now()
  ): { taskId: string; workspaceId: string; attempt: number } | null {
    const hash = createHash("sha256").update(token).digest("hex");
    const row = this.db
      .prepare(
        "SELECT task_id, workspace_id, attempt, revoked, expires_ms FROM tokens WHERE token_hash = ? AND workspace_id = ?"
      )
      .get(hash, this.workspaceId) as
      | {
          task_id: string;
          workspace_id: string;
          attempt: number;
          revoked: number;
          expires_ms: number | null;
        }
      | undefined;
    if (!row || row.revoked !== 0) return null;
    if (row.expires_ms !== null && nowMs >= row.expires_ms) return null;
    return { taskId: row.task_id, workspaceId: row.workspace_id, attempt: row.attempt };
  }

  async verifyToken(
    token: string,
    nowMs = Date.now()
  ): Promise<{ taskId: string; workspaceId: string; attempt: number } | null> {
    return this.verifyTokenSync(token, nowMs);
  }

  revokeTokensSync(taskId: string): void {
    this.db
      .prepare("UPDATE tokens SET revoked = 1 WHERE workspace_id = ? AND task_id = ?")
      .run(this.workspaceId, taskId);
  }

  async revokeTokens(taskId: string): Promise<void> {
    this.revokeTokensSync(taskId);
  }

  upsertArtifactSync(params: {
    taskId: string;
    attempt: number;
    filename: string;
    contentType: string;
    blobKey: string;
    bytes: number;
    sha256: string;
  }): StoredArtifactRecord {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare(
        `SELECT * FROM staged_artifacts
         WHERE workspace_id = ? AND task_id = ? AND attempt = ? AND filename = ? COLLATE NOCASE`
      )
      .get(this.workspaceId, params.taskId, params.attempt, params.filename) as
      | ArtifactRow
      | undefined;
    if (existing && existing.sealed !== 0) {
      throw new Error(
        `Artifact "${params.filename}" for task "${params.taskId}" attempt ${params.attempt} is already sealed`
      );
    }

    const row = this.db
      .prepare(
        `INSERT INTO staged_artifacts (
          workspace_id, task_id, attempt, filename, content_type, blob_key, bytes, sha256, sealed, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        ON CONFLICT(task_id, attempt, filename) DO UPDATE SET
          content_type = excluded.content_type,
          blob_key = excluded.blob_key,
          bytes = excluded.bytes,
          sha256 = excluded.sha256,
          created_at = excluded.created_at
          WHERE staged_artifacts.sealed = 0
        RETURNING *`
      )
      .get(
        this.workspaceId,
        params.taskId,
        params.attempt,
        params.filename,
        params.contentType,
        params.blobKey,
        params.bytes,
        params.sha256,
        now
      ) as ArtifactRow | undefined;

    if (!row) {
      throw new Error(
        `Failed to upsert artifact "${params.filename}" (record may already be sealed)`
      );
    }
    return mapArtifactRow(row);
  }

  async upsertArtifact(params: {
    taskId: string;
    attempt: number;
    filename: string;
    contentType: string;
    blobKey: string;
    bytes: number;
    sha256: string;
  }): Promise<StoredArtifactRecord> {
    return this.upsertArtifactSync(params);
  }

  sealArtifactsSync(taskId: string, attempt: number): number {
    const res = this.db
      .prepare(
        `UPDATE staged_artifacts SET sealed = 1
         WHERE workspace_id = ? AND task_id = ? AND attempt = ? AND sealed = 0`
      )
      .run(this.workspaceId, taskId, attempt);
    return Number(res.changes);
  }

  async sealArtifacts(taskId: string, attempt: number): Promise<number> {
    return this.sealArtifactsSync(taskId, attempt);
  }

  listArtifactsSync(taskId: string, attempt?: number): StoredArtifactRecord[] {
    const rows =
      attempt !== undefined
        ? (this.db
            .prepare(
              `SELECT * FROM staged_artifacts
               WHERE workspace_id = ? AND task_id = ? AND attempt = ?
               ORDER BY id ASC`
            )
            .all(this.workspaceId, taskId, attempt) as unknown as ArtifactRow[])
        : (this.db
            .prepare(
              `SELECT * FROM staged_artifacts
               WHERE workspace_id = ? AND task_id = ?
               ORDER BY attempt ASC, id ASC`
            )
            .all(this.workspaceId, taskId) as unknown as ArtifactRow[]);
    return rows.map(mapArtifactRow);
  }

  async listArtifacts(taskId: string, attempt?: number): Promise<StoredArtifactRecord[]> {
    return this.listArtifactsSync(taskId, attempt);
  }

  recordInboxFileSync(params: {
    relPath: string;
    sha256: string;
    status: "accepted" | "ignored" | "quarantined";
    error?: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO inbox_files (workspace_id, rel_path, sha256, status, error)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, rel_path, sha256) DO UPDATE SET
           status = excluded.status,
           error = excluded.error`
      )
      .run(this.workspaceId, params.relPath, params.sha256, params.status, params.error ?? null);
  }

  async recordInboxFile(params: {
    relPath: string;
    sha256: string;
    status: "accepted" | "ignored" | "quarantined";
    error?: string | null;
  }): Promise<void> {
    this.recordInboxFileSync(params);
  }

  saveConfigSnapshotSync(hash: string, resolvedJson: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO config_snapshots (workspace_id, hash, resolved_json)
         VALUES (?, ?, ?)`
      )
      .run(this.workspaceId, hash, resolvedJson);
  }

  async saveConfigSnapshot(hash: string, resolvedJson: string): Promise<void> {
    this.saveConfigSnapshotSync(hash, resolvedJson);
  }

  getConfigSnapshotSync(hash: string): string | null {
    const row = this.db
      .prepare("SELECT resolved_json FROM config_snapshots WHERE workspace_id = ? AND hash = ?")
      .get(this.workspaceId, hash) as { resolved_json: string } | undefined;
    return row ? row.resolved_json : null;
  }

  async getConfigSnapshot(hash: string): Promise<string | null> {
    return this.getConfigSnapshotSync(hash);
  }

  getLastSeenMsSync(dedupeKey: string): number | null {
    const row = this.db
      .prepare("SELECT last_seen_ms FROM dedupe WHERE workspace_id = ? AND dedupe_key = ?")
      .get(this.workspaceId, dedupeKey) as { last_seen_ms: number } | undefined;
    return row ? row.last_seen_ms : null;
  }

  markSeenSync(dedupeKey: string, nowMs: number): void {
    this.db
      .prepare(
        `INSERT INTO dedupe (workspace_id, dedupe_key, last_seen_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(workspace_id, dedupe_key) DO UPDATE SET last_seen_ms = excluded.last_seen_ms`
      )
      .run(this.workspaceId, dedupeKey, nowMs);
  }

  transaction<T>(fn: () => Promise<T> | T): Promise<T> {
    return this.tx.run(fn);
  }
}

export class SqliteWorkspaceRegistryStore implements WorkspaceRegistryStore {
  constructor(private readonly db: DatabaseSync) {}

  async upsertWorkspace(ws: WorkspaceRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO workspaces (
          id, slug, input_dir, input_key, output_dir, work_output_dir, config_path, active_config_hash,
          approved_caps_json, status, status_detail, max_concurrent, weight, vtime
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          slug = excluded.slug,
          input_dir = excluded.input_dir,
          input_key = excluded.input_key,
          output_dir = excluded.output_dir,
          work_output_dir = excluded.work_output_dir,
          config_path = excluded.config_path,
          active_config_hash = excluded.active_config_hash,
          approved_caps_json = excluded.approved_caps_json,
          status = excluded.status,
          status_detail = excluded.status_detail,
          max_concurrent = excluded.max_concurrent,
          weight = excluded.weight,
          vtime = excluded.vtime`
      )
      .run(
        ws.id,
        ws.slug,
        ws.inputDir,
        ws.inputKey,
        ws.outputDir,
        ws.workOutputDir ?? null,
        ws.configPath,
        ws.activeConfigHash,
        ws.approvedCapsJson,
        ws.status,
        ws.statusDetail,
        ws.maxConcurrent,
        ws.weight,
        ws.vtime
      );
  }

  private mapWs(row: Record<string, unknown>): WorkspaceRecord {
    return {
      id: String(row.id),
      slug: String(row.slug),
      inputDir: String(row.input_dir),
      inputKey: String(row.input_key),
      outputDir: String(row.output_dir),
      workOutputDir: row.work_output_dir ? String(row.work_output_dir) : null,
      configPath: String(row.config_path),
      activeConfigHash: row.active_config_hash ? String(row.active_config_hash) : null,
      approvedCapsJson: String(row.approved_caps_json),
      status: String(row.status) as WorkspaceRecord["status"],
      statusDetail: row.status_detail ? String(row.status_detail) : null,
      maxConcurrent: Number(row.max_concurrent),
      weight: Number(row.weight),
      vtime: Number(row.vtime),
    };
  }

  async getWorkspace(id: string): Promise<WorkspaceRecord | null> {
    const row = this.db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapWs(row) : null;
  }

  async getWorkspaceBySlug(slug: string): Promise<WorkspaceRecord | null> {
    const row = this.db
      .prepare("SELECT * FROM workspaces WHERE slug = ? COLLATE NOCASE")
      .get(slug) as Record<string, unknown> | undefined;
    return row ? this.mapWs(row) : null;
  }

  async listWorkspaces(): Promise<WorkspaceRecord[]> {
    const rows = this.db
      .prepare("SELECT * FROM workspaces ORDER BY slug ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapWs(r));
  }

  async deleteWorkspace(id: string): Promise<boolean> {
    this.db.prepare("DELETE FROM memories WHERE scope = ?").run(id);
    const res = this.db.prepare("DELETE FROM workspaces WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }
}

export class SqliteAuthVaultStore implements AuthVaultStore {
  constructor(private readonly db: DatabaseSync) {}

  getSessionSync(scope: string, name: string): StoredAuthSessionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM auth_sessions WHERE scope = ? AND name = ?")
      .get(scope, name) as AuthSessionRow | undefined;
    return row ? mapAuthRow(row) : null;
  }

  async getSession(scope: string, name: string): Promise<StoredAuthSessionRecord | null> {
    return this.getSessionSync(scope, name);
  }

  upsertSessionSync(session: Omit<StoredAuthSessionRecord, "version">): { version: number } {
    const row = this.db
      .prepare(
        `INSERT INTO auth_sessions (
          scope, name, strategy, binding_hash, version, secret_enc,
          refresh_token_enc, token_type, metadata_json, issued_at, expires_at
        ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope, name) DO UPDATE SET
          strategy = excluded.strategy,
          binding_hash = excluded.binding_hash,
          version = auth_sessions.version + 1,
          secret_enc = excluded.secret_enc,
          refresh_token_enc = excluded.refresh_token_enc,
          token_type = excluded.token_type,
          metadata_json = excluded.metadata_json,
          issued_at = excluded.issued_at,
          expires_at = excluded.expires_at
        RETURNING version`
      )
      .get(
        session.scope,
        session.name,
        session.strategy,
        session.bindingHash,
        session.secretEnc,
        session.refreshTokenEnc,
        session.tokenType,
        session.metadataJson,
        session.issuedAt,
        session.expiresAt
      ) as { version: number };
    return { version: row.version };
  }

  async upsertSession(
    session: Omit<StoredAuthSessionRecord, "version">
  ): Promise<{ version: number }> {
    return this.upsertSessionSync(session);
  }

  compareAndDeleteSync(scope: string, name: string, expectedVersion: number): boolean {
    const res = this.db
      .prepare("DELETE FROM auth_sessions WHERE scope = ? AND name = ? AND version = ?")
      .run(scope, name, expectedVersion);
    return Number(res.changes) > 0;
  }

  async compareAndDelete(scope: string, name: string, expectedVersion: number): Promise<boolean> {
    return this.compareAndDeleteSync(scope, name, expectedVersion);
  }

  deleteSessionSync(scope: string, name: string): boolean {
    const res = this.db
      .prepare("DELETE FROM auth_sessions WHERE scope = ? AND name = ?")
      .run(scope, name);
    return Number(res.changes) > 0;
  }

  async deleteSession(scope: string, name: string): Promise<boolean> {
    return this.deleteSessionSync(scope, name);
  }

  listSessionsSync(scope?: string): StoredAuthSessionRecord[] {
    const rows =
      scope !== undefined
        ? (this.db
            .prepare("SELECT * FROM auth_sessions WHERE scope = ? ORDER BY name ASC")
            .all(scope) as unknown as AuthSessionRow[])
        : (this.db
            .prepare("SELECT * FROM auth_sessions ORDER BY scope ASC, name ASC")
            .all() as unknown as AuthSessionRow[]);
    return rows.map(mapAuthRow);
  }

  async listSessions(scope?: string): Promise<StoredAuthSessionRecord[]> {
    return this.listSessionsSync(scope);
  }

  async hasGrant(name: string, workspaceId: string): Promise<boolean> {
    const row = this.db
      .prepare("SELECT 1 AS ok FROM auth_grants WHERE name = ? AND workspace_id = ?")
      .get(name, workspaceId) as { ok: number } | undefined;
    return Boolean(row);
  }

  async grant(name: string, workspaceId: string): Promise<void> {
    this.db
      .prepare("INSERT OR IGNORE INTO auth_grants (name, workspace_id) VALUES (?, ?)")
      .run(name, workspaceId);
  }

  async revokeGrant(name: string, workspaceId: string): Promise<boolean> {
    const res = this.db
      .prepare("DELETE FROM auth_grants WHERE name = ? AND workspace_id = ?")
      .run(name, workspaceId);
    return Number(res.changes) > 0;
  }
}

export function createSqliteStores(db: DatabaseSync) {
  const tx = new SqliteTxRunner(db);
  return {
    forWorkspace: (workspaceId: string) => new SqliteWorkspaceStore(db, tx, workspaceId),
    registry: new SqliteWorkspaceRegistryStore(db),
    authVault: new SqliteAuthVaultStore(db),
    memoryProvider: new SqliteMemoryProvider(db, tx),
    tx,
  };
}
