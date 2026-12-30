import type { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { MemoryKindSchema, type StoredTaskRecord } from "@ldca/contracts";
import { readBodyWithLimit, PayloadTooLargeError } from "../signatures.js";
import { MemoryError, type AgentMemoryContext, type MemoryService } from "./service.js";

/**
 * Pure Web-standard Hono broker routes for persistent memory (`/broker/memory/*`).
 * Authenticated via existing ephemeral LDCA_TASK_TOKEN; runs identically on Workers.
 */

export interface BrokerMemoryAuth {
  taskId: string;
  workspaceId: string;
  attempt: number;
  rawToken: string;
}

export function mountMemoryBrokerRoutes(params: {
  app: Hono;
  memoryService: MemoryService;
  resolveTask: (authHeader: string | undefined) => Promise<{
    auth: BrokerMemoryAuth;
    task: StoredTaskRecord;
  } | null>;
  readSharedAllowed: boolean;
  maxRequestBytes?: number;
}): void {
  const { app, memoryService, resolveTask, readSharedAllowed } = params;
  const maxRequestBytes = params.maxRequestBytes ?? 64 * 1024;

  const toAgentCtx = (auth: BrokerMemoryAuth, task: StoredTaskRecord): AgentMemoryContext => {
    const rawOrig = task.envelope.metadata?.originalTrigger;
    const originalTrigger =
      typeof rawOrig === "string"
        ? rawOrig
        : rawOrig &&
            typeof rawOrig === "object" &&
            !Array.isArray(rawOrig) &&
            typeof (rawOrig as { source?: unknown }).source === "string"
          ? (rawOrig as { source: string }).source
          : undefined;
    return {
      workspaceId: auth.workspaceId,
      taskId: auth.taskId,
      attempt: auth.attempt,
      agent: task.envelope.agent,
      triggerSource: task.envelope.trigger.source,
      originalTriggerSource: originalTrigger,
      taskToken: auth.rawToken,
      readShared: readSharedAllowed,
      taskTitle: task.envelope.title,
      taskPrompt: task.envelope.prompt,
    };
  };

  const handleErr = (
    c: { json: (body: unknown, status?: ContentfulStatusCode) => Response },
    err: unknown
  ) => {
    if (err instanceof MemoryError) {
      return c.json(
        { error: err.message, ...(err.details ? err.details : {}) },
        err.status as ContentfulStatusCode
      );
    }
    if (err instanceof PayloadTooLargeError) {
      return c.json({ error: err.message }, 413);
    }
    if (err && typeof err === "object" && "issues" in err) {
      return c.json({ error: "Invalid memory payload" }, 400);
    }
    return c.json(
      { error: err instanceof Error ? err.message : "Memory operation failed" },
      500
    );
  };

  app.get("/broker/memory/index", async (c) => {
    const resolved = await resolveTask(c.req.header("authorization"));
    if (!resolved) return c.json({ error: "Unauthorized task token" }, 401);
    try {
      const results = await memoryService.getAgentIndex(toAgentCtx(resolved.auth, resolved.task));
      return c.json({ entries: results });
    } catch (err) {
      return handleErr(c, err);
    }
  });

  app.get("/broker/memory/search", async (c) => {
    const resolved = await resolveTask(c.req.header("authorization"));
    if (!resolved) return c.json({ error: "Unauthorized task token" }, 401);
    try {
      const q = c.req.query("q") ?? "";
      const kindRaw = c.req.query("kind");
      const kind = kindRaw ? MemoryKindSchema.parse(kindRaw) : undefined;
      const limitRaw = c.req.query("limit");
      const limit = limitRaw !== undefined ? Number(limitRaw) : 20;
      const results = await memoryService.searchForAgent(
        toAgentCtx(resolved.auth, resolved.task),
        { text: q, ...(kind ? { kind } : {}), limit }
      );
      return c.json({ entries: results });
    } catch (err) {
      return handleErr(c, err);
    }
  });

  app.get("/broker/memory/entries/:id", async (c) => {
    const resolved = await resolveTask(c.req.header("authorization"));
    if (!resolved) return c.json({ error: "Unauthorized task token" }, 401);
    try {
      const entry = await memoryService.getForAgent(
        toAgentCtx(resolved.auth, resolved.task),
        c.req.param("id")
      );
      return c.json({ entry });
    } catch (err) {
      return handleErr(c, err);
    }
  });

  app.post("/broker/memory/entries", async (c) => {
    const resolved = await resolveTask(c.req.header("authorization"));
    if (!resolved) return c.json({ error: "Unauthorized task token" }, 401);
    try {
      const rawBytes = await readBodyWithLimit(c.req.raw, maxRequestBytes);
      let body: unknown;
      try {
        body = JSON.parse(new TextDecoder().decode(rawBytes));
      } catch {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
      const res = await memoryService.saveForAgent(toAgentCtx(resolved.auth, resolved.task), body);
      return c.json(
        { entry: res.entry, deduplicated: res.deduplicated },
        res.deduplicated ? 200 : 201
      );
    } catch (err) {
      return handleErr(c, err);
    }
  });

  app.delete("/broker/memory/entries/:id", async (c) => {
    const resolved = await resolveTask(c.req.header("authorization"));
    if (!resolved) return c.json({ error: "Unauthorized task token" }, 401);
    try {
      const entry = await memoryService.archiveForAgent(
        toAgentCtx(resolved.auth, resolved.task),
        c.req.param("id")
      );
      return c.json({ entry });
    } catch (err) {
      return handleErr(c, err);
    }
  });
}
