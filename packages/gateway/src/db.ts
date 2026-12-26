import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentEvent, TaskEnvelope, TaskState } from "@ldca/contracts";
import type { DedupeStore } from "@ldca/triggers";

export interface StoredTask {
  id: string;
  idempotencyKey: string;
  state: TaskState;
  envelope: TaskEnvelope;
  attempts: number;
  leaseOwner: string | null;
  updatedAt: string;
}

export interface StoredAuthSession {
  sessionKey: string;
  strategy: "api-key" | "bearer" | "oauth";
  secretEnc: string;
  refreshTokenEnc: string | null;
  tokenType: string | null;
  metadataJson: string | null;
  issuedAt: string;
  expiresAt: string | null;
}

/**
 * Local SQLite (Node 22 built-in `node:sqlite`, WAL mode).
 * Zero native compile steps on Windows, macOS, or Linux.
 * Maps cleanly to Cloudflare Durable Object SQLite / D1 in cloud mode.
 */
export class FactoryDatabase implements DedupeStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT UNIQUE NOT NULL,
        state TEXT NOT NULL,
        envelope_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        lease_owner TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        source TEXT NOT NULL,
        kind TEXT NOT NULL,
        message TEXT NOT NULL,
        data_json TEXT
      );
      CREATE TABLE IF NOT EXISTS tokens (
        token_hash TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS dedupe (
        dedupe_key TEXT PRIMARY KEY,
        last_seen_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS staged_artifacts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        content_type TEXT NOT NULL,
        content_base64 TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        sha256 TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS auth_sessions (
        session_key TEXT PRIMARY KEY,
        strategy TEXT NOT NULL,
        secret_enc TEXT NOT NULL,
        refresh_token_enc TEXT,
        token_type TEXT,
        metadata_json TEXT,
        issued_at TEXT NOT NULL,
        expires_at TEXT
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  getLastSeenMs(dedupeKey: string): number | null {
    const row = this.db
      .prepare("SELECT last_seen_ms FROM dedupe WHERE dedupe_key = ?")
      .get(dedupeKey) as { last_seen_ms: number } | undefined;
    return row ? row.last_seen_ms : null;
  }

  markSeen(dedupeKey: string, nowMs: number): void {
    this.db
      .prepare(
        "INSERT INTO dedupe (dedupe_key, last_seen_ms) VALUES (?, ?) ON CONFLICT(dedupe_key) DO UPDATE SET last_seen_ms = excluded.last_seen_ms"
      )
      .run(dedupeKey, nowMs);
  }

  enqueueTask(envelope: TaskEnvelope): StoredTask {
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO tasks (id, idempotency_key, state, envelope_json, attempts, updated_at) VALUES (?, ?, 'queued', ?, 0, ?)"
      )
      .run(envelope.id, envelope.idempotencyKey, JSON.stringify(envelope), now);
    this.appendEvent({
      ts: now,
      taskId: envelope.id,
      source: "gateway",
      kind: "state",
      message: `Enqueued task "${envelope.title}" for agent "${envelope.agent}"`,
      data: { state: "queued", ruleId: envelope.trigger.ruleId },
    });
    return this.getTask(envelope.id)!;
  }

  getTask(id: string): StoredTask | null {
    const row = this.db
      .prepare("SELECT * FROM tasks WHERE id = ?")
      .get(id) as
      | {
          id: string;
          idempotency_key: string;
          state: TaskState;
          envelope_json: string;
          attempts: number;
          lease_owner: string | null;
          updated_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      idempotencyKey: row.idempotency_key,
      state: row.state,
      envelope: JSON.parse(row.envelope_json) as TaskEnvelope,
      attempts: row.attempts,
      leaseOwner: row.lease_owner,
      updatedAt: row.updated_at,
    };
  }

  listTasks(): StoredTask[] {
    const rows = this.db
      .prepare("SELECT * FROM tasks ORDER BY updated_at DESC LIMIT 100")
      .all() as Array<{
      id: string;
      idempotency_key: string;
      state: TaskState;
      envelope_json: string;
      attempts: number;
      lease_owner: string | null;
      updated_at: string;
    }>;
    return rows.map((row) => ({
      id: row.id,
      idempotencyKey: row.idempotency_key,
      state: row.state,
      envelope: JSON.parse(row.envelope_json) as TaskEnvelope,
      attempts: row.attempts,
      leaseOwner: row.lease_owner,
      updatedAt: row.updated_at,
    }));
  }

  claimNextQueued(workerId: string): StoredTask | null {
    const row = this.db
      .prepare("SELECT id FROM tasks WHERE state = 'queued' ORDER BY updated_at ASC LIMIT 1")
      .get() as { id: string } | undefined;
    if (!row) return null;
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        "UPDATE tasks SET state = 'provisioning', lease_owner = ?, attempts = attempts + 1, updated_at = ? WHERE id = ? AND state = 'queued'"
      )
      .run(workerId, now, row.id);
    if (res.changes === 0) return null;
    this.appendEvent({
      ts: now,
      taskId: row.id,
      source: "gateway",
      kind: "state",
      message: `Lease claimed by ${workerId}`,
      data: { state: "provisioning" },
    });
    return this.getTask(row.id);
  }

  setTaskState(id: string, state: TaskState, message?: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE tasks SET state = ?, updated_at = ? WHERE id = ?")
      .run(state, now, id);
    if (message) {
      this.appendEvent({
        ts: now,
        taskId: id,
        source: "gateway",
        kind: "state",
        message,
        data: { state },
      });
    }
  }

  appendEvent(event: AgentEvent): void {
    this.db
      .prepare(
        "INSERT INTO events (task_id, ts, source, kind, message, data_json) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(
        event.taskId,
        event.ts,
        event.source,
        event.kind,
        event.message,
        event.data ? JSON.stringify(event.data) : null
      );
  }

  listEvents(taskId: string): AgentEvent[] {
    const rows = this.db
      .prepare("SELECT * FROM events WHERE task_id = ? ORDER BY seq ASC")
      .all(taskId) as Array<{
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

  /** Mint an ephemeral per-task capability token; only SHA-256 hash is stored. */
  mintTaskToken(taskId: string): string {
    const token = `ldca_tok_${randomBytes(24).toString("hex")}`;
    const hash = createHash("sha256").update(token).digest("hex");
    this.db
      .prepare("INSERT INTO tokens (token_hash, task_id, revoked, created_at) VALUES (?, ?, 0, ?)")
      .run(hash, taskId, new Date().toISOString());
    return token;
  }

  verifyTaskToken(token: string): string | null {
    const hash = createHash("sha256").update(token).digest("hex");
    const row = this.db
      .prepare("SELECT task_id, revoked FROM tokens WHERE token_hash = ?")
      .get(hash) as { task_id: string; revoked: number } | undefined;
    if (!row || row.revoked !== 0) return null;
    return row.task_id;
  }

  revokeTaskTokens(taskId: string): void {
    this.db.prepare("UPDATE tokens SET revoked = 1 WHERE task_id = ?").run(taskId);
  }

  stageArtifact(params: {
    taskId: string;
    filename: string;
    contentType: string;
    contentBase64: string;
  }): { bytes: number; sha256: string } {
    const buf = Buffer.from(params.contentBase64, "base64");
    const sha256 = createHash("sha256").update(buf).digest("hex");
    this.db
      .prepare(
        "INSERT INTO staged_artifacts (task_id, filename, content_type, content_base64, bytes, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        params.taskId,
        params.filename,
        params.contentType,
        params.contentBase64,
        buf.length,
        sha256,
        new Date().toISOString()
      );
    return { bytes: buf.length, sha256 };
  }

  listStagedArtifacts(taskId: string): Array<{
    filename: string;
    contentType: string;
    contentBase64: string;
    bytes: number;
    sha256: string;
  }> {
    const rows = this.db
      .prepare("SELECT filename, content_type, content_base64, bytes, sha256 FROM staged_artifacts WHERE task_id = ? ORDER BY id ASC")
      .all(taskId) as Array<{
      filename: string;
      content_type: string;
      content_base64: string;
      bytes: number;
      sha256: string;
    }>;
    return rows.map((r) => ({
      filename: r.filename,
      contentType: r.content_type,
      contentBase64: r.content_base64,
      bytes: r.bytes,
      sha256: r.sha256,
    }));
  }

  getAuthSession(sessionKey: string): StoredAuthSession | null {
    const row = this.db
      .prepare("SELECT * FROM auth_sessions WHERE session_key = ?")
      .get(sessionKey) as
      | {
          session_key: string;
          strategy: StoredAuthSession["strategy"];
          secret_enc: string;
          refresh_token_enc: string | null;
          token_type: string | null;
          metadata_json: string | null;
          issued_at: string;
          expires_at: string | null;
        }
      | undefined;
    if (!row) return null;
    return {
      sessionKey: row.session_key,
      strategy: row.strategy,
      secretEnc: row.secret_enc,
      refreshTokenEnc: row.refresh_token_enc,
      tokenType: row.token_type,
      metadataJson: row.metadata_json,
      issuedAt: row.issued_at,
      expiresAt: row.expires_at,
    };
  }

  upsertAuthSession(session: StoredAuthSession): void {
    this.db
      .prepare(
        `INSERT INTO auth_sessions (
          session_key, strategy, secret_enc, refresh_token_enc, token_type, metadata_json, issued_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key) DO UPDATE SET
          strategy = excluded.strategy,
          secret_enc = excluded.secret_enc,
          refresh_token_enc = excluded.refresh_token_enc,
          token_type = excluded.token_type,
          metadata_json = excluded.metadata_json,
          issued_at = excluded.issued_at,
          expires_at = excluded.expires_at`
      )
      .run(
        session.sessionKey,
        session.strategy,
        session.secretEnc,
        session.refreshTokenEnc,
        session.tokenType,
        session.metadataJson,
        session.issuedAt,
        session.expiresAt
      );
  }

  deleteAuthSession(sessionKey: string): boolean {
    const res = this.db
      .prepare("DELETE FROM auth_sessions WHERE session_key = ?")
      .run(sessionKey);
    return Number(res.changes) > 0;
  }

  listAuthSessions(): StoredAuthSession[] {
    const rows = this.db
      .prepare("SELECT * FROM auth_sessions ORDER BY session_key ASC")
      .all() as Array<{
      session_key: string;
      strategy: StoredAuthSession["strategy"];
      secret_enc: string;
      refresh_token_enc: string | null;
      token_type: string | null;
      metadata_json: string | null;
      issued_at: string;
      expires_at: string | null;
    }>;
    return rows.map((row) => ({
      sessionKey: row.session_key,
      strategy: row.strategy,
      secretEnc: row.secret_enc,
      refreshTokenEnc: row.refresh_token_enc,
      tokenType: row.token_type,
      metadataJson: row.metadata_json,
      issuedAt: row.issued_at,
      expiresAt: row.expires_at,
    }));
  }
}
