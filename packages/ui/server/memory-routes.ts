import { existsSync } from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  MemoryKindSchema,
  MemoryStatusSchema,
  SHARED_MEMORY_SCOPE,
  type MemoryEntry,
  type MemoryKind,
  type MemoryStatus,
} from "@ldca/contracts";
import {
  createMemoryProvider,
  FactoryDatabase,
  MemoryError,
  MemoryService,
} from "@ldca/gateway";
import { loadDaemonConfig } from "@ldca/triggers";
import { callControlApi } from "./daemon-client.js";

function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

function openOfflineDb(ldcaHome: string): FactoryDatabase | null {
  const dbPath = path.join(ldcaHome, "factory.sqlite");
  if (!existsSync(dbPath)) return null;
  return new FactoryDatabase(dbPath);
}

function computeMemoryMetrics(allEntries: MemoryEntry[], maxEntriesPerScope: number) {
  const byStatus: Record<MemoryStatus, number> = {
    active: 0,
    pending: 0,
    superseded: 0,
    archived: 0,
  };
  const byKind: Record<MemoryKind, number> = {
    decision: 0,
    gotcha: 0,
    fact: 0,
    command: 0,
  };
  const byTrust: Record<"agent" | "operator", number> = {
    agent: 0,
    operator: 0,
  };
  let totalBytes = 0;
  let activeBytes = 0;
  let totalBodyBytes = 0;
  let totalUseCount = 0;
  let latestUpdatedMs = 0;
  let latestUpdatedAt: string | null = null;

  for (const e of allEntries) {
    byStatus[e.status] = (byStatus[e.status] ?? 0) + 1;
    byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
    byTrust[e.trust] = (byTrust[e.trust] ?? 0) + 1;
    const bLen = utf8Bytes(e.body);
    const tLen = utf8Bytes(e.title);
    totalBodyBytes += bLen;
    totalBytes += bLen + tLen;
    if (e.status === "active") {
      activeBytes += bLen + tLen;
    }
    totalUseCount += e.useCount ?? 0;
    const ms = typeof e.updatedMs === "number" ? e.updatedMs : Date.parse(e.updatedAt);
    if (!Number.isNaN(ms) && ms > latestUpdatedMs) {
      latestUpdatedMs = ms;
      latestUpdatedAt = e.updatedAt;
    }
  }

  const topUsed = [...allEntries]
    .filter((e) => e.status === "active" && e.useCount > 0)
    .sort((a, b) => b.useCount - a.useCount || b.updatedMs - a.updatedMs)
    .slice(0, 5)
    .map((e) => ({
      id: e.id,
      title: e.title,
      kind: e.kind,
      useCount: e.useCount,
      bytes: utf8Bytes(e.body),
    }));

  const capacityUsed = byStatus.active;
  const capacityPct =
    maxEntriesPerScope > 0
      ? Math.min(100, Math.round((capacityUsed / maxEntriesPerScope) * 1000) / 10)
      : 0;

  return {
    total: allEntries.length,
    byStatus,
    byKind,
    byTrust,
    totalBytes,
    activeBytes,
    avgBodyBytes: allEntries.length > 0 ? Math.round(totalBodyBytes / allEntries.length) : 0,
    totalUseCount,
    capacityUsed,
    capacityMax: maxEntriesPerScope,
    capacityPct,
    topUsed,
    latestUpdatedAt,
  };
}

async function resolveScopeOffline(
  db: FactoryDatabase,
  rawScope: string
): Promise<{ scope: string; label: string } | null> {
  if (rawScope === SHARED_MEMORY_SCOPE) {
    return { scope: SHARED_MEMORY_SCOPE, label: SHARED_MEMORY_SCOPE };
  }
  const ws =
    (await db.registry.getWorkspace(rawScope)) ??
    (await db.registry.getWorkspaceBySlug(rawScope));
  if (!ws) return null;
  return { scope: ws.id, label: ws.slug };
}

function handleMemErr(
  c: { json: (body: unknown, status?: ContentfulStatusCode) => Response },
  err: unknown
) {
  if (err instanceof MemoryError) {
    return c.json(
      { error: err.message, ...(err.details ?? {}) },
      err.status as ContentfulStatusCode
    );
  }
  if (err && typeof err === "object" && "issues" in err) {
    return c.json({ error: "Invalid memory payload" }, 400);
  }
  return c.json({ error: err instanceof Error ? err.message : "Memory operation failed" }, 500);
}

export function mountMemoryUiRoutes(app: Hono, ldcaHome: string): void {
  const buildLocalService = (
    db: FactoryDatabase,
    memCfg: Awaited<ReturnType<typeof loadDaemonConfig>>["config"]["memory"]
  ) =>
    new MemoryService({
      provider: createMemoryProvider(memCfg.provider, { factoryDb: db }),
      enabled: memCfg.enabled,
      allowShared: memCfg.allowShared,
      trustedTriggers: memCfg.trustedTriggers,
      limits: memCfg.limits,
      auditSink: (wsId) => db.forWorkspace(wsId),
    });

  app.get("/api/memories", async (c) => {
    const rawScope = (c.req.query("scope") ?? "").trim() || SHARED_MEMORY_SCOPE;
    const statusRaw = (c.req.query("status") ?? "all").trim();
    const kindRaw = (c.req.query("kind") ?? "").trim();
    const q = (c.req.query("q") ?? "").trim().toLowerCase();

    let statusFilter: MemoryStatus | null = null;
    if (statusRaw && statusRaw !== "all") {
      const p = MemoryStatusSchema.safeParse(statusRaw);
      if (!p.success) return c.json({ error: `Invalid status "${statusRaw}"` }, 400);
      statusFilter = p.data;
    }
    let kindFilter: MemoryKind | null = null;
    if (kindRaw && kindRaw !== "all") {
      const p = MemoryKindSchema.safeParse(kindRaw);
      if (!p.success) return c.json({ error: `Invalid kind "${kindRaw}"` }, 400);
      kindFilter = p.data;
    }

    const daemonCfg = await loadDaemonConfig(ldcaHome);
    const memCfg = daemonCfg.config.memory;
    const configPayload = {
      enabled: memCfg.enabled,
      provider: memCfg.provider,
      allowShared: memCfg.allowShared,
      trustedTriggers: memCfg.trustedTriggers,
      limits: memCfg.limits,
    };

    // Prefer live Control API when daemon is running (supports external/non-SQLite providers).
    let allEntries: MemoryEntry[] | null = null;
    let source: "daemon" | "offline" = "offline";
    let scopeLabel = rawScope;
    let resolvedScope = rawScope;

    const apiPath =
      rawScope === SHARED_MEMORY_SCOPE
        ? "/memories/shared?limit=1000"
        : `/workspaces/${encodeURIComponent(rawScope)}/memories?limit=1000`;
    const liveRes = await callControlApi(ldcaHome, "GET", apiPath);
    if (liveRes && liveRes.status === 200) {
      const body = liveRes.data as { entries?: MemoryEntry[] };
      if (Array.isArray(body?.entries)) {
        allEntries = body.entries;
        source = "daemon";
        if (allEntries[0]?.scope) resolvedScope = allEntries[0].scope;
      }
    } else if (liveRes && liveRes.status === 404) {
      return c.json({ error: "Workspace not found" }, 404);
    }

    if (!allEntries) {
      const db = openOfflineDb(ldcaHome);
      if (!db) {
        return c.json({
          scope: resolvedScope,
          scopeLabel,
          source: "offline",
          config: configPayload,
          metrics: computeMemoryMetrics([], memCfg.limits.maxEntriesPerScope),
          entries: [],
        });
      }
      try {
        const resolved = await resolveScopeOffline(db, rawScope);
        if (!resolved) return c.json({ error: "Workspace not found" }, 404);
        resolvedScope = resolved.scope;
        scopeLabel = resolved.label;
        const svc = buildLocalService(db, memCfg);
        allEntries = await svc.listForOperator(resolved.scope, { limit: 1000 });
      } catch (err) {
        return handleMemErr(c, err);
      } finally {
        db.close();
      }
    }

    const metrics = computeMemoryMetrics(allEntries, memCfg.limits.maxEntriesPerScope);
    const filtered = allEntries
      .filter((e) => {
        if (statusFilter && e.status !== statusFilter) return false;
        if (kindFilter && e.kind !== kindFilter) return false;
        if (q) {
          const hay = `${e.id}\n${e.title}\n${e.body}\n${e.tags.join(" ")}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .map((e) => ({
        ...e,
        bodyBytes: utf8Bytes(e.body),
      }));

    return c.json({
      scope: resolvedScope,
      scopeLabel,
      source,
      config: configPayload,
      metrics,
      entries: filtered,
    });
  });

  app.post("/api/memories", async (c) => {
    let body: {
      scope?: string;
      kind?: string;
      title?: string;
      body?: string;
      tags?: string[];
      importance?: number;
      supersedesId?: string;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const rawScope = (body.scope ?? "").trim();
    if (!rawScope) return c.json({ error: "Missing scope" }, 400);

    const payload = {
      kind: body.kind,
      title: body.title,
      body: body.body,
      tags: Array.isArray(body.tags) ? body.tags : [],
      ...(body.importance !== undefined ? { importance: Number(body.importance) } : {}),
      ...(body.supersedesId ? { supersedesId: body.supersedesId } : {}),
    };

    if (rawScope !== SHARED_MEMORY_SCOPE) {
      const live = await callControlApi(
        ldcaHome,
        "POST",
        `/workspaces/${encodeURIComponent(rawScope)}/memories`,
        payload
      );
      if (live) {
        return c.json(live.data, live.status as ContentfulStatusCode);
      }
    }

    const daemonCfg = await loadDaemonConfig(ldcaHome);
    const db = openOfflineDb(ldcaHome);
    if (!db) return c.json({ error: "Database not initialized yet" }, 404);
    try {
      const resolved = await resolveScopeOffline(db, rawScope);
      if (!resolved) return c.json({ error: "Workspace not found" }, 404);
      const svc = buildLocalService(db, daemonCfg.config.memory);
      const res = await svc.createForOperator(resolved.scope, payload);
      return c.json(res, res.deduplicated ? 200 : 201);
    } catch (err) {
      return handleMemErr(c, err);
    } finally {
      db.close();
    }
  });

  app.post("/api/memories/:memId/promote", async (c) => {
    const memId = c.req.param("memId");
    const body = (await c.req.json().catch(() => ({}))) as { scope?: string };
    const rawScope = (body.scope ?? "").trim();
    if (!rawScope || rawScope === SHARED_MEMORY_SCOPE) {
      return c.json({ error: "Workspace scope required to promote memory" }, 400);
    }
    const live = await callControlApi(
      ldcaHome,
      "POST",
      `/workspaces/${encodeURIComponent(rawScope)}/memories/${encodeURIComponent(memId)}/promote`
    );
    if (live) return c.json(live.data, live.status as ContentfulStatusCode);

    const daemonCfg = await loadDaemonConfig(ldcaHome);
    const db = openOfflineDb(ldcaHome);
    if (!db) return c.json({ error: "Database not initialized" }, 404);
    try {
      const resolved = await resolveScopeOffline(db, rawScope);
      if (!resolved) return c.json({ error: "Workspace not found" }, 404);
      const svc = buildLocalService(db, daemonCfg.config.memory);
      return c.json({ entry: await svc.promoteForOperator(resolved.scope, memId) });
    } catch (err) {
      return handleMemErr(c, err);
    } finally {
      db.close();
    }
  });

  app.post("/api/memories/:memId/archive", async (c) => {
    const memId = c.req.param("memId");
    const body = (await c.req.json().catch(() => ({}))) as { scope?: string };
    const rawScope = (body.scope ?? "").trim();
    if (!rawScope) return c.json({ error: "Missing scope" }, 400);
    if (rawScope !== SHARED_MEMORY_SCOPE) {
      const live = await callControlApi(
        ldcaHome,
        "POST",
        `/workspaces/${encodeURIComponent(rawScope)}/memories/${encodeURIComponent(memId)}/archive`
      );
      if (live) return c.json(live.data, live.status as ContentfulStatusCode);
    }

    const daemonCfg = await loadDaemonConfig(ldcaHome);
    const db = openOfflineDb(ldcaHome);
    if (!db) return c.json({ error: "Database not initialized" }, 404);
    try {
      const resolved = await resolveScopeOffline(db, rawScope);
      if (!resolved) return c.json({ error: "Workspace not found" }, 404);
      const svc = buildLocalService(db, daemonCfg.config.memory);
      return c.json({ entry: await svc.archiveForOperator(resolved.scope, memId) });
    } catch (err) {
      return handleMemErr(c, err);
    } finally {
      db.close();
    }
  });

  app.post("/api/memories/:memId/share", async (c) => {
    const memId = c.req.param("memId");
    const body = (await c.req.json().catch(() => ({}))) as { scope?: string };
    const rawScope = (body.scope ?? "").trim();
    if (!rawScope || rawScope === SHARED_MEMORY_SCOPE) {
      return c.json({ error: "Workspace scope required to share memory" }, 400);
    }
    const live = await callControlApi(
      ldcaHome,
      "POST",
      `/workspaces/${encodeURIComponent(rawScope)}/memories/${encodeURIComponent(memId)}/share`
    );
    if (live) return c.json(live.data, live.status as ContentfulStatusCode);

    const daemonCfg = await loadDaemonConfig(ldcaHome);
    const db = openOfflineDb(ldcaHome);
    if (!db) return c.json({ error: "Database not initialized" }, 404);
    try {
      const resolved = await resolveScopeOffline(db, rawScope);
      if (!resolved) return c.json({ error: "Workspace not found" }, 404);
      const svc = buildLocalService(db, daemonCfg.config.memory);
      const res = await svc.shareFromWorkspace(resolved.scope, memId);
      return c.json(res, res.deduplicated ? 200 : 201);
    } catch (err) {
      return handleMemErr(c, err);
    } finally {
      db.close();
    }
  });

  app.delete("/api/memories/:memId", async (c) => {
    const memId = c.req.param("memId");
    const rawScope = (c.req.query("scope") ?? "").trim();
    if (!rawScope) return c.json({ error: "Missing scope query param" }, 400);

    const apiPath =
      rawScope === SHARED_MEMORY_SCOPE
        ? `/memories/shared/${encodeURIComponent(memId)}`
        : `/workspaces/${encodeURIComponent(rawScope)}/memories/${encodeURIComponent(memId)}`;
    const live = await callControlApi(ldcaHome, "DELETE", apiPath);
    if (live) return c.json(live.data, live.status as ContentfulStatusCode);

    const daemonCfg = await loadDaemonConfig(ldcaHome);
    const db = openOfflineDb(ldcaHome);
    if (!db) return c.json({ error: "Database not initialized" }, 404);
    try {
      const resolved = await resolveScopeOffline(db, rawScope);
      if (!resolved) return c.json({ error: "Workspace not found" }, 404);
      const svc = buildLocalService(db, daemonCfg.config.memory);
      const ok = await svc.deleteForOperator(resolved.scope, memId);
      return ok ? c.json({ ok: true }) : c.json({ error: "Memory not found" }, 404);
    } catch (err) {
      return handleMemErr(c, err);
    } finally {
      db.close();
    }
  });
}
