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
