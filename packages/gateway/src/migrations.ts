import type { DatabaseSync } from "node:sqlite";
import { DEFAULT_WORKSPACE_ID, SHARED_AUTH_SCOPE } from "@ldca/contracts";

export interface MigrationOptions {
  /** Called during legacy staged_artifacts migration to spill inline base64 bytes to blob storage. */
  writeLegacyBlob?: (workspaceId: string, bytes: Uint8Array) => { blobKey: string; bytes: number; sha256: string };
}

function tableExists(db: DatabaseSync, name: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { ok: number } | undefined;
  return Boolean(row);
}

function columnNames(db: DatabaseSync, table: string): Set<string> {
  if (!tableExists(db, table)) return new Set();
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function runMigration001(db: DatabaseSync, opts: MigrationOptions): void {
  const now = new Date().toISOString();

  db.exec(`
    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE COLLATE NOCASE,
      input_dir TEXT NOT NULL,
      input_key TEXT NOT NULL UNIQUE,
      output_dir TEXT NOT NULL,
      config_path TEXT NOT NULL,
      active_config_hash TEXT,
      approved_caps_json TEXT NOT NULL,
      status TEXT NOT NULL,
      status_detail TEXT,
      max_concurrent INTEGER NOT NULL DEFAULT 1,
      weight INTEGER NOT NULL DEFAULT 1,
      vtime REAL NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS config_snapshots (
      workspace_id TEXT NOT NULL,
      hash TEXT NOT NULL,
      resolved_json TEXT NOT NULL,
      PRIMARY KEY (workspace_id, hash)
    );

    CREATE TABLE IF NOT EXISTS hook_deliveries (
      workspace_id TEXT NOT NULL,
      hook_id TEXT NOT NULL,
      delivery_id TEXT NOT NULL,
      body_sha256 TEXT NOT NULL,
      task_id TEXT,
      received_ms INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, hook_id, delivery_id)
    );

    CREATE TABLE IF NOT EXISTS inbox_files (
      workspace_id TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      PRIMARY KEY (workspace_id, rel_path, sha256)
    );

    CREATE TABLE IF NOT EXISTS auth_grants (
      name TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      PRIMARY KEY (name, workspace_id)
    );
  `);

  db.prepare(
    `INSERT OR IGNORE INTO workspaces (
      id, slug, input_dir, input_key, output_dir, config_path, active_config_hash,
      approved_caps_json, status, status_detail, max_concurrent, weight, vtime
    ) VALUES (?, 'default', '', ?, '', '', NULL, '{}', 'active', NULL, 1, 1, 0)`
  ).run(DEFAULT_WORKSPACE_ID, DEFAULT_WORKSPACE_ID);

  // --- tasks ---
  const taskCols = columnNames(db, "tasks");
  if (taskCols.size > 0 && !taskCols.has("workspace_id")) {
    db.exec("ALTER TABLE tasks RENAME TO tasks_legacy;");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      config_hash TEXT NOT NULL DEFAULT '',
      idempotency_key TEXT NOT NULL,
      state TEXT NOT NULL,
      envelope_json TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 5,
      queued_ms INTEGER NOT NULL DEFAULT 0,
      not_before_ms INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 2,
      lease_owner TEXT,
      lease_epoch INTEGER NOT NULL DEFAULT 0,
      lease_expires_ms INTEGER,
      cancel_requested_ms INTEGER,
      failure_class TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE (workspace_id, idempotency_key)
    );
    CREATE INDEX IF NOT EXISTS tasks_claim
      ON tasks (workspace_id, state, not_before_ms, priority, queued_ms);
  `);
  if (tableExists(db, "tasks_legacy")) {
    const legacyTasks = db.prepare("SELECT * FROM tasks_legacy").all() as Array<{
      id: string;
      idempotency_key: string;
      state: string;
      envelope_json: string;
      attempts: number;
      lease_owner: string | null;
      updated_at: string;
    }>;
    const ins = db.prepare(
      `INSERT OR IGNORE INTO tasks (
        id, workspace_id, config_hash, idempotency_key, state, envelope_json,
        priority, queued_ms, not_before_ms, attempts, max_attempts, lease_owner,
        lease_epoch, lease_expires_ms, cancel_requested_ms, failure_class, updated_at
      ) VALUES (?, ?, '', ?, ?, ?, ?, ?, 0, ?, 2, ?, 0, NULL, NULL, NULL, ?)`
    );
    for (const row of legacyTasks) {
      let priority = 5;
      try {
        const parsed = JSON.parse(row.envelope_json) as { priority?: unknown };
        if (typeof parsed.priority === "number" && Number.isFinite(parsed.priority)) {
          priority = Math.max(0, Math.min(9, Math.round(parsed.priority)));
        }
      } catch {
        // leave default
      }
      const parsedMs = Date.parse(row.updated_at);
      ins.run(
        row.id,
        DEFAULT_WORKSPACE_ID,
        row.idempotency_key,
        row.state,
        row.envelope_json,
        priority,
        Number.isNaN(parsedMs) ? 0 : parsedMs,
        row.attempts,
        row.lease_owner,
        row.updated_at
      );
    }
    db.exec("DROP TABLE tasks_legacy;");
  }

  // --- events ---
  const eventCols = columnNames(db, "events");
  if (eventCols.size > 0 && !eventCols.has("workspace_id")) {
    db.exec("ALTER TABLE events RENAME TO events_legacy;");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 1,
      ts TEXT NOT NULL,
      source TEXT NOT NULL,
      kind TEXT NOT NULL,
      message TEXT NOT NULL,
      data_json TEXT
    );
    CREATE INDEX IF NOT EXISTS events_task_seq ON events (task_id, seq);
  `);
  if (tableExists(db, "events_legacy")) {
    db.prepare(
      `INSERT INTO events (seq, workspace_id, task_id, attempt, ts, source, kind, message, data_json)
       SELECT seq, ?, task_id, 1, ts, source, kind, message, data_json FROM events_legacy`
    ).run(DEFAULT_WORKSPACE_ID);
    db.exec("DROP TABLE events_legacy;");
  }

  // --- tokens ---
  const tokenCols = columnNames(db, "tokens");
  if (tokenCols.size > 0 && !tokenCols.has("workspace_id")) {
    db.exec("ALTER TABLE tokens RENAME TO tokens_legacy;");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS tokens (
      token_hash TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 1,
      revoked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      expires_ms INTEGER
    );
  `);
  if (tableExists(db, "tokens_legacy")) {
    db.prepare(
      `INSERT OR IGNORE INTO tokens (token_hash, workspace_id, task_id, attempt, revoked, created_at, expires_ms)
       SELECT token_hash, ?, task_id, 1, revoked, created_at, NULL FROM tokens_legacy`
    ).run(DEFAULT_WORKSPACE_ID);
    db.exec("DROP TABLE tokens_legacy;");
  }

  // --- dedupe ---
  const dedupeCols = columnNames(db, "dedupe");
  if (dedupeCols.size > 0 && !dedupeCols.has("workspace_id")) {
    db.exec("ALTER TABLE dedupe RENAME TO dedupe_legacy;");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS dedupe (
      workspace_id TEXT NOT NULL,
      dedupe_key TEXT NOT NULL,
      last_seen_ms INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, dedupe_key)
    );
  `);
  if (tableExists(db, "dedupe_legacy")) {
    db.prepare(
      `INSERT OR IGNORE INTO dedupe (workspace_id, dedupe_key, last_seen_ms)
       SELECT ?, dedupe_key, last_seen_ms FROM dedupe_legacy`
    ).run(DEFAULT_WORKSPACE_ID);
    db.exec("DROP TABLE dedupe_legacy;");
  }

  // --- staged_artifacts (remove content_base64, add blob_key + sealed + UNIQUE) ---
  const artCols = columnNames(db, "staged_artifacts");
  if (artCols.size > 0 && (artCols.has("content_base64") || !artCols.has("blob_key"))) {
    db.exec("ALTER TABLE staged_artifacts RENAME TO staged_artifacts_legacy;");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS staged_artifacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 1,
      filename TEXT NOT NULL,
      content_type TEXT NOT NULL,
      blob_key TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      sealed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      UNIQUE (task_id, attempt, filename COLLATE NOCASE)
    );
  `);
  if (tableExists(db, "staged_artifacts_legacy")) {
    const legacyRows = db
      .prepare("SELECT * FROM staged_artifacts_legacy ORDER BY id ASC")
      .all() as Array<{
      task_id: string;
      filename: string;
      content_type: string;
      content_base64: string;
      bytes: number;
      sha256: string;
      created_at: string;
    }>;
    const upsertArt = db.prepare(
      `INSERT INTO staged_artifacts (
        workspace_id, task_id, attempt, filename, content_type, blob_key, bytes, sha256, sealed, created_at
      ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(task_id, attempt, filename) DO UPDATE SET
        content_type = excluded.content_type,
        blob_key = excluded.blob_key,
        bytes = excluded.bytes,
        sha256 = excluded.sha256,
        created_at = excluded.created_at`
    );
    for (const row of legacyRows) {
      let blobKey = `${DEFAULT_WORKSPACE_ID}/${row.sha256}`;
      let bytes = row.bytes;
      let sha256 = row.sha256;
      if (opts.writeLegacyBlob && row.content_base64) {
        const stored = opts.writeLegacyBlob(
          DEFAULT_WORKSPACE_ID,
          new Uint8Array(Buffer.from(row.content_base64, "base64"))
        );
        blobKey = stored.blobKey;
        bytes = stored.bytes;
        sha256 = stored.sha256;
      }
      upsertArt.run(
        DEFAULT_WORKSPACE_ID,
        row.task_id,
        row.filename,
        row.content_type,
        blobKey,
        bytes,
        sha256,
        row.created_at
      );
    }
    db.exec("DROP TABLE staged_artifacts_legacy;");
  }

  // --- auth_sessions (PRIMARY KEY (scope, name), binding_hash, version) ---
  const authCols = columnNames(db, "auth_sessions");
  if (authCols.size > 0 && !authCols.has("scope")) {
    db.exec("ALTER TABLE auth_sessions RENAME TO auth_sessions_legacy;");
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_sessions (
      scope TEXT NOT NULL,
      name TEXT NOT NULL,
      strategy TEXT NOT NULL,
      binding_hash TEXT NOT NULL DEFAULT '',
      version INTEGER NOT NULL DEFAULT 1,
      secret_enc TEXT NOT NULL,
      refresh_token_enc TEXT,
      token_type TEXT,
      metadata_json TEXT,
      issued_at TEXT NOT NULL,
      expires_at TEXT,
      PRIMARY KEY (scope, name)
    );
  `);
  if (tableExists(db, "auth_sessions_legacy")) {
    const legacyAuth = db.prepare("SELECT * FROM auth_sessions_legacy").all() as Array<{
      session_key: string;
      strategy: string;
      secret_enc: string;
      refresh_token_enc: string | null;
      token_type: string | null;
      metadata_json: string | null;
      issued_at: string;
      expires_at: string | null;
      version?: number;
    }>;
    const insAuth = db.prepare(
      `INSERT OR IGNORE INTO auth_sessions (
        scope, name, strategy, binding_hash, version, secret_enc, refresh_token_enc,
        token_type, metadata_json, issued_at, expires_at
      ) VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const row of legacyAuth) {
      const name = row.session_key.startsWith("mcp:")
        ? row.session_key.slice("mcp:".length)
        : row.session_key;
      insAuth.run(
        SHARED_AUTH_SCOPE,
        name,
        row.strategy,
        row.version ?? 1,
        row.secret_enc,
        row.refresh_token_enc,
        row.token_type,
        row.metadata_json,
        row.issued_at,
        row.expires_at
      );
    }
    db.exec("DROP TABLE auth_sessions_legacy;");
  }

  db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, ?, ?)").run(
    "001_phase1_scoped_storage",
    now
  );
}

function runMigration002(db: DatabaseSync): void {
  const now = new Date().toISOString();
  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      normalized_title TEXT NOT NULL,
      body TEXT NOT NULL,
      tags_json TEXT NOT NULL,
      importance INTEGER NOT NULL DEFAULT 3,
      status TEXT NOT NULL,
      trust TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      supersedes_id TEXT,
      source_workspace_id TEXT,
      source_task_id TEXT,
      source_agent TEXT,
      source_trigger TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_ms INTEGER NOT NULL,
      use_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS memories_scope_status_updated
      ON memories (scope, status, updated_ms DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS memories_scope_content_hash_live
      ON memories (scope, content_hash)
      WHERE status IN ('active', 'pending');
  `);
  db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (2, ?, ?)").run(
    "002_persistent_memory",
    now
  );
}

function runMigration003(db: DatabaseSync): void {
  const now = new Date().toISOString();
  const cols = columnNames(db, "workspaces");
  if (!cols.has("work_output_dir")) {
    db.exec("ALTER TABLE workspaces ADD COLUMN work_output_dir TEXT;");
  }
  db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (3, ?, ?)").run(
    "003_work_output_dir",
    now
  );
}

function runMigration004(db: DatabaseSync): void {
  const now = new Date().toISOString();
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_questions (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      task_id TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 1,
      question TEXT NOT NULL,
      options_json TEXT NOT NULL,
      context TEXT,
      status TEXT NOT NULL,
      channel TEXT NOT NULL,
      mention TEXT,
      external_ref_json TEXT,
      delivery_status TEXT NOT NULL DEFAULT 'none',
      delivery_error TEXT,
      answer TEXT,
      answered_by TEXT,
      answer_source TEXT,
      created_at TEXT NOT NULL,
      answered_at TEXT
    );
    CREATE INDEX IF NOT EXISTS task_questions_task_status
      ON task_questions (workspace_id, task_id, status);
    CREATE INDEX IF NOT EXISTS task_questions_status_created
      ON task_questions (workspace_id, status, created_at DESC);
  `);
  db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (4, ?, ?)").run(
    "004_task_questions",
    now
  );
}

export function runMigrations(db: DatabaseSync, opts: MigrationOptions = {}): void {
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);

  const applied = new Set<number>(
    (db.prepare("SELECT version FROM schema_migrations").all() as Array<{ version: number }>).map(
      (r) => r.version
    )
  );

  if (!applied.has(1)) {
    db.exec("PRAGMA foreign_keys = OFF;");
    db.exec("BEGIN IMMEDIATE;");
    try {
      runMigration001(db, opts);
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    } finally {
      db.exec("PRAGMA foreign_keys = ON;");
    }
  }

  if (!applied.has(2)) {
    db.exec("BEGIN IMMEDIATE;");
    try {
      runMigration002(db);
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
  }

  if (!applied.has(3)) {
    db.exec("BEGIN IMMEDIATE;");
    try {
      runMigration003(db);
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
  }

  if (!applied.has(4)) {
    db.exec("BEGIN IMMEDIATE;");
    try {
      runMigration004(db);
      db.exec("COMMIT;");
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    }
  }
}
