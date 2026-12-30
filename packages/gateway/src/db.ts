import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_WORKSPACE_ID,
  SHARED_AUTH_SCOPE,
  type AgentEvent,
  type AuthVaultStore,
  type MemoryProvider,
  type StoredArtifactRecord,
  type StoredAuthSessionRecord,
  type StoredTaskRecord,
  type TaskEnvelope,
  type TaskState,
  type TransitionTaskParams,
  type WorkspaceRegistryStore,
  type WorkspaceStore,
} from "@ldca/contracts";

export interface SyncWorkspaceStore extends WorkspaceStore {
  appendEventSync(event: AgentEvent, opts?: { attempt?: number }): void;
  transitionTaskSync(params: TransitionTaskParams): boolean;
  heartbeatTaskSync(
    taskId: string,
    leaseEpoch: number,
    opts?: { nowMs?: number; leaseDurationMs?: number }
  ): boolean;
  getConfigSnapshotSync(hash: string): string | null;
}
import type { DedupeStore } from "@ldca/triggers";
import { runMigrations, type MigrationOptions } from "./migrations.js";
import {
  createSqliteStores,
  SqliteAuthVaultStore,
  SqliteWorkspaceStore,
} from "./stores/sqlite.js";
import { SqliteTaskQuestionStore } from "./stores/sqlite-questions.js";

export type StoredTask = StoredTaskRecord;
export type StoredAuthSession = StoredAuthSessionRecord;

const DB_INTERNALS = new WeakMap<
  FactoryDatabase,
  {
    storeFactory: ReturnType<typeof createSqliteStores>;
    defaultStore: SqliteWorkspaceStore;
    authVault: SqliteAuthVaultStore;
  }
>();

/**
 * Local SQLite database backed by Phase 1 schema migrations and workspace-scoped async stores.
 * Zero native compile steps on Windows, macOS, or Linux (`node:sqlite`, WAL mode).
 * Default operations target `DEFAULT_WORKSPACE_ID` ("ws_default") for backwards compatibility;
 * multi-workspace callers use `db.forWorkspace(workspaceId)`.
 */
export class FactoryDatabase implements DedupeStore {
  readonly raw: DatabaseSync;
  readonly registry: WorkspaceRegistryStore;
  readonly authVault: AuthVaultStore;
  readonly memory: MemoryProvider;
  readonly questions: SqliteTaskQuestionStore;

  constructor(dbPath: string, opts: MigrationOptions = {}) {
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.raw = new DatabaseSync(dbPath);
    runMigrations(this.raw, opts);
    this.raw.exec("PRAGMA foreign_keys = ON;");
    const storeFactory = createSqliteStores(this.raw);
    const defaultStore = storeFactory.forWorkspace(DEFAULT_WORKSPACE_ID);
    this.registry = storeFactory.registry;
    this.authVault = storeFactory.authVault;
    this.memory = storeFactory.memoryProvider;
    this.questions = new SqliteTaskQuestionStore(this.raw, storeFactory.tx);
    DB_INTERNALS.set(this, { storeFactory, defaultStore, authVault: storeFactory.authVault });
  }

  forWorkspace(workspaceId: string): SyncWorkspaceStore {
    return DB_INTERNALS.get(this)!.storeFactory.forWorkspace(workspaceId);
  }

  close(): void {
    this.raw.close();
  }

  getLastSeenMs(dedupeKey: string): number | null {
    return DB_INTERNALS.get(this)!.defaultStore.getLastSeenMsSync(dedupeKey);
  }

  markSeen(dedupeKey: string, nowMs: number): void {
    DB_INTERNALS.get(this)!.defaultStore.markSeenSync(dedupeKey, nowMs);
  }

  enqueueTask(envelope: TaskEnvelope): StoredTask {
    return DB_INTERNALS.get(this)!.defaultStore.enqueueTaskSync(envelope);
  }

  getTask(id: string): StoredTask | null {
    return DB_INTERNALS.get(this)!.defaultStore.getTaskSync(id);
  }

  listTasks(): StoredTask[] {
    return DB_INTERNALS.get(this)!.defaultStore.listTasksSync({ limit: 100 });
  }

  claimNextQueued(workerId: string): StoredTask | null {
    return DB_INTERNALS.get(this)!.defaultStore.claimNextTaskSync(workerId);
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
    DB_INTERNALS.get(this)!.defaultStore.appendEventSync(event, { attempt });
  }

  listEvents(taskId: string): AgentEvent[] {
    return DB_INTERNALS.get(this)!.defaultStore.listEventsSync(taskId);
  }

  mintTaskToken(taskId: string, attempt = 1, ttlMs?: number): string {
    return DB_INTERNALS.get(this)!.defaultStore.mintTokenSync(taskId, { attempt, ttlMs });
  }

  verifyTaskToken(token: string): string | null {
    return DB_INTERNALS.get(this)!.defaultStore.verifyTokenSync(token)?.taskId ?? null;
  }

  verifyTaskTokenDetails(token: string) {
    return DB_INTERNALS.get(this)!.defaultStore.verifyTokenSync(token);
  }

  revokeTaskTokens(taskId: string): void {
    DB_INTERNALS.get(this)!.defaultStore.revokeTokensSync(taskId);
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
    return DB_INTERNALS.get(this)!.defaultStore.upsertArtifactSync(params);
  }

  sealArtifacts(taskId: string, attempt: number): number {
    return DB_INTERNALS.get(this)!.defaultStore.sealArtifactsSync(taskId, attempt);
  }

  listArtifacts(taskId: string, attempt?: number): StoredArtifactRecord[] {
    return DB_INTERNALS.get(this)!.defaultStore.listArtifactsSync(taskId, attempt);
  }

  getAuthSession(scope: string, name: string): StoredAuthSession | null {
    return DB_INTERNALS.get(this)!.authVault.getSessionSync(scope, name);
  }

  upsertAuthSession(session: Omit<StoredAuthSession, "version">): number {
    return DB_INTERNALS.get(this)!.authVault.upsertSessionSync(session).version;
  }

  compareAndDeleteAuthSession(scope: string, name: string, expectedVersion: number): boolean {
    return DB_INTERNALS.get(this)!.authVault.compareAndDeleteSync(scope, name, expectedVersion);
  }

  deleteAuthSession(scope: string, name: string): boolean {
    return DB_INTERNALS.get(this)!.authVault.deleteSessionSync(scope, name);
  }

  listAuthSessions(scope?: string): StoredAuthSession[] {
    return DB_INTERNALS.get(this)!.authVault.listSessionsSync(scope);
  }
}

export { DEFAULT_WORKSPACE_ID, SHARED_AUTH_SCOPE };
