import { Hono } from "hono";
import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import {
  AgentEventSchema,
  ArtifactUploadSchema,
  RawTriggerEventSchema,
  sanitizeArtifactFilename,
  type McpServerConfig,
  type ResolvedAgentProfile,
  type ResolvedFactoryConfig,
  type TaskEnvelope,
} from "@ldca/contracts";
import {
  getAgentMcps,
  redactFactoryConfig,
  resolveAgentProfile,
  type CriteriaEngine,
} from "@ldca/triggers";
import type { AuthSessionManager } from "./auth.js";
import type { FactoryDatabase } from "./db.js";

export interface GatewayAppOptions {
  config?: ResolvedFactoryConfig;
  authManager?: AuthSessionManager;
  buildCliCommand?: (task: TaskEnvelope, profile: ResolvedAgentProfile) => string[];
}

function serializeMcpDescriptor(
  mcp: McpServerConfig,
  authManager?: AuthSessionManager
) {
  const authStatus = authManager?.getStatus(mcp);
  return {
    name: mcp.name,
    mode: mcp.mode,
    transport: mcp.transport,
    ...(mcp.mode === "gateway"
      ? { gatewayPath: `/broker/mcp/${encodeURIComponent(mcp.name)}` }
      : {}),
    ...(mcp.mode === "direct" && mcp.url ? { url: mcp.url } : {}),
    ...(mcp.mode === "direct" && mcp.command
      ? { command: mcp.command, args: mcp.args, ...(mcp.cwd ? { cwd: mcp.cwd } : {}) }
      : {}),
    allowedTools: mcp.allowedTools,
    auth: {
      strategy: mcp.auth.strategy,
      status: authStatus?.status ?? (mcp.auth.strategy === "none" ? "none" : "missing"),
      expiresAt: authStatus?.expiresAt ?? null,
    },
  };
}

/**
 * Hono Gateway API — runs identically on Node.js locally (via `@hono/node-server`)
 * and natively on Cloudflare Workers (`export default app`) with zero route rewrites.
 */
export function createGatewayApp(
  db: FactoryDatabase,
  criteria: Pick<CriteriaEngine, "evaluate">,
  options: GatewayAppOptions = {}
): Hono {
  const app = new Hono();
  const { config, authManager, buildCliCommand } = options;

  app.get("/health", (c) =>
    c.json({ ok: true, service: "ldca-gateway", runtime: "hono" })
  );

  // --- Config & Auth inspection (secrets redacted) ---
  app.get("/config", (c) => {
    if (!config) return c.json({ error: "Factory config not attached" }, 404);
    return c.json(redactFactoryConfig(config));
  });

  app.get("/auth/status", (c) => {
    if (!config || !authManager) return c.json({ sessions: [] });
    return c.json({ sessions: authManager.getAllStatuses(config.mcps) });
  });

  // --- Control-plane endpoints ---
  app.get("/tasks", (c) => c.json({ tasks: db.listTasks() }));

  app.get("/tasks/:id", (c) => {
    const task = db.getTask(c.req.param("id"));
    if (!task) return c.json({ error: "Task not found" }, 404);
    return c.json({ task, events: db.listEvents(task.id) });
  });

  app.post("/tasks/:id/approve", (c) => {
    const task = db.getTask(c.req.param("id"));
    if (!task) return c.json({ error: "Task not found" }, 404);
    if (task.state !== "awaiting_review") {
      return c.json({ error: `Task state is "${task.state}", not awaiting_review` }, 409);
    }
    db.setTaskState(task.id, "completed", "Approved by operator");
    return c.json({ task: db.getTask(task.id) });
  });

  app.post("/tasks/:id/cancel", (c) => {
    const task = db.getTask(c.req.param("id"));
    if (!task) return c.json({ error: "Task not found" }, 404);
    db.revokeTaskTokens(task.id);
    db.setTaskState(task.id, "cancelled", "Cancelled by operator");
    return c.json({ task: db.getTask(task.id) });
  });

  // --- Listener / Webhook intake ---
  app.post("/hooks/:source", async (c) => {
    const body = (await c.req.json()) as Record<string, unknown>;
    const rawEvent = RawTriggerEventSchema.parse({
      id: `hook_${Date.now().toString(36)}`,
      source: `webhook:${c.req.param("source")}`,
      receivedAt: new Date().toISOString(),
      payload: body,
    });
    const evaluation = criteria.evaluate(rawEvent);
    if (!evaluation.matched || !evaluation.envelope) {
      return c.json({ accepted: false, reason: evaluation.reason }, 202);
    }
    const task = db.enqueueTask(evaluation.envelope);
    return c.json({ accepted: true, ruleId: evaluation.ruleId, task }, 201);
  });

  // --- Container-facing Broker & Egress Proxy (ephemeral task token required) ---
  function authTask(authHeader: string | undefined): string | null {
    if (!authHeader?.startsWith("Bearer ")) return null;
    const token = authHeader.slice("Bearer ".length).trim();
    return db.verifyTaskToken(token);
  }

  app.get("/broker/context", (c) => {
    const taskId = authTask(c.req.header("authorization"));
    if (!taskId) return c.json({ error: "Unauthorized task token" }, 401);
    const task = db.getTask(taskId);
    if (!task) return c.json({ error: "Task not found" }, 404);

    let profile: ResolvedAgentProfile | undefined;
    try {
      profile = resolveAgentProfile(config, task.envelope.agent);
    } catch {
      profile = undefined;
    }
    const mcps = profile ? getAgentMcps(config, profile) : [];
    const cliCommand =
      profile && buildCliCommand ? buildCliCommand(task.envelope, profile) : undefined;

    return c.json({
      id: task.envelope.id,
      title: task.envelope.title,
      prompt: task.envelope.prompt,
      agent: task.envelope.agent,
      ...(profile
        ? {
            agentProfile: profile.name,
            agentConfig: {
              adapter: profile.adapter,
              ...(profile.model !== undefined ? { model: profile.model } : {}),
              ...(profile.thinkingEffort !== undefined
                ? { thinkingEffort: profile.thinkingEffort }
                : {}),
              ...(profile.temperature !== undefined ? { temperature: profile.temperature } : {}),
              ...(profile.maxTokens !== undefined ? { maxTokens: profile.maxTokens } : {}),
              ...(profile.maxTurns !== undefined ? { maxTurns: profile.maxTurns } : {}),
              ...(profile.systemPrompt !== undefined ? { systemPrompt: profile.systemPrompt } : {}),
              extraArgs: profile.extraArgs,
              env: profile.env,
            },
            guardrails: profile.guardrails.map((g) => ({ name: g.name, path: g.path, content: g.content })),
            skills: profile.skills.map((s) => ({ name: s.name, path: s.path, content: s.content })),
          }
        : { guardrails: [], skills: [] }),
      ...(cliCommand ? { cliCommand } : {}),
      mcps: mcps.map((m) => serializeMcpDescriptor(m, authManager)),
      verify: task.envelope.verify,
      egressAllowlist: task.envelope.sandbox.egressAllowlist,
    });
  });

  app.get("/broker/mcps", (c) => {
    const taskId = authTask(c.req.header("authorization"));
    if (!taskId) return c.json({ error: "Unauthorized task token" }, 401);
    const task = db.getTask(taskId);
    if (!task) return c.json({ error: "Task not found" }, 404);
    const profile = resolveAgentProfile(config, task.envelope.agent);
    const mcps = getAgentMcps(config, profile);
    return c.json({ mcps: mcps.map((m) => serializeMcpDescriptor(m, authManager)) });
  });

  /**
   * Gateway MCP JSON-RPC proxy — injects the single cached host auth session
   * (kept until expiry/refresh) so containers never receive upstream MCP secrets.
   */
  app.post("/broker/mcp/:name", async (c) => {
    const taskId = authTask(c.req.header("authorization"));
    if (!taskId) return c.json({ error: "Unauthorized task token" }, 401);
    const task = db.getTask(taskId);
    if (!task) return c.json({ error: "Task not found" }, 404);

    const mcpName = c.req.param("name");
    const profile = resolveAgentProfile(config, task.envelope.agent);
    const mcp = getAgentMcps(config, profile).find((m) => m.name === mcpName);
    if (!mcp) return c.json({ error: `MCP "${mcpName}" not found or not allowed for this agent` }, 404);
    if (mcp.mode !== "gateway") {
      return c.json({ error: `MCP "${mcpName}" is configured as mode="${mcp.mode}", not gateway` }, 400);
    }
    if (mcp.transport !== "http" || !mcp.url) {
      return c.json(
        {
          error: `Gateway HTTP proxy only supports transport="http" (got "${mcp.transport}").`,
          mcp: mcpName,
        },
        501
      );
    }

    const rawBody = await c.req.text();
    let rpcMethod = "unknown";
    let calledTool: string | undefined;
    try {
      const parsed = JSON.parse(rawBody) as { method?: unknown; params?: { name?: unknown } };
      if (typeof parsed.method === "string") rpcMethod = parsed.method;
      if (rpcMethod === "tools/call" && typeof parsed.params?.name === "string") {
        calledTool = parsed.params.name;
      }
    } catch {
      return c.json({ error: "MCP gateway payload must be valid JSON-RPC" }, 400);
    }

    if (calledTool && mcp.allowedTools.length > 0 && !mcp.allowedTools.includes(calledTool)) {
      db.appendEvent({
        ts: new Date().toISOString(),
        taskId,
        source: "mcp",
        kind: "egress_block",
        message: `Blocked MCP tool "${calledTool}" on "${mcp.name}" (not in allowedTools)`,
        data: { mcp: mcp.name, tool: calledTool },
      });
      return c.json({ error: `Tool "${calledTool}" is not allowed on MCP "${mcp.name}"` }, 403);
    }

    const upstreamHeaders: Record<string, string> = {
      "content-type": "application/json",
      ...mcp.headers,
    };

    let usedCache = false;
    if (mcp.auth.strategy !== "none") {
      if (!authManager) {
        return c.json({ error: "Auth manager not configured on gateway" }, 500);
      }
      const tokenRes = await authManager.getValidToken(mcp);
      if (!tokenRes || !tokenRes.ok) {
        db.appendEvent({
          ts: new Date().toISOString(),
          taskId,
          source: "mcp",
          kind: "error",
          message: tokenRes?.message ?? `Auth missing for MCP "${mcp.name}"`,
          data: { mcp: mcp.name, error: tokenRes?.error ?? "auth_required" },
        });
        return c.json(
          {
            error: tokenRes?.error ?? "auth_required",
            mcp: mcp.name,
            message: tokenRes?.message,
            hint: tokenRes?.loginHint,
          },
          401
        );
      }
      usedCache = tokenRes.source === "cache";
      const hdr = authManager.buildAuthHeader(mcp, tokenRes.token);
      upstreamHeaders[hdr.name] = hdr.value;
    }

    const upstreamRes = await fetch(mcp.url, {
      method: "POST",
      headers: upstreamHeaders,
      body: rawBody,
    });

    // If upstream rejects a cached token, clear it once so the next auth prompt refreshes cleanly.
    if (upstreamRes.status === 401 && usedCache && authManager) {
      authManager.clearToken(mcp.name);
    }

    db.appendEvent({
      ts: new Date().toISOString(),
      taskId,
      source: "mcp",
      kind: "mcp_call",
      message: `MCP ${mcp.name} ${rpcMethod}${calledTool ? `:${calledTool}` : ""} -> ${upstreamRes.status}`,
      data: {
        mcp: mcp.name,
        method: rpcMethod,
        ...(calledTool ? { tool: calledTool } : {}),
        status: upstreamRes.status,
      },
    });

    const respText = await upstreamRes.text();
    return new Response(respText, {
      status: upstreamRes.status,
      headers: {
        "content-type": upstreamRes.headers.get("content-type") ?? "application/json",
      },
    });
  });

  app.post("/broker/events", async (c) => {
    const taskId = authTask(c.req.header("authorization"));
    if (!taskId) return c.json({ error: "Unauthorized task token" }, 401);
    const raw = await c.req.json();
    const ev = AgentEventSchema.parse({
      ...raw,
      taskId, // force server-side identity — container cannot spoof another task
      ts: raw.ts ?? new Date().toISOString(),
    });
    db.appendEvent(ev);
    return c.json({ ok: true });
  });

  app.post("/broker/artifact", async (c) => {
    const taskId = authTask(c.req.header("authorization"));
    if (!taskId) return c.json({ error: "Unauthorized task token" }, 401);
    const upload = ArtifactUploadSchema.parse(await c.req.json());
    const safeName = sanitizeArtifactFilename(upload.filename);
    const stored = db.stageArtifact({
      taskId,
      filename: safeName,
      contentType: upload.contentType,
      contentBase64: upload.contentBase64,
    });
    db.appendEvent({
      ts: new Date().toISOString(),
      taskId,
      source: "gateway",
      kind: "artifact",
      message: `Staged artifact ${safeName} (${stored.bytes} bytes)`,
      data: { filename: safeName, sha256: stored.sha256, bytes: stored.bytes },
    });
    return c.json({ ok: true, filename: safeName, ...stored });
  });

  /**
   * Egress policy gate — mirrors Cloudflare Dynamic Workers `globalOutbound: HttpGateway`.
   * Checks destination hostname against the task's allowlist and logs every attempt.
   */
  app.post("/broker/egress-check", async (c) => {
    const taskId = authTask(c.req.header("authorization"));
    if (!taskId) return c.json({ error: "Unauthorized task token" }, 401);
    const task = db.getTask(taskId);
    if (!task) return c.json({ error: "Task not found" }, 404);
    const { url } = (await c.req.json()) as { url: string };
    let hostname = "";
    try {
      hostname = new URL(url).hostname;
    } catch {
      return c.json({ allowed: false, reason: "Invalid URL" }, 400);
    }
    const allowed = task.envelope.sandbox.egressAllowlist.includes(hostname);
    db.appendEvent({
      ts: new Date().toISOString(),
      taskId,
      source: "egress",
      kind: allowed ? "egress_allow" : "egress_block",
      message: allowed
        ? `Allowed outbound destination ${hostname}`
        : `Blocked outbound destination ${hostname} (not in allowlist)`,
      data: { hostname, url },
    });
    return c.json({ allowed, hostname }, allowed ? 200 : 403);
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
