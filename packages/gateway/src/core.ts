import { Hono } from "hono";
import {
  AGENT_ALLOWED_EVENT_KINDS,
  AgentEventSchema,
  ArtifactUploadSchema,
  DEFAULT_WORKSPACE_ID,
  RawTriggerEventSchema,
  sanitizeArtifactFilename,
  sanitizeArtifactRelPath,
  type BlobStore,
  type McpAuthStatus,
  type McpServerConfig,
  type ResolvedAgentProfile,
  type ResolvedFactoryConfig,
  type TaskEnvelope,
  type TriggerEvaluation,
  type WorkspaceStore,
} from "@ldca/contracts";
import {
  getAgentMcps,
  redactFactoryConfig,
  resolveAgentProfile,
} from "@ldca/triggers/core";
import { mountMemoryBrokerRoutes } from "./memory/routes.js";
import type { MemoryService } from "./memory/service.js";
import { createAnthropicLlmProxyApp, createOpenAiLlmProxyApp } from "./llm-proxy.js";
import {
  mountQuestionBrokerRoutes,
  type BrokerQuestionStorePort,
} from "./questions/routes.js";

/**
 * Pure, runtime-agnostic Hono routers (Control, Hooks, Broker).
 * ZERO Node built-in imports — runs identically on Node.js and Cloudflare Workers.
 */

const AGENT_EVENT_KIND_SET = new Set<string>(AGENT_ALLOWED_EVENT_KINDS);

/** Constant-time string comparison using Web-safe byte operations (no node:crypto). */
function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

function bearerMatches(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader?.startsWith("Bearer ")) return false;
  return constantTimeEqual(authHeader.slice("Bearer ".length).trim(), expectedToken);
}

function decodeBase64(b64: string): Uint8Array {
  const bin = globalThis.atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export interface CoreAuthManager {
  getStatus(mcp: McpServerConfig, nowMs?: number, scope?: string): McpAuthStatus;
  getAllStatuses(mcps: McpServerConfig[], nowMs?: number, scope?: string): McpAuthStatus[];
  getValidToken(
    mcp: McpServerConfig,
    nowMs?: number,
    scope?: string
  ): Promise<
    | { ok: true; token: string; source: "cache" | "env" | "oauth"; expiresAt: string | null; version: number }
    | { ok: false; error: "auth_required" | "expired"; message: string; loginHint?: string }
    | null
  >;
  invalidateIfVersion(mcpName: string, expectedVersion: number, scope?: string): boolean;
  buildAuthHeader(mcp: McpServerConfig, token: string): { name: string; value: string };
}

export interface CoreGatewayOptions {
  config?: ResolvedFactoryConfig;
  authManager?: CoreAuthManager;
  blobStore?: BlobStore;
  buildCliCommand?: (task: TaskEnvelope, profile: ResolvedAgentProfile) => string[];
  buildSessionPlan?: (
    task: TaskEnvelope,
    profile: ResolvedAgentProfile,
    mcps: McpServerConfig[]
  ) => unknown;
  getRepoBundleBase64?: (task: TaskEnvelope) => Promise<string | null> | string | null;
  memoryService?: MemoryService;
  readSharedMemory?: boolean;
  questionStore?: BrokerQuestionStorePort;
  onQuestionCreated?: Parameters<typeof mountQuestionBrokerRoutes>[0]["onQuestionCreated"];
  llmProxy?: {
    anthropicSecrets?: { get(key: string): Promise<string | undefined> };
    openaiSecrets?: { get(key: string): Promise<string | undefined> };
    openaiBaseUrl?: string;
    openaiApiKeyName?: string;
    allowNoOpenAiKey?: boolean;
  };
  controlToken?: string;
}

export interface CoreTriggerEvaluator {
  evaluate(
    event: ReturnType<typeof RawTriggerEventSchema.parse>,
    nowMs?: number
  ): TriggerEvaluation;
}

function serializeMcpDescriptor(mcp: McpServerConfig, authManager?: CoreAuthManager) {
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

function mountControlRoutes(app: Hono, store: WorkspaceStore, options: CoreGatewayOptions) {
  const { config, authManager, controlToken } = options;

  const checkControlAuth = (origin: string | undefined, authHeader: string | undefined) => {
    if (origin) {
      return { ok: false as const, status: 403 as const, error: "Browser Origin rejected on control plane" };
    }
    if (controlToken && !bearerMatches(authHeader, controlToken)) {
      return { ok: false as const, status: 401 as const, error: "Unauthorized control token" };
    }
    return { ok: true as const };
  };

  app.get("/config", (c) => {
    const auth = checkControlAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    if (!config) return c.json({ error: "Factory config not attached" }, 404);
    return c.json(redactFactoryConfig(config));
  });

  app.get("/auth/status", (c) => {
    const auth = checkControlAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    if (!config || !authManager) return c.json({ sessions: [] });
    return c.json({ sessions: authManager.getAllStatuses(config.mcps) });
  });

  app.get("/tasks", async (c) => {
    const auth = checkControlAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    return c.json({ tasks: await store.listTasks({ limit: 100 }) });
  });

  app.get("/tasks/:id", async (c) => {
    const auth = checkControlAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    const task = await store.getTask(c.req.param("id"));
    if (!task) return c.json({ error: "Task not found" }, 404);
    return c.json({ task, events: await store.listEvents(task.id) });
  });

  app.post("/tasks/:id/approve", async (c) => {
    const auth = checkControlAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    const task = await store.getTask(c.req.param("id"));
    if (!task) return c.json({ error: "Task not found" }, 404);
    if (task.state !== "awaiting_review") {
      return c.json({ error: `Task state is "${task.state}", not awaiting_review` }, 409);
    }
    const ok = await store.transitionTask({
      taskId: task.id,
      leaseEpoch: task.leaseEpoch,
      allowedFrom: ["awaiting_review"],
      toState: "completed",
      message: "Approved by operator",
    });
    if (!ok) return c.json({ error: "Task state changed concurrently" }, 409);
    return c.json({ task: await store.getTask(task.id) });
  });

  app.post("/tasks/:id/cancel", async (c) => {
    const auth = checkControlAuth(c.req.header("origin"), c.req.header("authorization"));
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    const updated = await store.requestCancel(c.req.param("id"));
    if (!updated) return c.json({ error: "Task not found" }, 404);
    return c.json({ task: updated });
  });
}

function mountHookRoutes(app: Hono, store: WorkspaceStore, criteria: CoreTriggerEvaluator) {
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
    const task = await store.enqueueTask(evaluation.envelope);
    return c.json({ accepted: true, ruleId: evaluation.ruleId, task }, 201);
  });
}

function mountBrokerRoutes(app: Hono, store: WorkspaceStore, options: CoreGatewayOptions) {
  const { config, authManager, blobStore, buildCliCommand, buildSessionPlan, getRepoBundleBase64 } = options;

  async function authTask(authHeader: string | undefined) {
    if (!authHeader?.startsWith("Bearer ")) return null;
    const token = authHeader.slice("Bearer ".length).trim();
    return store.verifyToken(token);
  }

  app.get("/broker/context", async (c) => {
    const auth = await authTask(c.req.header("authorization"));
    if (!auth) return c.json({ error: "Unauthorized task token" }, 401);
    const task = await store.getTask(auth.taskId);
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
    const sessionPlan =
      profile && buildSessionPlan ? buildSessionPlan(task.envelope, profile, mcps) : undefined;
    const repoBundleBase64 = getRepoBundleBase64
      ? await getRepoBundleBase64(task.envelope)
      : null;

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
      ...(sessionPlan !== undefined ? { sessionPlan } : {}),
      ...(repoBundleBase64 ? { repoBundleBase64 } : {}),
      mcps: mcps.map((m) => serializeMcpDescriptor(m, authManager)),
      verify: task.envelope.verify,
      egressAllowlist: task.envelope.sandbox.egressAllowlist,
    });
  });

  app.get("/broker/mcps", async (c) => {
    const auth = await authTask(c.req.header("authorization"));
    if (!auth) return c.json({ error: "Unauthorized task token" }, 401);
    const task = await store.getTask(auth.taskId);
    if (!task) return c.json({ error: "Task not found" }, 404);
    const profile = resolveAgentProfile(config, task.envelope.agent);
    const mcps = getAgentMcps(config, profile);
    return c.json({ mcps: mcps.map((m) => serializeMcpDescriptor(m, authManager)) });
  });

  app.post("/broker/mcp/:name", async (c) => {
    const auth = await authTask(c.req.header("authorization"));
    if (!auth) return c.json({ error: "Unauthorized task token" }, 401);
    const task = await store.getTask(auth.taskId);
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
    let rpcObj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return c.json(
          { error: "MCP gateway requires a single JSON-RPC object (batch arrays rejected)" },
          400
        );
      }
      rpcObj = parsed as Record<string, unknown>;
    } catch {
      return c.json({ error: "MCP gateway payload must be valid JSON-RPC" }, 400);
    }

    const rpcMethod = typeof rpcObj.method === "string" ? rpcObj.method : "unknown";
    const paramsObj =
      rpcObj.params && typeof rpcObj.params === "object" && !Array.isArray(rpcObj.params)
        ? (rpcObj.params as Record<string, unknown>)
        : undefined;
    const calledTool =
      rpcMethod === "tools/call" && typeof paramsObj?.name === "string"
        ? paramsObj.name
        : undefined;

    if (calledTool && mcp.allowedTools.length > 0 && !mcp.allowedTools.includes(calledTool)) {
      await store.appendEvent(
        {
          ts: new Date().toISOString(),
          taskId: auth.taskId,
          source: "mcp",
          kind: "egress_block",
          message: `Blocked MCP tool "${calledTool}" on "${mcp.name}" (not in allowedTools)`,
          data: { mcp: mcp.name, tool: calledTool },
        },
        { attempt: auth.attempt }
      );
      return c.json({ error: `Tool "${calledTool}" is not allowed on MCP "${mcp.name}"` }, 403);
    }

    const upstreamHeaders: Record<string, string> = {
      "content-type": "application/json",
      ...mcp.headers,
    };

    let usedVersion: number | undefined;
    if (mcp.auth.strategy !== "none") {
      if (!authManager) {
        return c.json({ error: "Auth manager not configured on gateway" }, 500);
      }
      const tokenRes = await authManager.getValidToken(mcp);
      if (!tokenRes || !tokenRes.ok) {
        await store.appendEvent(
          {
            ts: new Date().toISOString(),
            taskId: auth.taskId,
            source: "mcp",
            kind: "error",
            message: tokenRes?.message ?? `Auth missing for MCP "${mcp.name}"`,
            data: { mcp: mcp.name, error: tokenRes?.error ?? "auth_required" },
          },
          { attempt: auth.attempt }
        );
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
      usedVersion = tokenRes.version;
      const hdr = authManager.buildAuthHeader(mcp, tokenRes.token);
      upstreamHeaders[hdr.name] = hdr.value;
    }

    const upstreamRes = await fetch(mcp.url, {
      method: "POST",
      headers: upstreamHeaders,
      body: JSON.stringify(rpcObj),
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });

    if (upstreamRes.status === 401 && usedVersion !== undefined && authManager) {
      authManager.invalidateIfVersion(mcp.name, usedVersion);
    }

    await store.appendEvent(
      {
        ts: new Date().toISOString(),
        taskId: auth.taskId,
        source: "mcp",
        kind: "mcp_call",
        message: `MCP ${mcp.name} ${rpcMethod}${calledTool ? `:${calledTool}` : ""} -> ${upstreamRes.status}`,
        data: {
          mcp: mcp.name,
          method: rpcMethod,
          ...(calledTool ? { tool: calledTool } : {}),
          status: upstreamRes.status,
        },
      },
      { attempt: auth.attempt }
    );

    const respText = await upstreamRes.text();
    return new Response(respText, {
      status: upstreamRes.status,
      headers: {
        "content-type": upstreamRes.headers.get("content-type") ?? "application/json",
      },
    });
  });

  app.post("/broker/events", async (c) => {
    const auth = await authTask(c.req.header("authorization"));
    if (!auth) return c.json({ error: "Unauthorized task token" }, 401);
    const raw = (await c.req.json()) as Record<string, unknown>;
    const kind = typeof raw.kind === "string" ? raw.kind : "";
    if (!AGENT_EVENT_KIND_SET.has(kind)) {
      return c.json(
        { error: `Event kind "${kind}" is not permitted from container agent` },
        403
      );
    }
    const ev = AgentEventSchema.parse({
      ...raw,
      taskId: auth.taskId,
      source: "agent",
      ts: raw.ts ?? new Date().toISOString(),
    });
    await store.appendEvent(ev, { attempt: auth.attempt });
    return c.json({ ok: true });
  });

  app.post("/broker/artifact", async (c) => {
    const auth = await authTask(c.req.header("authorization"));
    if (!auth) return c.json({ error: "Unauthorized task token" }, 401);
    if (!blobStore) {
      return c.json({ error: "BlobStore not configured on broker" }, 500);
    }
    const upload = ArtifactUploadSchema.parse(await c.req.json());
    let safeName: string;
    try {
      safeName = upload.preservePath
        ? sanitizeArtifactRelPath(upload.filename)
        : sanitizeArtifactFilename(upload.filename);
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : "Invalid artifact path" }, 400);
    }
    const bytes = decodeBase64(upload.contentBase64);
    const putRes = await blobStore.put(auth.workspaceId || DEFAULT_WORKSPACE_ID, bytes);
    const record = await store.upsertArtifact({
      taskId: auth.taskId,
      attempt: auth.attempt,
      filename: safeName,
      contentType: upload.contentType,
      blobKey: putRes.blobKey,
      bytes: putRes.bytes,
      sha256: putRes.sha256,
    });
    await store.appendEvent(
      {
        ts: new Date().toISOString(),
        taskId: auth.taskId,
        source: "gateway",
        kind: "artifact",
        message: `Staged artifact ${safeName} (${record.bytes} bytes)`,
        data: { filename: safeName, sha256: record.sha256, bytes: record.bytes, blobKey: record.blobKey },
      },
      { attempt: auth.attempt }
    );
    return c.json({
      ok: true,
      filename: safeName,
      bytes: record.bytes,
      sha256: record.sha256,
      blobKey: record.blobKey,
    });
  });

  app.post("/broker/egress-check", async (c) => {
    const auth = await authTask(c.req.header("authorization"));
    if (!auth) return c.json({ error: "Unauthorized task token" }, 401);
    const task = await store.getTask(auth.taskId);
    if (!task) return c.json({ error: "Task not found" }, 404);
    const { url } = (await c.req.json()) as { url: string };
    let hostname = "";
    try {
      hostname = new URL(url).hostname;
    } catch {
      return c.json({ allowed: false, reason: "Invalid URL" }, 400);
    }
    const allowed = task.envelope.sandbox.egressAllowlist.includes(hostname);
    await store.appendEvent(
      {
        ts: new Date().toISOString(),
        taskId: auth.taskId,
        source: "egress",
        kind: allowed ? "egress_allow" : "egress_block",
        message: allowed
          ? `Allowed outbound destination ${hostname}`
          : `Blocked outbound destination ${hostname} (not in allowlist)`,
        data: { hostname, url },
      },
      { attempt: auth.attempt }
    );
    return c.json({ allowed, hostname }, allowed ? 200 : 403);
  });

  if (options.memoryService) {
    mountMemoryBrokerRoutes({
      app,
      memoryService: options.memoryService,
      readSharedAllowed: Boolean(options.readSharedMemory),
      resolveTask: async (authHeader) => {
        if (!authHeader?.startsWith("Bearer ")) return null;
        const rawToken = authHeader.slice("Bearer ".length).trim();
        const auth = await store.verifyToken(rawToken);
        if (!auth) return null;
        const task = await store.getTask(auth.taskId);
        if (!task) return null;
        return { auth: { ...auth, rawToken }, task };
      },
    });
  }

  if (options.questionStore) {
    mountQuestionBrokerRoutes({
      app,
      questionStore: options.questionStore,
      onQuestionCreated: options.onQuestionCreated,
      resolveTask: async (authHeader) => {
        if (!authHeader?.startsWith("Bearer ")) return null;
        const rawToken = authHeader.slice("Bearer ".length).trim();
        const auth = await store.verifyToken(rawToken);
        if (!auth) return null;
        const task = await store.getTask(auth.taskId);
        if (!task) return null;
        return { auth, task };
      },
    });
  }

  if (options.llmProxy?.anthropicSecrets) {
    const proxy = createAnthropicLlmProxyApp({
      store,
      secrets: options.llmProxy.anthropicSecrets,
    });
    app.route("/", proxy);
  }
  if (options.llmProxy?.openaiSecrets) {
    const proxy = createOpenAiLlmProxyApp({
      store,
      secrets: options.llmProxy.openaiSecrets,
      upstreamBaseUrl: options.llmProxy.openaiBaseUrl,
      apiKeyName: options.llmProxy.openaiApiKeyName,
      allowNoKey: options.llmProxy.allowNoOpenAiKey,
    });
    app.route("/", proxy);
  }
}

export function createCoreControlApp(
  store: WorkspaceStore,
  options: CoreGatewayOptions = {}
): Hono {
  const app = new Hono();
  app.get("/health", (c) => c.json({ ok: true, service: "ldca-control", runtime: "hono" }));
  mountControlRoutes(app, store, options);
  return app;
}

export function createCoreHooksApp(
  store: WorkspaceStore,
  criteria: CoreTriggerEvaluator
): Hono {
  const app = new Hono();
  app.get("/health", (c) => c.json({ ok: true, service: "ldca-hooks", runtime: "hono" }));
  mountHookRoutes(app, store, criteria);
  return app;
}

export function createCoreBrokerApp(
  store: WorkspaceStore,
  options: CoreGatewayOptions = {}
): Hono {
  const app = new Hono();
  app.get("/health", (c) => c.json({ ok: true, service: "ldca-broker", runtime: "hono" }));
  mountBrokerRoutes(app, store, options);
  return app;
}

export {
  PayloadTooLargeError,
  constantTimeEqualStr,
  hmacSha256Hex,
  readBodyWithLimit,
  sha256BytesHex,
  verifyHookSignature,
  type HookVerifierKind,
  type VerifyHookResult,
} from "./signatures.js";
export {
  createMultiWorkspaceHooksApp,
  type MultiWorkspaceHooksOptions,
} from "./hooks.js";

export function createCoreGatewayApp(
  store: WorkspaceStore,
  criteria: CoreTriggerEvaluator,
  options: CoreGatewayOptions = {}
): Hono {
  const app = new Hono();
  app.get("/health", (c) => c.json({ ok: true, service: "ldca-gateway", runtime: "hono" }));
  mountControlRoutes(app, store, options);
  mountHookRoutes(app, store, criteria);
  mountBrokerRoutes(app, store, options);
  return app;
}
