import { z } from "zod";

/**
 * Pure Web-standard persistent memory contracts (zero Node built-ins).
 * Shared across local SQLite, CLI, Broker API, and future Cloudflare D1 / DO / HTTP providers.
 */

export const SHARED_MEMORY_SCOPE = "shared";

export const MEMORY_KINDS = ["decision", "gotcha", "fact", "command"] as const;
export const MemoryKindSchema = z.enum(MEMORY_KINDS);
export type MemoryKind = z.infer<typeof MemoryKindSchema>;

export const MEMORY_STATUSES = ["active", "pending", "superseded", "archived"] as const;
export const MemoryStatusSchema = z.enum(MEMORY_STATUSES);
export type MemoryStatus = z.infer<typeof MemoryStatusSchema>;

export const MEMORY_TRUSTS = ["agent", "operator"] as const;
export const MemoryTrustSchema = z.enum(MEMORY_TRUSTS);
export type MemoryTrust = z.infer<typeof MemoryTrustSchema>;

/** Scope is either a workspace ID (e.g. "ws_...") or SHARED_MEMORY_SCOPE ("shared"). */
export type MemoryScope = string;

export interface MemorySource {
  workspaceId?: string;
  taskId?: string;
  agent?: string;
  trigger?: string;
}

export interface MemoryEntry {
  id: string;
  scope: MemoryScope;
  kind: MemoryKind;
  title: string;
  normalizedTitle: string;
  body: string;
  tags: string[];
  importance: number; // 1..5
  status: MemoryStatus;
  trust: MemoryTrust;
  contentHash: string;
  supersedesId: string | null;
  source: MemorySource;
  createdAt: string;
  updatedAt: string;
  updatedMs: number;
  useCount: number;
}

export const MemoryWriteInputSchema = z
  .object({
    kind: MemoryKindSchema,
    title: z.string().trim().min(3).max(200),
    body: z.string().trim().min(1).max(32_768),
    tags: z.array(z.string().trim().min(1).max(40)).max(12).default([]),
    importance: z.number().int().min(1).max(5).default(3),
    supersedesId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
export type MemoryWriteInput = z.infer<typeof MemoryWriteInputSchema>;

export const MemorySearchQuerySchema = z
  .object({
    text: z.string().max(400).default(""),
    kind: MemoryKindSchema.optional(),
    limit: z.number().int().min(1).max(50).default(20),
  })
  .strict();
export type MemorySearchQuery = z.infer<typeof MemorySearchQuerySchema>;

/** Search/index projection intentionally omits `body` (progressive disclosure). */
export interface MemorySearchResult {
  id: string;
  scope: MemoryScope;
  kind: MemoryKind;
  title: string;
  tags: string[];
  importance: number;
  status: MemoryStatus;
  trust: MemoryTrust;
  updatedAt: string;
  useCount: number;
  score: number;
}

export interface MemoryLimits {
  maxEntriesPerScope: number;
  maxWritesPerTask: number;
  maxBodyBytes: number;
  indexLimit: number;
}

export const MemoryLimitsSchema = z
  .object({
    maxEntriesPerScope: z.number().int().min(10).max(50_000).default(500),
    maxWritesPerTask: z.number().int().min(1).max(200).default(20),
    maxBodyBytes: z.number().int().min(256).max(32_768).default(4096),
    indexLimit: z.number().int().min(1).max(50).default(20),
  })
  .strict();

export const DEFAULT_TRUSTED_MEMORY_TRIGGERS = ["cli:", "fs:inbox", "api:control"] as const;

export const DaemonMemoryConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    provider: z.string().min(1).default("sqlite"),
    allowShared: z.boolean().default(false),
    trustedTriggers: z.array(z.string().min(1)).default([...DEFAULT_TRUSTED_MEMORY_TRIGGERS]),
    limits: MemoryLimitsSchema.default({}),
  })
  .strict();
export type DaemonMemoryConfig = z.infer<typeof DaemonMemoryConfigSchema>;

export const WorkspaceMemoryConfigSchema = z
  .object({
    enabled: z.boolean().optional(),
    readShared: z.boolean().optional(),
  })
  .strict();
export type WorkspaceMemoryConfig = z.infer<typeof WorkspaceMemoryConfigSchema>;

export interface ResolvedMemoryConfig {
  enabled: boolean;
  readShared: boolean;
  maxEntriesPerScope: number;
  maxWritesPerTask: number;
  maxBodyBytes: number;
  indexLimit: number;
}

/**
 * Scope-bound persistence port implemented by SQLite, in-memory test stores,
 * or external adapters (file, HTTP, Cognee, Cloudflare D1 / DO SQLite).
 */
export interface MemoryStore {
  readonly scope: MemoryScope;
  put(entry: MemoryEntry): Promise<{ entry: MemoryEntry; deduplicated: boolean }>;
  get(id: string, opts?: { incrementUse?: boolean }): Promise<MemoryEntry | null>;
  findByContentHash(contentHash: string): Promise<MemoryEntry | null>;
  findByNormalizedTitle(normalizedTitle: string): Promise<MemoryEntry | null>;
  list(opts?: { statuses?: MemoryStatus[]; kind?: MemoryKind; limit?: number }): Promise<MemoryEntry[]>;
  count(opts?: { statuses?: MemoryStatus[] }): Promise<number>;
  setStatus(
    id: string,
    status: MemoryStatus,
    opts?: { expectedStatuses?: MemoryStatus[]; updatedAt?: string; updatedMs?: number }
  ): Promise<boolean>;
  evictLeastUseful(maxActive: number): Promise<string[]>;
  delete(id: string): Promise<boolean>;
  purge(): Promise<number>;
}

export interface MemoryProvider {
  readonly id: string;
  forScope(scope: MemoryScope): MemoryStore;
}

export interface MemoryHookWriteContext {
  scope: MemoryScope;
  input: MemoryWriteInput;
  trust: MemoryTrust;
  source: MemorySource;
}

export interface MemoryHookAfterWriteContext {
  entry: MemoryEntry;
  deduplicated: boolean;
}

export interface MemoryHookFilterContext {
  scope: MemoryScope;
  query: MemorySearchQuery;
  results: MemorySearchResult[];
}

/** Optional lifecycle hooks (e.g., extra filtering or best-effort mirroring to Cognee). */
export interface MemoryHooks {
  beforeWrite?(ctx: MemoryHookWriteContext): Promise<MemoryWriteInput | void> | MemoryWriteInput | void;
  afterWrite?(ctx: MemoryHookAfterWriteContext): Promise<void> | void;
  filterResults?(
    ctx: MemoryHookFilterContext
  ): Promise<MemorySearchResult[] | void> | MemorySearchResult[] | void;
}
