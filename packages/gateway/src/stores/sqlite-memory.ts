import type { DatabaseSync } from "node:sqlite";
import type {
  MemoryEntry,
  MemoryKind,
  MemoryProvider,
  MemoryScope,
  MemoryStatus,
  MemoryStore,
  MemoryTrust,
} from "@ldca/contracts";
import type { SqliteTxRunner } from "./sqlite.js";

interface MemoryRow {
  id: string;
  scope: string;
  kind: MemoryKind;
  title: string;
  normalized_title: string;
  body: string;
  tags_json: string;
  importance: number;
  status: MemoryStatus;
  trust: MemoryTrust;
  content_hash: string;
  supersedes_id: string | null;
  source_workspace_id: string | null;
  source_task_id: string | null;
  source_agent: string | null;
  source_trigger: string | null;
  created_at: string;
  updated_at: string;
  updated_ms: number;
  use_count: number;
}

function mapMemoryRow(row: MemoryRow): MemoryEntry {
  let tags: string[] = [];
  try {
    const parsed = JSON.parse(row.tags_json) as unknown;
    if (Array.isArray(parsed)) {
      tags = parsed.filter((t): t is string => typeof t === "string");
    }
  } catch {
    tags = [];
  }
  return {
    id: row.id,
    scope: row.scope,
    kind: row.kind,
    title: row.title,
    normalizedTitle: row.normalized_title,
    body: row.body,
    tags,
    importance: row.importance,
    status: row.status,
    trust: row.trust,
    contentHash: row.content_hash,
    supersedesId: row.supersedes_id,
    source: {
      ...(row.source_workspace_id ? { workspaceId: row.source_workspace_id } : {}),
      ...(row.source_task_id ? { taskId: row.source_task_id } : {}),
      ...(row.source_agent ? { agent: row.source_agent } : {}),
      ...(row.source_trigger ? { trigger: row.source_trigger } : {}),
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    updatedMs: row.updated_ms,
    useCount: row.use_count,
  };
}

/**
 * Scope-bound SQLite MemoryStore sharing the connection's SqliteTxRunner.
 * Uses portable SQL only (no FTS5 virtual table) for uniform Node 22.5+ schema parity.
 */
export class SqliteMemoryStore implements MemoryStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly tx: SqliteTxRunner,
    readonly scope: MemoryScope
  ) {}

  async put(entry: MemoryEntry): Promise<{ entry: MemoryEntry; deduplicated: boolean }> {
    return this.tx.runSync(() => {
      const existing = this.db
        .prepare(
          `SELECT * FROM memories
           WHERE scope = ? AND content_hash = ? AND status IN ('active', 'pending')
           LIMIT 1`
        )
        .get(this.scope, entry.contentHash) as MemoryRow | undefined;
      if (existing) {
        return { entry: mapMemoryRow(existing), deduplicated: true };
      }

      this.db
        .prepare(
          `INSERT INTO memories (
            id, scope, kind, title, normalized_title, body, tags_json, importance,
            status, trust, content_hash, supersedes_id,
            source_workspace_id, source_task_id, source_agent, source_trigger,
            created_at, updated_at, updated_ms, use_count
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          entry.id,
          this.scope,
          entry.kind,
          entry.title,
          entry.normalizedTitle,
          entry.body,
          JSON.stringify(entry.tags),
          entry.importance,
          entry.status,
          entry.trust,
          entry.contentHash,
          entry.supersedesId,
          entry.source.workspaceId ?? null,
          entry.source.taskId ?? null,
          entry.source.agent ?? null,
          entry.source.trigger ?? null,
          entry.createdAt,
          entry.updatedAt,
          entry.updatedMs,
          entry.useCount
        );
      return { entry: { ...entry, scope: this.scope }, deduplicated: false };
    });
  }

  async get(id: string, opts?: { incrementUse?: boolean }): Promise<MemoryEntry | null> {
    return this.tx.runSync(() => {
      const row = this.db
        .prepare("SELECT * FROM memories WHERE scope = ? AND id = ?")
        .get(this.scope, id) as MemoryRow | undefined;
      if (!row) return null;
      if (opts?.incrementUse) {
        this.db
          .prepare("UPDATE memories SET use_count = use_count + 1 WHERE scope = ? AND id = ?")
          .run(this.scope, id);
        return mapMemoryRow({ ...row, use_count: row.use_count + 1 });
      }
      return mapMemoryRow(row);
    });
  }

  async findByContentHash(contentHash: string): Promise<MemoryEntry | null> {
    const row = this.db
      .prepare(
        `SELECT * FROM memories
         WHERE scope = ? AND content_hash = ? AND status IN ('active', 'pending')
         LIMIT 1`
      )
      .get(this.scope, contentHash) as MemoryRow | undefined;
    return row ? mapMemoryRow(row) : null;
  }

  async findByNormalizedTitle(normalizedTitle: string): Promise<MemoryEntry | null> {
    const row = this.db
      .prepare(
        `SELECT * FROM memories
         WHERE scope = ? AND normalized_title = ? AND status IN ('active', 'pending')
         ORDER BY updated_ms DESC
         LIMIT 1`
      )
      .get(this.scope, normalizedTitle) as MemoryRow | undefined;
    return row ? mapMemoryRow(row) : null;
  }

  async list(opts?: {
    statuses?: MemoryStatus[];
    kind?: MemoryKind;
    limit?: number;
  }): Promise<MemoryEntry[]> {
    const where: string[] = ["scope = ?"];
    const args: Array<string | number> = [this.scope];
    if (opts?.statuses && opts.statuses.length > 0) {
      where.push(`status IN (${opts.statuses.map(() => "?").join(", ")})`);
      args.push(...opts.statuses);
    }
    if (opts?.kind) {
      where.push("kind = ?");
      args.push(opts.kind);
    }
    const limit = Math.min(Math.max(1, Math.round(opts?.limit ?? 200)), 5000);
    args.push(limit);
    const rows = this.db
      .prepare(
        `SELECT * FROM memories WHERE ${where.join(" AND ")} ORDER BY updated_ms DESC LIMIT ?`
      )
      .all(...args) as unknown as MemoryRow[];
    return rows.map(mapMemoryRow);
  }

  async count(opts?: { statuses?: MemoryStatus[] }): Promise<number> {
    const where: string[] = ["scope = ?"];
    const args: Array<string> = [this.scope];
    if (opts?.statuses && opts.statuses.length > 0) {
      where.push(`status IN (${opts.statuses.map(() => "?").join(", ")})`);
      args.push(...opts.statuses);
    }
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM memories WHERE ${where.join(" AND ")}`)
      .get(...args) as { cnt: number };
    return Number(row.cnt);
  }

  async setStatus(
    id: string,
    status: MemoryStatus,
    opts?: { expectedStatuses?: MemoryStatus[]; updatedAt?: string; updatedMs?: number }
  ): Promise<boolean> {
    const nowMs = opts?.updatedMs ?? Date.now();
    const nowIso = opts?.updatedAt ?? new Date(nowMs).toISOString();
    const where: string[] = ["scope = ?", "id = ?"];
    const args: Array<string | number> = [status, nowIso, nowMs, this.scope, id];
    if (opts?.expectedStatuses && opts.expectedStatuses.length > 0) {
      where.push(`status IN (${opts.expectedStatuses.map(() => "?").join(", ")})`);
      args.push(...opts.expectedStatuses);
    }
    const res = this.db
      .prepare(
        `UPDATE memories SET status = ?, updated_at = ?, updated_ms = ? WHERE ${where.join(" AND ")}`
      )
      .run(...args);
    return Number(res.changes) > 0;
  }

  async evictLeastUseful(maxActive: number): Promise<string[]> {
    return this.tx.runSync(() => {
      const cntRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM memories WHERE scope = ? AND status = 'active'")
        .get(this.scope) as { cnt: number };
      const excess = Number(cntRow.cnt) - maxActive;
      if (excess <= 0) return [];

      // Never evict operator-trusted entries; archive least-used, lowest-importance agent rows first.
      const victims = this.db
        .prepare(
          `SELECT id FROM memories
           WHERE scope = ? AND status = 'active' AND trust = 'agent'
           ORDER BY use_count ASC, importance ASC, updated_ms ASC
           LIMIT ?`
        )
        .all(this.scope, excess) as Array<{ id: string }>;
      if (victims.length === 0) return [];

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const stmt = this.db.prepare(
        "UPDATE memories SET status = 'archived', updated_at = ?, updated_ms = ? WHERE scope = ? AND id = ?"
      );
      const ids: string[] = [];
      for (const v of victims) {
        stmt.run(nowIso, nowMs, this.scope, v.id);
        ids.push(v.id);
      }
      return ids;
    });
  }

  async delete(id: string): Promise<boolean> {
    const res = this.db
      .prepare("DELETE FROM memories WHERE scope = ? AND id = ?")
      .run(this.scope, id);
    return Number(res.changes) > 0;
  }

  async purge(): Promise<number> {
    const res = this.db.prepare("DELETE FROM memories WHERE scope = ?").run(this.scope);
    return Number(res.changes);
  }
}

export class SqliteMemoryProvider implements MemoryProvider {
  readonly id = "sqlite";

  constructor(
    private readonly db: DatabaseSync,
    private readonly tx: SqliteTxRunner
  ) {}

  forScope(scope: MemoryScope): MemoryStore {
    return new SqliteMemoryStore(this.db, this.tx, scope);
  }
}
