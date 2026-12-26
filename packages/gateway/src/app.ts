import { Hono } from "hono";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { DEFAULT_WORKSPACE_ID } from "@ldca/contracts";
import {
  createCoreBrokerApp,
  createCoreControlApp,
  createCoreGatewayApp,
  createCoreHooksApp,
  type CoreGatewayOptions,
  type CoreTriggerEvaluator,
} from "./core.js";
import type { FactoryDatabase } from "./db.js";
import { constantTimeEqualStr } from "./signatures.js";

export type GatewayAppOptions = CoreGatewayOptions;

export function createControlApp(
  db: FactoryDatabase,
  options: GatewayAppOptions = {},
  workspaceId = DEFAULT_WORKSPACE_ID
): Hono {
  return createCoreControlApp(db.forWorkspace(workspaceId), options);
}

export function createHooksApp(
  db: FactoryDatabase,
  criteria: CoreTriggerEvaluator,
  workspaceId = DEFAULT_WORKSPACE_ID
): Hono {
  return createCoreHooksApp(db.forWorkspace(workspaceId), criteria);
}

export function createBrokerApp(
  db: FactoryDatabase,
  options: GatewayAppOptions = {},
  workspaceId = DEFAULT_WORKSPACE_ID
): Hono {
  return createCoreBrokerApp(db.forWorkspace(workspaceId), options);
}

export function createGatewayApp(
  db: FactoryDatabase,
  criteria: CoreTriggerEvaluator,
  options: GatewayAppOptions = {},
  workspaceId = DEFAULT_WORKSPACE_ID
): Hono {
  return createCoreGatewayApp(db.forWorkspace(workspaceId), criteria, options);
}

export interface DaemonControlAppParams {
  controlToken: string;
  getHealth: () => Record<string, unknown>;
  listWorkspaces: () => Promise<unknown[]>;
  getWorkspace?: (idOrSlug: string) => Promise<unknown | null>;
  setWorkspaceStatus?: (
    idOrSlug: string,
    status: "paused" | "active"
  ) => Promise<{ ok: true; body: unknown } | { ok: false; status: 404 | 409 | 400; error: string }>;
  trustWorkspace?: (
    idOrSlug: string
  ) => Promise<{ ok: true; body: unknown } | { ok: false; status: 404 | 409 | 400; error: string }>;
  reloadWorkspace?: (
    idOrSlug: string
  ) => Promise<{ ok: true; body: unknown } | { ok: false; status: 404 | 409 | 400; error: string }>;
  detachWorkspace?: (
    idOrSlug: string,
    opts: { cancelRunning?: boolean; purge?: boolean }
  ) => Promise<{ ok: true; body: unknown } | { ok: false; status: 404 | 409 | 400; error: string }>;
  listTasks?: (opts: { workspaceId?: string; limit?: number }) => Promise<unknown[]>;
  getTask?: (workspaceId: string | undefined, taskId: string) => Promise<unknown | null>;
  enqueueTask?: (
    idOrSlug: string,
    body: Record<string, unknown>
  ) => Promise<{ ok: true; status: 201 | 202; body: unknown } | { ok: false; status: 400 | 404 | 409; error: string }>;
  approveTask?: (
    workspaceId: string | undefined,
    taskId: string
  ) => Promise<{ ok: true; body: unknown } | { ok: false; status: 404 | 409; error: string }>;
  cancelTask?: (
    workspaceId: string | undefined,
    taskId: string
  ) => Promise<{ ok: true; body: unknown } | { ok: false; status: 404 | 409; error: string }>;
  reloadAll: () => Promise<void>;
  requestShutdown: () => void;
}

export function createDaemonControlApp(params: DaemonControlAppParams): Hono {
  const app = new Hono();
  const checkAuth = (origin: string | undefined, auth: string | undefined) => {
    if (origin) return { ok: false as const, status: 403 as const, error: "Origin rejected" };
    const provided = auth?.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : "";
    if (!provided || !constantTimeEqualStr(provided, params.controlToken)) {
      return { ok: false as const, status: 401 as const, error: "Unauthorized" };
    }
    return { ok: true as const };
  };

  app.get("/health", (c) => c.json(params.getHealth()));

  app.get("/workspaces", async (c) => {
    const auth = checkAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    return c.json({ workspaces: await params.listWorkspaces() });
  });

  app.get("/workspaces/:id", async (c) => {
    const auth = checkAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    if (!params.getWorkspace) return c.json({ error: "Not supported" }, 501);
    const ws = await params.getWorkspace(c.req.param("id"));
    if (!ws) return c.json({ error: "Workspace not found" }, 404);
    return c.json(ws);
  });

  app.post("/workspaces/:id/pause", async (c) => {
    const auth = checkAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    if (!params.setWorkspaceStatus) return c.json({ error: "Not supported" }, 501);
    const res = await params.setWorkspaceStatus(c.req.param("id"), "paused");
    return res.ok ? c.json(res.body) : c.json({ error: res.error }, res.status);
  });

  app.post("/workspaces/:id/resume", async (c) => {
    const auth = checkAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    if (!params.setWorkspaceStatus) return c.json({ error: "Not supported" }, 501);
    const res = await params.setWorkspaceStatus(c.req.param("id"), "active");
    return res.ok ? c.json(res.body) : c.json({ error: res.error }, res.status);
  });

  app.post("/workspaces/:id/trust", async (c) => {
    const auth = checkAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    if (!params.trustWorkspace) return c.json({ error: "Not supported" }, 501);
    const res = await params.trustWorkspace(c.req.param("id"));
    return res.ok ? c.json(res.body) : c.json({ error: res.error }, res.status);
  });

  app.post("/workspaces/:id/reload", async (c) => {
    const auth = checkAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    if (!params.reloadWorkspace) return c.json({ error: "Not supported" }, 501);
    const res = await params.reloadWorkspace(c.req.param("id"));
    return res.ok ? c.json(res.body) : c.json({ error: res.error }, res.status);
  });

  app.post("/workspaces/:id/detach", async (c) => {
    const auth = checkAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    if (!params.detachWorkspace) return c.json({ error: "Not supported" }, 501);
    let body: { cancelRunning?: boolean; purge?: boolean } = {};
    try {
      body = (await c.req.json()) as { cancelRunning?: boolean; purge?: boolean };
    } catch {
      body = {};
    }
    const res = await params.detachWorkspace(c.req.param("id"), {
      cancelRunning: Boolean(body.cancelRunning),
      purge: Boolean(body.purge),
    });
    return res.ok ? c.json(res.body) : c.json({ error: res.error }, res.status);
  });

  app.get("/workspaces/:id/tasks", async (c) => {
    const auth = checkAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    if (!params.listTasks) return c.json({ error: "Not supported" }, 501);
    const limitRaw = Number(c.req.query("limit") ?? 100);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, Math.round(limitRaw)), 500) : 100;
    return c.json({ tasks: await params.listTasks({ workspaceId: c.req.param("id"), limit }) });
  });

  app.post("/workspaces/:id/tasks", async (c) => {
    const auth = checkAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    if (!params.enqueueTask) return c.json({ error: "Not supported" }, 501);
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return c.json({ error: "Task payload must be a JSON object" }, 400);
    }
    const res = await params.enqueueTask(c.req.param("id"), body as Record<string, unknown>);
    return res.ok ? c.json(res.body, res.status) : c.json({ error: res.error }, res.status);
  });

  app.get("/tasks", async (c) => {
    const auth = checkAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    if (!params.listTasks) return c.json({ error: "Not supported" }, 501);
    const limitRaw = Number(c.req.query("limit") ?? 100);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, Math.round(limitRaw)), 500) : 100;
    const wsFilter = c.req.query("workspaceId") || undefined;
    return c.json({ tasks: await params.listTasks({ workspaceId: wsFilter, limit }) });
  });

  app.get("/tasks/:id", async (c) => {
    const auth = checkAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    if (!params.getTask) return c.json({ error: "Not supported" }, 501);
    const detail = await params.getTask(c.req.query("workspaceId") || undefined, c.req.param("id"));
    if (!detail) return c.json({ error: "Task not found" }, 404);
    return c.json(detail);
  });

  app.post("/tasks/:id/approve", async (c) => {
    const auth = checkAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    if (!params.approveTask) return c.json({ error: "Not supported" }, 501);
    const res = await params.approveTask(c.req.query("workspaceId") || undefined, c.req.param("id"));
    return res.ok ? c.json(res.body) : c.json({ error: res.error }, res.status);
  });

  app.post("/tasks/:id/cancel", async (c) => {
    const auth = checkAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    if (!params.cancelTask) return c.json({ error: "Not supported" }, 501);
    const res = await params.cancelTask(c.req.query("workspaceId") || undefined, c.req.param("id"));
    return res.ok ? c.json(res.body) : c.json({ error: res.error }, res.status);
  });

  app.post("/daemon/reload", async (c) => {
    const auth = checkAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    await params.reloadAll();
    return c.json({ ok: true });
  });

  app.post("/daemon/shutdown", (c) => {
    const auth = checkAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    params.requestShutdown();
    return c.json({ ok: true, status: "stopping" }, 202);
  });

  return app;
}

export async function startGatewayServer(
  app: Hono,
  host: string,
  port: number
): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = serve({ fetch: app.fetch, hostname: host, port }, (info: AddressInfo) => {
      resolve({
        port: info.port,
        close: () =>
          new Promise<void>((res, rej) =>
            server.close((err) => (err ? rej(err) : res()))
          ),
      });
    });
  });
}
