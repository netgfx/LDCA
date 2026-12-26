import { Hono } from "hono";
import {
  RawTriggerEventSchema,
  type ResolvedWorkspaceConfig,
  type WorkspaceRegistryStore,
  type WorkspaceStore,
} from "@ldca/contracts";
import {
  buildEnvelopeForRule,
  matchTriggerRules,
  sha256Hex,
} from "@ldca/triggers/core";
import {
  PayloadTooLargeError,
  readBodyWithLimit,
  sha256BytesHex,
  verifyHookSignature,
} from "./signatures.js";

export interface MultiWorkspaceHooksOptions {
  registry: WorkspaceRegistryStore;
  forWorkspace: (workspaceId: string) => WorkspaceStore;
  resolveWorkspaceConfig: (
    workspaceId: string,
    configHash: string | null
  ) => Promise<ResolvedWorkspaceConfig | null>;
  getHookSecret: (workspaceId: string, hookId: string) => Promise<string | null>;
  isDraining?: () => boolean;
  onAccepted?: (workspaceId: string, taskId: string) => void;
  nowMs?: () => number;
}

/**
 * Pure multi-workspace webhook router (`POST /w/:workspaceId/hooks/:hookId`).
 * ZERO Node built-in imports — identical logic runs locally and on Cloudflare Workers.
 * - Unknown workspace / inactive workspace / unknown hook return identical 404 (no enumeration).
 * - Streams body with per-hook size cap (413).
 * - Verifies provider HMAC/token over raw bytes (401).
 * - Deduplicates replayed delivery IDs cleanly (200 with original taskId).
 * - Accepts atomically into the target workspace store and wakes the scheduler (202).
 */
export function createMultiWorkspaceHooksApp(opts: MultiWorkspaceHooksOptions): Hono {
  const app = new Hono();
  const getNow = opts.nowMs ?? (() => Date.now());

  app.get("/health", (c) =>
    c.json({ ok: true, service: "ldca-hooks", runtime: "hono" })
  );

  app.post("/w/:workspaceId/hooks/:hookId", async (c) => {
    if (opts.isDraining?.()) {
      return c.json({ error: "Daemon is draining" }, 503);
    }

    const wsParam = c.req.param("workspaceId");
    const hookId = c.req.param("hookId");

    // Uniform 404 for unknown workspace, inactive workspace, or unknown hook (no enumeration).
    const ws =
      (await opts.registry.getWorkspace(wsParam)) ??
      (await opts.registry.getWorkspaceBySlug(wsParam));
    if (!ws || ws.status !== "active") {
      return c.json({ error: "Not found" }, 404);
    }

    const cfg = await opts.resolveWorkspaceConfig(ws.id, ws.activeConfigHash);
    const hookCfg = cfg?.hooks[hookId];
    if (!cfg || !hookCfg) {
      return c.json({ error: "Not found" }, 404);
    }

    let rawBody: Uint8Array;
    try {
      rawBody = await readBodyWithLimit(c.req.raw, hookCfg.maxBodyBytes);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return c.json({ error: err.message }, 413);
      }
      return c.json({ error: "Failed to read request body" }, 400);
    }

    const secret = await opts.getHookSecret(ws.id, hookId);
    const sigCheck = await verifyHookSignature({
      verifier: hookCfg.verifier,
      secret: secret ?? "",
      rawBody,
      headers: c.req.raw.headers,
      nowMs: getNow(),
    });
    if (!sigCheck.ok) {
      return c.json({ error: sigCheck.reason ?? "Unauthorized" }, 401);
    }

    let payload: Record<string, unknown>;
    try {
      const parsed = JSON.parse(new TextDecoder().decode(rawBody)) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return c.json({ error: "Webhook payload must be a JSON object" }, 400);
      }
      payload = parsed as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const bodySha256 = await sha256BytesHex(rawBody);
    const deliveryId = sigCheck.deliveryId ?? bodySha256;
    const nowMs = getNow();

    const rawEvent = RawTriggerEventSchema.parse({
      id: `hook_${ws.id}_${deliveryId.slice(0, 12)}`,
      source: hookCfg.source,
      receivedAt: new Date(nowMs).toISOString(),
      payload,
      dedupeSeed: deliveryId,
    });

    const matched = matchTriggerRules({ rules: cfg.resolved.rules, event: rawEvent });
    if (!matched.ok) {
      return c.json({ accepted: false, reason: matched.reason }, 202);
    }

    const dedupeDigest = (await sha256Hex(matched.dedupeRaw)).slice(0, 16);
    const dedupeKey = `${matched.rule.id}:${dedupeDigest}`;
    const envelope = buildEnvelopeForRule({
      event: rawEvent,
      rule: matched.rule,
      dedupeKey,
      nowMs,
      defaults: cfg.resolved.defaults,
      workspaceLabelPriorities: cfg.resolved.labelPriorities,
    });

    const wsStore = opts.forWorkspace(ws.id);
    const accepted = await wsStore.acceptEvent({
      dedupeKey,
      cooldownMs: matched.rule.cooldownMs,
      nowMs,
      envelope,
      configHash: cfg.configHash,
      delivery: { hookId, deliveryId, bodySha256 },
    });

    if (accepted.duplicateDelivery) {
      return c.json(
        {
          accepted: false,
          duplicate: true,
          taskId: accepted.existingTaskId ?? null,
        },
        200
      );
    }

    if (!accepted.accepted || !accepted.task) {
      return c.json({ accepted: false, reason: accepted.reason }, 202);
    }

    opts.onAccepted?.(ws.id, accepted.task.id);
    return c.json(
      {
        accepted: true,
        ruleId: matched.rule.id,
        taskId: accepted.task.id,
        priority: accepted.task.priority,
      },
      202
    );
  });

  return app;
}
