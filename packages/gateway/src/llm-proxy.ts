import { Hono } from "hono";
import type { SecretProvider, WorkspaceStore } from "@ldca/contracts";

export interface BudgetCheckResult {
  allowed: boolean;
  reason?: string;
}

export interface LlmProxyOptions {
  store: WorkspaceStore;
  secrets: SecretProvider;
  upstreamBaseUrl?: string;
  allowedModels?: (workspaceId: string) => Promise<string[] | undefined>;
  checkBudget?: (workspaceId: string, model: string | undefined) => Promise<BudgetCheckResult>;
  fetchImpl?: typeof fetch;
}

/**
 * Pure Web-standard Anthropic API proxy seam (`POST /broker/llm/anthropic/*`).
 * Used when `authMode: "gateway-proxy"` (cloud / API-key mode).
 * Swaps the ephemeral task token for the host provider key, enforces model allowlist & budget,
 * and streams responses back without ever exposing the raw API key inside the container.
 */
export function createAnthropicLlmProxyApp(opts: LlmProxyOptions): Hono {
  const app = new Hono();
  const baseUrl = (opts.upstreamBaseUrl ?? "https://api.anthropic.com").replace(/\/+$/, "");
  const doFetch = opts.fetchImpl ?? globalThis.fetch;

  app.post("/broker/llm/anthropic/*", async (c) => {
    const authHeader = c.req.header("authorization") ?? c.req.header("x-api-key") ?? "";
    const token = authHeader.startsWith("Bearer ")
      ? authHeader.slice("Bearer ".length).trim()
      : authHeader.trim();
    if (!token) {
      return c.json({ error: "Missing task token" }, 401);
    }

    const verified = await opts.store.verifyToken(token);
    if (!verified) {
      return c.json({ error: "Unauthorized task token" }, 401);
    }

    const subPath = c.req.path.slice("/broker/llm/anthropic".length) || "/v1/messages";
    const rawBody = await c.req.text();
    let model: string | undefined;
    try {
      const parsed = JSON.parse(rawBody) as { model?: unknown };
      if (typeof parsed.model === "string") model = parsed.model;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    if (opts.allowedModels) {
      const allow = await opts.allowedModels(verified.workspaceId);
      if (allow && allow.length > 0 && (!model || !allow.includes(model))) {
        return c.json({ error: `Model "${model ?? ""}" is not allowed for this workspace` }, 403);
      }
    }

    if (opts.checkBudget) {
      const budget = await opts.checkBudget(verified.workspaceId, model);
      if (!budget.allowed) {
        return c.json({ error: budget.reason ?? "Workspace budget exceeded" }, 429);
      }
    }

    const apiKey = await opts.secrets.get("ANTHROPIC_API_KEY");
    if (!apiKey) {
      return c.json({ error: "Host ANTHROPIC_API_KEY is not configured" }, 503);
    }

    const upstreamHeaders: Record<string, string> = {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": c.req.header("anthropic-version") ?? "2023-06-01",
    };

    const upstreamRes = await doFetch(`${baseUrl}${subPath}`, {
      method: "POST",
      headers: upstreamHeaders,
      body: rawBody,
      redirect: "manual",
      signal: AbortSignal.timeout(120_000),
    });

    await opts.store.appendEvent(
      {
        ts: new Date().toISOString(),
        taskId: verified.taskId,
        source: "egress",
        kind: "egress_allow",
        message: `Proxied LLM request ${subPath}${model ? ` (${model})` : ""} -> ${upstreamRes.status}`,
        data: { provider: "anthropic", model: model ?? null, status: upstreamRes.status },
      },
      { attempt: verified.attempt }
    );

    const outHeaders = new Headers();
    const ct = upstreamRes.headers.get("content-type");
    if (ct) outHeaders.set("content-type", ct);
    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      headers: outHeaders,
    });
  });

  return app;
}
