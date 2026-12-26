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

export function createDaemonControlApp(params: {
  controlToken: string;
  getHealth: () => Record<string, unknown>;
  listWorkspaces: () => Promise<unknown[]>;
  reloadAll: () => Promise<void>;
  requestShutdown: () => void;
}): Hono {
  const app = new Hono();
  const checkAuth = (origin: string | undefined, auth: string | undefined) => {
    if (origin) return { ok: false as const, status: 403 as const, error: "Origin rejected" };
    if (auth !== `Bearer ${params.controlToken}`) {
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
