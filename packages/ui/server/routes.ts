import { existsSync } from "node:fs";
import type { Hono } from "hono";
import type { WorkspaceCapabilitySet, WorkspaceRecord } from "@ldca/contracts";
import { isCapabilitySubset, loadAndResolveWorkspaceConfig } from "@ldca/triggers";
import {
  callControlApi,
  loadSafeDaemonConfig,
  openOfflineDb,
  probeContainerRuntimeCached,
  probeDaemonStatus,
  startDaemonProcess,
} from "./daemon-client.js";
import { listDirectories, pickFolderNative } from "./folder-picker.js";
import { mountLaunchRoutes } from "./launch-routes.js";
import { mountMemoryUiRoutes } from "./memory-routes.js";
import { mountRunsAndSettingsRoutes } from "./runs-routes.js";
import { mountWizardRoutes } from "./wizard-routes.js";

export interface UiRouteContext {
  ldcaHome: string;
  repoRoot: string;
  csrfToken: string;
  allowNativePicker: boolean;
  hooksBaseUrlOverride?: string;
}

interface WorkspaceSummary extends WorkspaceRecord {
  approvedCaps: WorkspaceCapabilitySet | null;
  counts: { queued: number; running: number; awaitingReview: number; total: number };
}

function safeParseCaps(raw: string): WorkspaceCapabilitySet | null {
  try {
    return JSON.parse(raw) as WorkspaceCapabilitySet;
  } catch {
    return null;
  }
}

async function listOfflineWorkspaces(ldcaHome: string): Promise<WorkspaceSummary[]> {
  const db = openOfflineDb(ldcaHome);
  if (!db) return [];
  try {
    const list = await db.registry.listWorkspaces();
    const out: WorkspaceSummary[] = [];
    for (const ws of list) {
      const tasks = await db.forWorkspace(ws.id).listTasks({ limit: 500 });
      let queued = 0;
      let running = 0;
      let awaitingReview = 0;
      for (const t of tasks) {
        if (t.state === "queued") queued++;
        else if (t.state === "provisioning" || t.state === "running" || t.state === "verifying") running++;
        else if (t.state === "awaiting_review") awaitingReview++;
      }
      out.push({
        ...ws,
        approvedCaps: safeParseCaps(ws.approvedCapsJson),
        counts: { queued, running, awaitingReview, total: tasks.length },
      });
    }
    return out;
  } finally {
    db.close();
  }
}

async function resolveOfflineWorkspace(ldcaHome: string, idOrSlug: string) {
  const db = openOfflineDb(ldcaHome);
  if (!db) return null;
  try {
    const ws =
      (await db.registry.getWorkspace(idOrSlug)) ??
      (await db.registry.getWorkspaceBySlug(idOrSlug));
    return ws;
  } finally {
    db.close();
  }
}

export function mountUiRoutes(app: Hono, ctx: UiRouteContext) {
  app.get("/api/session", (c) =>
    c.json({
      csrfToken: ctx.csrfToken,
      ldcaHome: ctx.ldcaHome,
      platform: process.platform,
    })
  );

  app.get("/api/daemon", async (c) => {
    const status = await probeDaemonStatus(ctx.ldcaHome);
    const runtimePref = status.runtime === "docker" ? "docker" : "podman";
    const runtimeProbe = await probeContainerRuntimeCached(runtimePref);
    return c.json({ daemon: status, runtimeProbe });
  });

  app.post("/api/daemon/start", async (c) => {
    const res = await startDaemonProcess(ctx.repoRoot, ctx.ldcaHome);
    if (res.error) return c.json(res, 500);
    return c.json(res);
  });

  app.post("/api/daemon/stop", async (c) => {
    const status = await probeDaemonStatus(ctx.ldcaHome);
    if (!status.running) {
      return c.json({ ok: true, alreadyStopped: true, daemon: status });
    }
    const apiRes = await callControlApi(ctx.ldcaHome, "POST", "/daemon/shutdown");
    if (!apiRes?.ok) {
      return c.json(
        { error: "Failed to request daemon shutdown", status: apiRes?.status ?? 0 },
        502
      );
    }
    const deadline = Date.now() + 6_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
      const next = await probeDaemonStatus(ctx.ldcaHome);
      if (!next.running) {
        return c.json({ ok: true, daemon: next });
      }
    }
    return c.json({ ok: true, daemon: await probeDaemonStatus(ctx.ldcaHome) });
  });

  app.post("/api/daemon/reload", async (c) => {
    const apiRes = await callControlApi(ctx.ldcaHome, "POST", "/daemon/reload");
    if (apiRes) {
      return apiRes.ok ? c.json({ ok: true, data: apiRes.data }) : c.json(apiRes.data ?? { error: "Reload failed" }, 502);
    }
    return c.json({ error: "Daemon is not running" }, 409);
  });

  app.get("/api/workspaces", async (c) => {
    const apiRes = await callControlApi(ctx.ldcaHome, "GET", "/workspaces");
    if (apiRes?.ok && apiRes.data && typeof apiRes.data === "object") {
      return c.json({
        source: "daemon",
        workspaces: (apiRes.data as { workspaces?: unknown[] }).workspaces ?? [],
      });
    }
    return c.json({
      source: "offline",
      workspaces: await listOfflineWorkspaces(ctx.ldcaHome),
    });
  });

  app.get("/api/workspaces/:id/trust-diff", async (c) => {
    const id = c.req.param("id");
    const ws = await resolveOfflineWorkspace(ctx.ldcaHome, id);
    if (!ws) return c.json({ error: "Workspace not found" }, 404);
    const approved = safeParseCaps(ws.approvedCapsJson);
    if (!ws.inputDir || !existsSync(ws.inputDir)) {
      return c.json({ approved, proposed: null, expansions: [], error: `Input directory unavailable: ${ws.inputDir}` });
    }
    const { daemon, error } = await loadSafeDaemonConfig(ctx.ldcaHome);
    if (!daemon) {
      return c.json({ approved, proposed: null, expansions: [], error: error ?? "Daemon config invalid" }, 500);
    }
    try {
      const loaded = await loadAndResolveWorkspaceConfig({
        daemon,
        inputDir: ws.inputDir,
        workspaceId: ws.id,
      });
      const check = approved
        ? isCapabilitySubset(loaded.capabilities, approved)
        : { ok: false, expansions: ["No previously approved capabilities"] };
      return c.json({
        workspaceId: ws.id,
        slug: ws.slug,
        approved,
        proposed: loaded.capabilities,
        isSubset: check.ok,
        expansions: check.expansions,
        error: null,
      });
    } catch (err) {
      return c.json({
        workspaceId: ws.id,
        slug: ws.slug,
        approved,
        proposed: null,
        isSubset: false,
        expansions: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post("/api/workspaces/:id/pause", async (c) => {
    const id = c.req.param("id");
    const apiRes = await callControlApi(ctx.ldcaHome, "POST", `/workspaces/${encodeURIComponent(id)}/pause`);
    if (apiRes) return c.json(apiRes.data ?? {}, apiRes.status as 200 | 400 | 404 | 409);

    const db = openOfflineDb(ctx.ldcaHome);
    if (!db) return c.json({ error: "Workspace registry not initialized" }, 404);
    try {
      const ws = (await db.registry.getWorkspace(id)) ?? (await db.registry.getWorkspaceBySlug(id));
      if (!ws) return c.json({ error: "Workspace not found" }, 404);
      const updated: WorkspaceRecord = { ...ws, status: "paused", statusDetail: null };
      await db.registry.upsertWorkspace(updated);
      return c.json({ workspace: updated });
    } finally {
      db.close();
    }
  });

  app.post("/api/workspaces/:id/resume", async (c) => {
    const id = c.req.param("id");
    const apiRes = await callControlApi(ctx.ldcaHome, "POST", `/workspaces/${encodeURIComponent(id)}/resume`);
    if (apiRes) return c.json(apiRes.data ?? {}, apiRes.status as 200 | 400 | 404 | 409);

    const db = openOfflineDb(ctx.ldcaHome);
    if (!db) return c.json({ error: "Workspace registry not initialized" }, 404);
    try {
      const ws = (await db.registry.getWorkspace(id)) ?? (await db.registry.getWorkspaceBySlug(id));
      if (!ws) return c.json({ error: "Workspace not found" }, 404);
      const updated: WorkspaceRecord = { ...ws, status: "active", statusDetail: null };
      await db.registry.upsertWorkspace(updated);
      return c.json({ workspace: updated });
    } finally {
      db.close();
    }
  });

  app.post("/api/workspaces/:id/trust", async (c) => {
    const id = c.req.param("id");
    const apiRes = await callControlApi(ctx.ldcaHome, "POST", `/workspaces/${encodeURIComponent(id)}/trust`);
    if (apiRes) return c.json(apiRes.data ?? {}, apiRes.status as 200 | 400 | 404 | 409);

    const { daemon, error } = await loadSafeDaemonConfig(ctx.ldcaHome);
    if (!daemon) return c.json({ error: error ?? "Failed to load daemon config" }, 500);
    const db = openOfflineDb(ctx.ldcaHome);
    if (!db) return c.json({ error: "Workspace registry not initialized" }, 404);
    try {
      const ws = (await db.registry.getWorkspace(id)) ?? (await db.registry.getWorkspaceBySlug(id));
      if (!ws) return c.json({ error: "Workspace not found" }, 404);
      const loaded = await loadAndResolveWorkspaceConfig({ daemon, inputDir: ws.inputDir, workspaceId: ws.id });
      await db.forWorkspace(ws.id).saveConfigSnapshot(loaded.configHash, JSON.stringify(loaded));
      const updated: WorkspaceRecord = {
        ...ws,
        configPath: loaded.configPath,
        activeConfigHash: loaded.configHash,
        approvedCapsJson: JSON.stringify(loaded.capabilities),
        status: "active",
        statusDetail: null,
      };
      await db.registry.upsertWorkspace(updated);
      return c.json({ workspace: updated });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    } finally {
      db.close();
    }
  });

  app.post("/api/workspaces/:id/reload", async (c) => {
    const id = c.req.param("id");
    const apiRes = await callControlApi(ctx.ldcaHome, "POST", `/workspaces/${encodeURIComponent(id)}/reload`);
    if (apiRes) return c.json(apiRes.data ?? {}, apiRes.status as 200 | 400 | 404 | 409);

    const { daemon, error } = await loadSafeDaemonConfig(ctx.ldcaHome);
    if (!daemon) return c.json({ error: error ?? "Failed to load daemon config" }, 500);
    const db = openOfflineDb(ctx.ldcaHome);
    if (!db) return c.json({ error: "Workspace registry not initialized" }, 404);
    try {
      const ws = (await db.registry.getWorkspace(id)) ?? (await db.registry.getWorkspaceBySlug(id));
      if (!ws) return c.json({ error: "Workspace not found" }, 404);
      if (!existsSync(ws.inputDir)) {
        const updated: WorkspaceRecord = { ...ws, status: "unavailable", statusDetail: `Input directory unavailable: ${ws.inputDir}` };
        await db.registry.upsertWorkspace(updated);
        return c.json({ workspace: updated, status: "unavailable", error: updated.statusDetail });
      }
      const loaded = await loadAndResolveWorkspaceConfig({ daemon, inputDir: ws.inputDir, workspaceId: ws.id });
      const approved = safeParseCaps(ws.approvedCapsJson);
      if (approved) {
        const check = isCapabilitySubset(loaded.capabilities, approved);
        if (!check.ok) {
          const updated: WorkspaceRecord = {
            ...ws,
            status: "pending_trust",
            statusDetail: `Capability expansion requires trust: ${check.expansions.join(", ")}`,
          };
          await db.registry.upsertWorkspace(updated);
          return c.json({ workspace: updated, status: "pending_trust", expansions: check.expansions });
        }
      }
      await db.forWorkspace(ws.id).saveConfigSnapshot(loaded.configHash, JSON.stringify(loaded));
      const updated: WorkspaceRecord = {
        ...ws,
        configPath: loaded.configPath,
        activeConfigHash: loaded.configHash,
        status: ws.status === "paused" ? "paused" : "active",
        statusDetail: null,
      };
      await db.registry.upsertWorkspace(updated);
      return c.json({ workspace: updated, status: "reloaded" });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    } finally {
      db.close();
    }
  });

  app.post("/api/workspaces/:id/detach", async (c) => {
    const id = c.req.param("id");
    let body: { cancelRunning?: boolean; purge?: boolean } = {};
    try {
      body = (await c.req.json()) as { cancelRunning?: boolean; purge?: boolean };
    } catch {
      body = {};
    }
    const apiRes = await callControlApi(ctx.ldcaHome, "POST", `/workspaces/${encodeURIComponent(id)}/detach`, body);
    if (apiRes) return c.json(apiRes.data ?? {}, apiRes.status as 200 | 400 | 404 | 409);

    const db = openOfflineDb(ctx.ldcaHome);
    if (!db) return c.json({ error: "Workspace registry not initialized" }, 404);
    try {
      const ws = (await db.registry.getWorkspace(id)) ?? (await db.registry.getWorkspaceBySlug(id));
      if (!ws) return c.json({ error: "Workspace not found" }, 404);
      if (body.cancelRunning) {
        const store = db.forWorkspace(ws.id);
        const tasks = await store.listTasks({ limit: 500 });
        for (const t of tasks) {
          if (["queued", "provisioning", "running", "verifying", "awaiting_review"].includes(t.state)) {
            await store.requestCancel(t.id, { message: "Cancelled during workspace detach" });
          }
        }
      }
      if (body.purge) {
        await db.registry.deleteWorkspace(ws.id);
        return c.json({ workspace: ws, purged: true });
      }
      const updated: WorkspaceRecord = {
        ...ws,
        status: "detaching",
        statusDetail: "Detached by operator (user files untouched)",
      };
      await db.registry.upsertWorkspace(updated);
      return c.json({ workspace: updated, purged: false });
    } finally {
      db.close();
    }
  });

  app.get("/api/tasks", async (c) => {
    const wsId = c.req.query("workspaceId") || undefined;
    const qp = wsId ? `?workspaceId=${encodeURIComponent(wsId)}&limit=50` : "?limit=50";
    const apiRes = await callControlApi(ctx.ldcaHome, "GET", `/tasks${qp}`);
    if (apiRes?.ok && apiRes.data && typeof apiRes.data === "object") {
      return c.json(apiRes.data);
    }
    const db = openOfflineDb(ctx.ldcaHome);
    if (!db) return c.json({ tasks: [] });
    try {
      const allWs = await db.registry.listWorkspaces();
      const targetWs = wsId ? allWs.filter((w) => w.id === wsId || w.slug === wsId) : allWs;
      const combined: Array<Record<string, unknown>> = [];
      for (const w of targetWs) {
        const rows = await db.forWorkspace(w.id).listTasks({ limit: 50 });
        for (const r of rows) {
          const openQ =
            r.state === "waiting_for_response"
              ? db.questions.getOpenQuestionForTask(w.id, r.id)
              : null;
          combined.push({
            ...r,
            workspaceSlug: w.slug,
            ...(openQ ? { openQuestion: openQ } : {}),
          });
        }
      }
      combined.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
      return c.json({ tasks: combined.slice(0, 50) });
    } finally {
      db.close();
    }
  });

  app.post("/api/system/pick-folder", async (c) => {
    if (!ctx.allowNativePicker) {
      return c.json({ ok: false, reason: "unavailable", error: "Native picker disabled" });
    }
    const result = await pickFolderNative();
    return c.json(result);
  });

  app.get("/api/system/list-dirs", (c) => {
    const target = c.req.query("path") ?? "";
    try {
      return c.json(listDirectories(target));
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  mountWizardRoutes(app, ctx.ldcaHome);
  mountLaunchRoutes(app, ctx.ldcaHome, { hooksBaseUrlOverride: ctx.hooksBaseUrlOverride });
  mountRunsAndSettingsRoutes(app, ctx.ldcaHome);
  mountMemoryUiRoutes(app, ctx.ldcaHome);
}
