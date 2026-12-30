import {
  DEFAULT_TRUSTED_MEMORY_TRIGGERS,
  MemorySearchQuerySchema,
  MemoryWriteInputSchema,
  SHARED_MEMORY_SCOPE,
  type AgentEvent,
  type MemoryEntry,
  type MemoryHooks,
  type MemoryKind,
  type MemoryLimits,
  type MemoryProvider,
  type MemoryScope,
  type MemorySearchQuery,
  type MemorySearchResult,
  type MemorySource,
  type MemoryStatus,
  type MemoryTrust,
  type MemoryWriteInput,
} from "@ldca/contracts";

/**
 * Pure Web-standard memory policy service (zero Node built-ins).
 * Enforces secret gating (unremovable), email redaction, trust/status rules,
 * per-task write caps, dedupe/conflict/supersede semantics, ranking, and audit logging.
 */

export class MemoryError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 422 | 429,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "MemoryError";
  }
}

export interface MemoryAuditSink {
  appendEvent(event: AgentEvent, opts?: { attempt?: number }): Promise<void>;
  listEvents(taskId: string): Promise<AgentEvent[]>;
}

export interface MemoryServiceOptions {
  provider: MemoryProvider;
  enabled?: boolean;
  allowShared?: boolean;
  trustedTriggers?: string[];
  limits?: Partial<MemoryLimits>;
  hooks?: MemoryHooks;
  auditSink?: (workspaceId: string) => MemoryAuditSink | undefined;
  nowMs?: () => number;
}

export interface AgentMemoryContext {
  workspaceId: string;
  taskId: string;
  attempt: number;
  agent: string;
  triggerSource: string;
  originalTriggerSource?: string;
  taskToken?: string;
  readShared: boolean;
  taskTitle?: string;
  taskPrompt?: string;
}

const DEFAULT_LIMITS: MemoryLimits = {
  maxEntriesPerScope: 500,
  maxWritesPerTask: 20,
  maxBodyBytes: 4096,
  indexLimit: 20,
};

const SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "private-key", regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/ },
  { label: "anthropic-key", regex: /\bsk-ant-[A-Za-z0-9_-]{12,}/ },
  { label: "openai-key", regex: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/ },
  { label: "google-api-key", regex: /\bAIza[0-9A-Za-z_-]{20,}/ },
  { label: "github-token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/ },
  { label: "gitlab-token", regex: /\bglpat-[A-Za-z0-9_-]{16,}/ },
  { label: "slack-token", regex: /\bxox[baprs]-[A-Za-z0-9-]{12,}/ },
  { label: "aws-access-key", regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "jwt", regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { label: "credentialed-url", regex: /\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@[^\s]+/ },
  {
    label: "secret-assignment",
    regex: /\b(?:password|passwd|api_?key|access_?token|auth_?token|client_?secret|private_?key|secret)\s*[:=]\s*["']?[^\s"']{8,}/i,
  },
];

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "are", "was", "were",
  "have", "has", "had", "not", "but", "you", "your", "our", "all", "any",
  "can", "will", "should", "must", "into", "when", "where", "what", "which",
  "how", "why", "who", "use", "used", "using", "about", "there", "their",
]);

function normalizeText(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function normalizeTags(tags: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const clean = raw.trim().toLowerCase().replace(/\s+/g, "-");
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function byteLengthUtf8(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function makeMemoryId(nowMs: number): string {
  const rand = new Uint8Array(5);
  globalThis.crypto.getRandomValues(rand);
  const hex = [...rand].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `mem_${nowMs.toString(36)}_${hex}`;
}

/** Rejects secret patterns by type name only (never echoes the matched value). */
export function detectSecretPattern(text: string, taskToken?: string): string | null {
  if (taskToken && taskToken.length >= 8 && text.includes(taskToken)) {
    return "task-token";
  }
  for (const { label, regex } of SECRET_PATTERNS) {
    if (regex.test(text)) return label;
  }
  return null;
}

export function redactEmails(text: string): string {
  return text.replace(EMAIL_RE, "[redacted-email]");
}

function tokenize(text: string): string[] {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9_./-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
  return [...new Set(tokens)];
}

export function rankMemories(
  entries: MemoryEntry[],
  queryText: string,
  nowMs: number
): MemorySearchResult[] {
  const terms = tokenize(queryText);
  const scored = entries.map((e) => {
    const titleLower = e.title.toLowerCase();
    const tagsLower = e.tags.join(" ").toLowerCase();
    const bodyLower = e.body.toLowerCase();

    let matchScore = 0;
    if (terms.length > 0) {
      for (const term of terms) {
        if (titleLower.includes(term)) matchScore += 3;
        if (tagsLower.includes(term)) matchScore += 2;
        if (bodyLower.includes(term)) matchScore += 1;
      }
    }

    const importanceBoost = (e.importance - 1) * 0.1; // 0..0.4
    const ageDays = Math.max(0, (nowMs - e.updatedMs) / 86_400_000);
    const recencyBoost = 0.3 / (1 + ageDays / 14); // 0..0.3
    const useBoost = Math.min(0.3, e.useCount * 0.03); // 0..0.3
    const score = Number((matchScore + importanceBoost + recencyBoost + useBoost).toFixed(4));

    const projection: MemorySearchResult = {
      id: e.id,
      scope: e.scope,
      kind: e.kind,
      title: e.title,
      tags: e.tags,
      importance: e.importance,
      status: e.status,
      trust: e.trust,
      updatedAt: e.updatedAt,
      useCount: e.useCount,
      score,
    };
    return { projection, matchScore, updatedMs: e.updatedMs };
  });

  scored.sort((a, b) => {
    if (b.projection.score !== a.projection.score) return b.projection.score - a.projection.score;
    return b.updatedMs - a.updatedMs;
  });

  // When a non-empty query was provided, prioritize matching rows; still include zero-match only if no query.
  const filtered =
    terms.length > 0 ? scored.filter((s) => s.matchScore > 0) : scored;
  return filtered.map((s) => s.projection);
}

export class MemoryService {
  readonly enabled: boolean;
  readonly allowShared: boolean;
  readonly limits: MemoryLimits;
  private readonly provider: MemoryProvider;
  private readonly trustedTriggers: string[];
  private readonly hooks?: MemoryHooks;
  private readonly auditSink?: (workspaceId: string) => MemoryAuditSink | undefined;
  private readonly nowMs: () => number;

  constructor(opts: MemoryServiceOptions) {
    this.provider = opts.provider;
    this.enabled = opts.enabled ?? true;
    this.allowShared = opts.allowShared ?? false;
    this.trustedTriggers = opts.trustedTriggers ?? [...DEFAULT_TRUSTED_MEMORY_TRIGGERS];
    this.limits = { ...DEFAULT_LIMITS, ...(opts.limits ?? {}) };
    this.hooks = opts.hooks;
    this.auditSink = opts.auditSink;
    this.nowMs = opts.nowMs ?? (() => Date.now());
  }

  private assertEnabled(): void {
    if (!this.enabled) {
      throw new MemoryError(404, "Persistent memory is disabled");
    }
  }

  private isTrustedTrigger(ctx: AgentMemoryContext): boolean {
    const effective =
      ctx.triggerSource === "api:restart"
        ? ctx.originalTriggerSource ?? ""
        : ctx.triggerSource;
    if (!effective) return false;
    return this.trustedTriggers.some((prefix) =>
      prefix.endsWith(":") ? effective.startsWith(prefix) : effective === prefix
    );
  }

  private async logAudit(
    workspaceId: string,
    taskId: string,
    attempt: number,
    message: string,
    data: Record<string, unknown>
  ): Promise<void> {
    const sink = this.auditSink?.(workspaceId);
    if (!sink) return;
    try {
      await sink.appendEvent(
        {
          ts: new Date(this.nowMs()).toISOString(),
          taskId,
          source: "gateway",
          kind: "info",
          message,
          data,
        },
        { attempt }
      );
    } catch {
      // audit failures must never break normal flows
    }
  }

  private async countTaskWrites(ctx: AgentMemoryContext): Promise<number> {
    const sink = this.auditSink?.(ctx.workspaceId);
    if (!sink) return 0;
    const events = await sink.listEvents(ctx.taskId);
    let count = 0;
    for (const ev of events) {
      if (
        ev.source === "gateway" &&
        ev.kind === "info" &&
        (ev.data?.memoryOp === "save" || ev.data?.memoryOp === "archive")
      ) {
        count++;
      }
    }
    return count;
  }

  private async runAfterWriteHook(entry: MemoryEntry, deduplicated: boolean): Promise<void> {
    if (!this.hooks?.afterWrite) return;
    try {
      await this.hooks.afterWrite({ entry, deduplicated });
    } catch {
      // Best-effort hook (e.g. Cognee mirroring) must never fail the save.
    }
  }

  private async runFilterResultsHook(
    scope: MemoryScope,
    query: MemorySearchQuery,
    results: MemorySearchResult[]
  ): Promise<MemorySearchResult[]> {
    if (!this.hooks?.filterResults) return results;
    const out = await this.hooks.filterResults({ scope, query, results });
    return Array.isArray(out) ? out : results;
  }

  /** Count visible active memories for a run (fixed integer only — never titles in system prompt). */
  async countVisibleForWorkspace(workspaceId: string, readShared: boolean): Promise<number> {
    if (!this.enabled) return 0;
    let total = await this.provider.forScope(workspaceId).count({ statuses: ["active"] });
    if (this.allowShared && readShared) {
      total += await this.provider.forScope(SHARED_MEMORY_SCOPE).count({ statuses: ["active"] });
    }
    return total;
  }

  private async loadReadableCandidates(
    workspaceId: string,
    includeShared: boolean,
    kind?: MemoryKind
  ): Promise<MemoryEntry[]> {
    const wsEntries = await this.provider
      .forScope(workspaceId)
      .list({ statuses: ["active"], kind, limit: this.limits.maxEntriesPerScope });
    if (!includeShared) return wsEntries;
    const sharedEntries = await this.provider
      .forScope(SHARED_MEMORY_SCOPE)
      .list({ statuses: ["active"], kind, limit: this.limits.maxEntriesPerScope });
    return [...wsEntries, ...sharedEntries];
  }

  /** Agent endpoint: index ranked against the task's title & prompt (titles only, no bodies). */
  async getAgentIndex(ctx: AgentMemoryContext): Promise<MemorySearchResult[]> {
    this.assertEnabled();
    const includeShared = this.allowShared && ctx.readShared;
    const candidates = await this.loadReadableCandidates(ctx.workspaceId, includeShared);
    const queryText = [ctx.taskTitle ?? "", ctx.taskPrompt ?? ""].join(" ").trim();
    const ranked = rankMemories(candidates, queryText, this.nowMs());
    const top = ranked.length > 0 ? ranked : rankMemories(candidates, "", this.nowMs());
    const sliced = top.slice(0, this.limits.indexLimit);
    return this.runFilterResultsHook(
      ctx.workspaceId,
      { text: queryText, limit: this.limits.indexLimit },
      sliced
    );
  }

  /** Agent endpoint: search active memories across workspace (+ shared if authorized). */
  async searchForAgent(
    ctx: AgentMemoryContext,
    rawQuery: unknown
  ): Promise<MemorySearchResult[]> {
    this.assertEnabled();
    const query = MemorySearchQuerySchema.parse(rawQuery);
    const includeShared = this.allowShared && ctx.readShared;
    const candidates = await this.loadReadableCandidates(ctx.workspaceId, includeShared, query.kind);
    const ranked = rankMemories(candidates, query.text, this.nowMs()).slice(0, query.limit);
    return this.runFilterResultsHook(ctx.workspaceId, query, ranked);
  }

  /** Agent endpoint: fetch one active memory body and increment useCount. */
  async getForAgent(ctx: AgentMemoryContext, id: string): Promise<MemoryEntry> {
    this.assertEnabled();
    const wsStore = this.provider.forScope(ctx.workspaceId);
    let entry = await wsStore.get(id, { incrementUse: false });
    if (!entry && this.allowShared && ctx.readShared) {
      entry = await this.provider.forScope(SHARED_MEMORY_SCOPE).get(id, { incrementUse: false });
    }
    if (!entry || entry.status !== "active") {
      throw new MemoryError(404, `Memory "${id}" not found`);
    }
    const targetStore = this.provider.forScope(entry.scope);
    const incremented = await targetStore.get(id, { incrementUse: true });
    return incremented ?? entry;
  }

  private async validateAndPrepareWrite(params: {
    scope: MemoryScope;
    rawInput: unknown;
    trust: MemoryTrust;
    source: MemorySource;
    taskToken?: string;
  }): Promise<{ input: MemoryWriteInput; normalizedTitle: string; contentHash: string }> {
    let input = MemoryWriteInputSchema.parse(params.rawInput);
    if (this.hooks?.beforeWrite) {
      const next = await this.hooks.beforeWrite({
        scope: params.scope,
        input,
        trust: params.trust,
        source: params.source,
      });
      if (next !== undefined) {
        input = MemoryWriteInputSchema.parse(next);
      }
    }

    // Secret gate ALWAYS runs after beforeWrite and CANNOT be removed.
    const combined = `${input.title}\n${input.body}\n${input.tags.join(",")}`;
    const secretHit = detectSecretPattern(combined, params.taskToken);
    if (secretHit) {
      throw new MemoryError(
        422,
        `Memory rejected: matched secret pattern "${secretHit}" (value not logged)`
      );
    }

    const bodyBytes = byteLengthUtf8(input.body);
    if (bodyBytes > this.limits.maxBodyBytes) {
      throw new MemoryError(
        422,
        `Memory body exceeds limit (${bodyBytes} > ${this.limits.maxBodyBytes} bytes)`
      );
    }

    const title = redactEmails(input.title.trim());
    const body = redactEmails(input.body.trim());
    const tags = normalizeTags(input.tags);
    const normalizedTitle = normalizeText(title);
    const contentHash = await sha256Hex(`${input.kind}|${normalizedTitle}|${normalizeText(body)}`);

    return {
      input: { ...input, title, body, tags },
      normalizedTitle,
      contentHash,
    };
  }

  /** Agent endpoint: save memory strictly into task's workspace scope (never shared). */
  async saveForAgent(
    ctx: AgentMemoryContext,
    rawInput: unknown
  ): Promise<{ entry: MemoryEntry; deduplicated: boolean }> {
    this.assertEnabled();
    const writesSoFar = await this.countTaskWrites(ctx);
    if (writesSoFar >= this.limits.maxWritesPerTask) {
      throw new MemoryError(
        429,
        `Per-task memory write/archive limit reached (${this.limits.maxWritesPerTask})`
      );
    }

    const trusted = this.isTrustedTrigger(ctx);
    const targetStatus: MemoryStatus = trusted ? "active" : "pending";
    const source: MemorySource = {
      workspaceId: ctx.workspaceId,
      taskId: ctx.taskId,
      agent: ctx.agent,
      trigger: ctx.triggerSource,
    };

    const { input, normalizedTitle, contentHash } = await this.validateAndPrepareWrite({
      scope: ctx.workspaceId,
      rawInput,
      trust: "agent",
      source,
      taskToken: ctx.taskToken,
    });

    const store = this.provider.forScope(ctx.workspaceId);

    // 1. Exact duplicate returns existing row without incrementing write quota noise.
    const dup = await store.findByContentHash(contentHash);
    if (dup && (dup.status === "active" || dup.status === "pending")) {
      await this.logAudit(
        ctx.workspaceId,
        ctx.taskId,
        ctx.attempt,
        `Memory deduplicated ${dup.id}`,
        { memoryOp: "dedupe", memoryId: dup.id, scope: ctx.workspaceId, outcome: "deduplicated" }
      );
      await this.runAfterWriteHook(dup, true);
      return { entry: dup, deduplicated: true };
    }

    // 2. Validate supersede target (if given).
    let supersedesTarget: MemoryEntry | null = null;
    if (input.supersedesId) {
      supersedesTarget = await store.get(input.supersedesId, { incrementUse: false });
      if (!supersedesTarget) {
        throw new MemoryError(404, `Supersede target "${input.supersedesId}" not found in workspace`);
      }
      if (supersedesTarget.trust === "operator") {
        throw new MemoryError(403, `Agents cannot supersede operator memory "${input.supersedesId}"`);
      }
      if (!trusted && supersedesTarget.status === "active") {
        // Allowed to record reference; actual replacement happens only upon operator promotion.
      }
    }

    // 3. Same normalized title requires explicit supersede or skip.
    const titleConflict = await store.findByNormalizedTitle(normalizedTitle);
    if (
      titleConflict &&
      (titleConflict.status === "active" || titleConflict.status === "pending") &&
      titleConflict.id !== input.supersedesId
    ) {
      throw new MemoryError(
        409,
        `Memory with same title already exists (${titleConflict.id}); use --supersedes ${titleConflict.id} or skip`,
        { existingId: titleConflict.id, existingTitle: titleConflict.title }
      );
    }

    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const candidate: MemoryEntry = {
      id: makeMemoryId(nowMs),
      scope: ctx.workspaceId,
      kind: input.kind,
      title: input.title,
      normalizedTitle,
      body: input.body,
      tags: input.tags,
      importance: input.importance,
      status: targetStatus,
      trust: "agent",
      contentHash,
      supersedesId: input.supersedesId ?? null,
      source,
      createdAt: nowIso,
      updatedAt: nowIso,
      updatedMs: nowMs,
      useCount: 0,
    };

    const res = await store.put(candidate);
    if (!res.deduplicated) {
      if (trusted && supersedesTarget && supersedesTarget.status !== "superseded") {
        await store.setStatus(supersedesTarget.id, "superseded", {
          updatedAt: nowIso,
          updatedMs: nowMs,
        });
      }
      if (trusted) {
        await store.evictLeastUseful(this.limits.maxEntriesPerScope);
      }
    }

    await this.logAudit(
      ctx.workspaceId,
      ctx.taskId,
      ctx.attempt,
      `Memory ${res.deduplicated ? "deduplicated" : "saved"} ${res.entry.id} (${res.entry.status}, ${res.entry.kind})`,
      {
        memoryOp: res.deduplicated ? "dedupe" : "save",
        memoryId: res.entry.id,
        scope: ctx.workspaceId,
        kind: res.entry.kind,
        status: res.entry.status,
        supersedesId: res.entry.supersedesId,
      }
    );
    await this.runAfterWriteHook(res.entry, res.deduplicated);
    return res;
  }

  /** Agent endpoint: soft-archive a memory in the task's own workspace. */
  async archiveForAgent(ctx: AgentMemoryContext, id: string): Promise<MemoryEntry> {
    this.assertEnabled();
    const writesSoFar = await this.countTaskWrites(ctx);
    if (writesSoFar >= this.limits.maxWritesPerTask) {
      throw new MemoryError(
        429,
        `Per-task memory write/archive limit reached (${this.limits.maxWritesPerTask})`
      );
    }

    const store = this.provider.forScope(ctx.workspaceId);
    const entry = await store.get(id, { incrementUse: false });
    if (!entry) {
      throw new MemoryError(404, `Memory "${id}" not found`);
    }
    if (entry.trust === "operator") {
      throw new MemoryError(403, `Agents cannot archive operator memory "${id}"`);
    }
    const trusted = this.isTrustedTrigger(ctx);
    if (!trusted && entry.status === "active") {
      throw new MemoryError(403, `Untrusted tasks cannot archive active memory "${id}"`);
    }

    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    await store.setStatus(id, "archived", { updatedAt: nowIso, updatedMs: nowMs });
    await this.logAudit(
      ctx.workspaceId,
      ctx.taskId,
      ctx.attempt,
      `Memory archived ${id}`,
      { memoryOp: "archive", memoryId: id, scope: ctx.workspaceId, outcome: "archived" }
    );
    return (await store.get(id, { incrementUse: false })) ?? { ...entry, status: "archived", updatedAt: nowIso, updatedMs: nowMs };
  }

  // --- Operator / Control API / CLI operations ---

  async listForOperator(
    scope: MemoryScope,
    opts?: { statuses?: MemoryStatus[]; kind?: MemoryKind; limit?: number }
  ): Promise<MemoryEntry[]> {
    return this.provider.forScope(scope).list(opts);
  }

  async getForOperator(scope: MemoryScope, id: string): Promise<MemoryEntry | null> {
    return this.provider.forScope(scope).get(id, { incrementUse: false });
  }

  async createForOperator(
    scope: MemoryScope,
    rawInput: unknown
  ): Promise<{ entry: MemoryEntry; deduplicated: boolean }> {
    const source: MemorySource = {
      ...(scope !== SHARED_MEMORY_SCOPE ? { workspaceId: scope } : {}),
      agent: "operator",
      trigger: "api:control",
    };
    const { input, normalizedTitle, contentHash } = await this.validateAndPrepareWrite({
      scope,
      rawInput,
      trust: "operator",
      source,
    });
    const store = this.provider.forScope(scope);
    const dup = await store.findByContentHash(contentHash);
    if (dup && (dup.status === "active" || dup.status === "pending")) {
      await this.runAfterWriteHook(dup, true);
      return { entry: dup, deduplicated: true };
    }
    if (input.supersedesId) {
      const target = await store.get(input.supersedesId, { incrementUse: false });
      if (!target) throw new MemoryError(404, `Supersede target "${input.supersedesId}" not found`);
    }
    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const res = await store.put({
      id: makeMemoryId(nowMs),
      scope,
      kind: input.kind,
      title: input.title,
      normalizedTitle,
      body: input.body,
      tags: input.tags,
      importance: input.importance,
      status: "active",
      trust: "operator",
      contentHash,
      supersedesId: input.supersedesId ?? null,
      source,
      createdAt: nowIso,
      updatedAt: nowIso,
      updatedMs: nowMs,
      useCount: 0,
    });
    if (!res.deduplicated && input.supersedesId) {
      await store.setStatus(input.supersedesId, "superseded", {
        updatedAt: nowIso,
        updatedMs: nowMs,
      });
    }
    await this.runAfterWriteHook(res.entry, res.deduplicated);
    return res;
  }

  async promoteForOperator(scope: MemoryScope, id: string): Promise<MemoryEntry> {
    const store = this.provider.forScope(scope);
    const entry = await store.get(id, { incrementUse: false });
    if (!entry) throw new MemoryError(404, `Memory "${id}" not found`);
    if (entry.status !== "pending") {
      throw new MemoryError(409, `Memory "${id}" is "${entry.status}", not "pending"`);
    }
    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    await store.setStatus(id, "active", { updatedAt: nowIso, updatedMs: nowMs });
    if (entry.supersedesId) {
      await store.setStatus(entry.supersedesId, "superseded", {
        updatedAt: nowIso,
        updatedMs: nowMs,
      });
    }
    await store.evictLeastUseful(this.limits.maxEntriesPerScope);
    return (await store.get(id, { incrementUse: false })) ?? { ...entry, status: "active", updatedAt: nowIso, updatedMs: nowMs };
  }

  async archiveForOperator(scope: MemoryScope, id: string): Promise<MemoryEntry> {
    const store = this.provider.forScope(scope);
    const entry = await store.get(id, { incrementUse: false });
    if (!entry) throw new MemoryError(404, `Memory "${id}" not found`);
    const nowMs = this.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    await store.setStatus(id, "archived", { updatedAt: nowIso, updatedMs: nowMs });
    return (await store.get(id, { incrementUse: false })) ?? { ...entry, status: "archived", updatedAt: nowIso, updatedMs: nowMs };
  }

  async shareFromWorkspace(
    workspaceId: string,
    id: string
  ): Promise<{ entry: MemoryEntry; deduplicated: boolean }> {
    const wsEntry = await this.provider.forScope(workspaceId).get(id, { incrementUse: false });
    if (!wsEntry) throw new MemoryError(404, `Memory "${id}" not found in workspace "${workspaceId}"`);
    return this.createForOperator(SHARED_MEMORY_SCOPE, {
      kind: wsEntry.kind,
      title: wsEntry.title,
      body: wsEntry.body,
      tags: wsEntry.tags,
      importance: wsEntry.importance,
    });
  }

  async deleteForOperator(scope: MemoryScope, id: string): Promise<boolean> {
    return this.provider.forScope(scope).delete(id);
  }
}
