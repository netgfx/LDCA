import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_WORKSPACE_ID,
  SHARED_AUTH_SCOPE,
  type AgentEvent,
  type StoredArtifactRecord,
  type StoredAuthSessionRecord,
  type StoredTaskRecord,
  type TaskEnvelope,
  type TaskState,
} from "@ldca/contracts";
import type { DedupeStore } from "@ldca/triggers";
import { runMigrations, type MigrationOptions } from "./migrations.js";
import {
  createSqliteStores,
  SqliteAuthVaultStore,
  SqliteWorkspaceRegistryStore,
  SqliteWorkspaceStore,
} from "./stores/sqlite.js";

export type StoredTask = StoredTaskRecord;
export type StoredAuthSession = StoredAuthSessionRecord;

/**
 * Local SQLite database backed by Phase 1 schema migrations and workspace-scoped async stores.
 * Zero native compile steps on Windows, macOS, or Linux (`node:sqlite`, WAL mode).
 * Default operations target `DEFAULT_WORKSPACE_ID` ("ws_default") for backwards compatibility;
 * multi-workspace callers use `db.forWorkspace(workspaceId)`.
 */
export class FactoryDatabase implements DedupeStore {
  readonly raw: DatabaseSync;
  readonly registry: SqliteWorkspaceRegistryStore;
  readonly authVault: SqliteAuthVaultStore;
  private readonly storeFactory: ReturnType<typeof createSqliteStores>;
  private readonly defaultStore: SqliteWorkspaceStore;

  constructor(dbPath: string, opts: MigrationOptions = {}) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.raw = new DatabaseSync(dbPath);
    runMigrations(this.raw, opts);
    this.raw.exec("PRAGMA foreign_keys = ON;");
    this.storeFactory = createSqliteStores(this.raw);
    this.registry = this.storeFactory.registry;
    this.authVault = this.storeFactory.authVault;
    this.defaultStore = this.storeFactory.forWorkspace(DEFAULT_WORKSPACE_ID);
  }

  forWorkspace(workspaceId: string): SqliteWorkspaceStore {
    return this.storeFactory.forWorkspace(workspaceId);
  }

  close(): void {
    this.raw.close();
  }

  getLastSeenMs(dedupeKey: string): number | null {
    return this.defaultStore.getLastSeenMsSync(dedupeKey);
  }

  markSeen(dedupeKey: string, nowMs: number): void {
    this.defaultStore.markSeenSync(dedupeKey, nowMs);
  }

  enqueueTask(envelope: TaskEnvelope): StoredTask {
    return this.defaultStore.enqueueTaskSync(envelope);
  }

  getTask(id: string): StoredTask | null {
    return this.defaultStore.getTaskSync(id);
  }

  listTasks(): StoredTask[] {
    return this.defaultStore.listTasksSync({ limit: 100 });
  }

  claimNextQueued(workerId: string): StoredTask | null {
    return this.defaultStore.claimNextTaskSync(workerId);
  }

  setTaskState(id: string, state: TaskState, message?: string): void {
    const now = new Date().toISOString();
    this.raw
      .prepare("UPDATE tasks SET state = ?, updated_at = ? WHERE workspace_id = ? AND id = ?")
      .run(state, now, DEFAULT_WORKSPACE_ID, id);
    if (message) {
      const task = this.getTask(id);
      this.appendEvent(
        {
          ts: now,
          taskId: id,
          source: "gateway",
          kind: "state",
          message,
          data: { state },
        },
        task?.attempts ?? 1
      );
    }
  }

  appendEvent(event: AgentEvent, attempt = 1): void {
    this.defaultStore.appendEventSync(event, { attempt });
  }

  listEvents(taskId: string): AgentEvent[] {
    return this.defaultStore.listEventsSync(taskId);
  }

  mintTaskToken(taskId: string, attempt = 1, ttlMs?: number): string {
    return this.defaultStore.mintTokenSync(taskId, { attempt, ttlMs });
  }

  verifyTaskToken(token: string): string | null {
    return this.defaultStore.verifyTokenSync(token)?.taskId ?? null;
  }

  verifyTaskTokenDetails(token: string) {
    return this.defaultStore.verifyTokenSync(token);
  }

  revokeTaskTokens(taskId: string): void {
    this.defaultStore.revokeTokensSync(taskId);
  }

  upsertArtifact(params: {
    taskId: string;
    attempt: number;
    filename: string;
    contentType: string;
    blobKey: string;
    bytes: number;
    sha256: string;
  }): StoredArtifactRecord {
    return this.defaultStore.upsertArtifactSync(params);
  }

  sealArtifacts(taskId: string, attempt: number): number {
    return this.defaultStore.sealArtifactsSync(taskId, attempt);
  }

  listArtifacts(taskId: string, attempt?: number): StoredArtifactRecord[] {
    return this.defaultStore.listArtifactsSync(taskId, attempt);
  }

  getAuthSession(scope: string, name: string): StoredAuthSession | null {
    return this.authVault.getSessionSync(scope, name);
  }

  upsertAuthSession(session: Omit<StoredAuthSession, "version">): number {
    return this.authVault.upsertSessionSync(session).version;
  }

  compareAndDeleteAuthSession(scope: string, name: string, expectedVersion: number): boolean {
    return this.authVault.compareAndDeleteSync(scope, name, expectedVersion);
  }

  deleteAuthSession(scope: string, name: string): boolean {
    return this.authVault.deleteSessionSync(scope, name);
  }

  listAuthSessions(scope?: string): StoredAuthSession[] {
    return this.authVault.listSessionsSync(scope);
  }
}

export { DEFAULT_WORKSPACE_ID, SHARED_AUTH_SCOPE };
