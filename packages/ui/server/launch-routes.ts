import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import {
  DEFAULT_LABEL_PRIORITIES,
  VerifyConfigSchema,
  type WorkspaceRecord,
} from "@ldca/contracts";
import { AuthSessionManager, FactoryDatabase, hmacSha256Hex } from "@ldca/gateway";
import {
  loadAndResolveWorkspaceConfig,
  parseYaml,
  resolveEventPriority,
  stringifyYaml,
} from "@ldca/triggers";
import { callControlApi, loadSafeDaemonConfig, probeDaemonStatus } from "./daemon-client.js";

const CONFIG_CANDIDATES = ["ldca.yaml", "ldca.yml", "ldca.json"] as const;

function slugifyFileSegment(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "task"
  );
}

function openOfflineDb(ldcaHome: string): FactoryDatabase | null {
  const dbPath = path.join(ldcaHome, "factory.sqlite");
  if (!existsSync(dbPath)) return null;
  return new FactoryDatabase(dbPath);
}

async function resolveWs(ldcaHome: string, idOrSlug: string): Promise<WorkspaceRecord | null> {
  const db = openOfflineDb(ldcaHome);
  if (!db) return null;
  try {
    return (
      (await db.registry.getWorkspace(idOrSlug)) ??
      (await db.registry.getWorkspaceBySlug(idOrSlug))
    );
  } finally {
    db.close();
  }
}

export function mountLaunchRoutes(
  app: Hono,
  ldcaHome: string,
  opts: { hooksBaseUrlOverride?: string } = {}
) {
  app.get("/api/workspaces/:id/launch-context", async (c) => {
    const ws = await resolveWs(ldcaHome, c.req.param("id"));
    if (!ws) return c.json({ error: "Workspace not found" }, 404);
    const { daemon, error: daemonErr } = await loadSafeDaemonConfig(ldcaHome);
    if (!daemon) return c.json({ error: daemonErr ?? "Failed to load daemon config" }, 500);

    let resolvedCfg;
    try {
      resolvedCfg = await loadAndResolveWorkspaceConfig({
        daemon,
        inputDir: ws.inputDir,
        workspaceId: ws.id,
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }

    const db = openOfflineDb(ldcaHome);
    const hookSecrets: Record<string, { present: boolean; expiresAt: string | null }> = {};
    if (db) {
      try {
        const rows = db.listAuthSessions(ws.id);
        for (const r of rows) {
          if (r.name.startsWith("hook:")) {
            hookSecrets[r.name.slice("hook:".length)] = {
              present: true,
              expiresAt: r.expiresAt,
            };
          }
        }
      } finally {
        db.close();
      }
    }

    const inboxRule = resolvedCfg.resolved.rules.find((r) => r.enabled && r.source === "fs:inbox");
    const status = await probeDaemonStatus(ldcaHome);
    const hooksBase =
      opts.hooksBaseUrlOverride ??
      `http://${daemon.config.gateway.hooksHost}:${status.hooksPort ?? daemon.config.gateway.hooksPort}`;

    return c.json({
      workspace: ws,
      daemonRunning: status.running,
      hooksBaseUrl: hooksBase,
      inboxDir: resolvedCfg.inboxDir,
      defaults: resolvedCfg.resolved.defaults,
      agents: Object.keys(resolvedCfg.resolved.agents).filter(
        (name) => resolvedCfg.resolved.agents[name]?.enabled !== false
      ),
      allowedInboxAgents: inboxRule?.allowedAgents ?? null,
      builtInLabelPriorities: DEFAULT_LABEL_PRIORITIES,
      daemonLabelPriorities: daemon.labelPriorities,
      workspaceLabelPriorities: resolvedCfg.resolved.labelPriorities,
      hooks: resolvedCfg.hooks,
      hookSecrets,
      rules: resolvedCfg.resolved.rules,
    });
  });

  app.post("/api/workspaces/:id/queue-task", async (c) => {
    const ws = await resolveWs(ldcaHome, c.req.param("id"));
    if (!ws) return c.json({ error: "Workspace not found" }, 404);
    const { daemon, error: daemonErr } = await loadSafeDaemonConfig(ldcaHome);
    if (!daemon) return c.json({ error: daemonErr ?? "Failed to load daemon config" }, 500);

    const body = (await c.req.json().catch(() => ({}))) as {
      title?: string;
      prompt?: string;
      agent?: string;
      labels?: string[];
      priority?: number;
      verify?: unknown;
      approvalRequired?: boolean;
    };
    const title = body.title?.trim() ?? "";
    const prompt = body.prompt?.trim() ?? "";
    if (!title || !prompt) {
      return c.json({ error: "Both title and prompt are required" }, 400);
    }

    let resolvedCfg;
    try {
      resolvedCfg = await loadAndResolveWorkspaceConfig({
        daemon,
        inputDir: ws.inputDir,
        workspaceId: ws.id,
      });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }

    const agent = body.agent?.trim() || resolvedCfg.resolved.defaults.agent;
    if (!resolvedCfg.resolved.agents[agent]) {
      return c.json({ error: `Unknown agent "${agent}" in workspace config` }, 400);
    }
    const inboxRule = resolvedCfg.resolved.rules.find((r) => r.enabled && r.source === "fs:inbox");
    if (inboxRule?.allowedAgents && !inboxRule.allowedAgents.includes(agent)) {
      return c.json(
        { error: `Agent "${agent}" is not in fs:inbox allowedAgents (${inboxRule.allowedAgents.join(", ")})` },
        400
      );
    }

    const labels = Array.isArray(body.labels)
      ? body.labels.map((l) => String(l).trim()).filter(Boolean)
      : [];
    const basePriority =
      typeof body.priority === "number" && Number.isInteger(body.priority)
        ? Math.min(9, Math.max(0, body.priority))
        : (inboxRule?.priority ?? resolvedCfg.resolved.defaults.priority);
    const effectivePriority = resolveEventPriority(
      basePriority,
      labels,
      resolvedCfg.resolved.labelPriorities,
      daemon.labelPriorities
    );

    const verifyParsed = VerifyConfigSchema.safeParse(
      body.verify && typeof body.verify === "object"
        ? body.verify
        : resolvedCfg.resolved.defaults.verify
    );
    if (!verifyParsed.success) {
      return c.json({ error: verifyParsed.error.message }, 400);
    }

    mkdirSync(resolvedCfg.inboxDir, { recursive: true });
    const nowTag = Date.now().toString(36);
    const filename = `${slugifyFileSegment(title)}-${nowTag}.task.json`;
    const tmpPath = path.join(resolvedCfg.inboxDir, `.ldca-${randomBytes(5).toString("hex")}.tmp`);
    const targetPath = path.join(resolvedCfg.inboxDir, filename);

    const payload = {
      kind: "task",
      title,
      prompt,
      agent,
      labels,
      priority: effectivePriority,
      verify: verifyParsed.data,
      approvalRequired: Boolean(body.approvalRequired),
    };
    writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + "\n", "utf8");
    renameSync(tmpPath, targetPath);

    const status = await probeDaemonStatus(ldcaHome);
    return c.json({
      ok: true,
      filename,
      filePath: targetPath,
      priority: effectivePriority,
      daemonRunning: status.running,
    });
  });

  app.post("/api/workspaces/:id/configure-hook", async (c) => {
    const ws = await resolveWs(ldcaHome, c.req.param("id"));
    if (!ws) return c.json({ error: "Workspace not found" }, 404);
    const { daemon, error: daemonErr } = await loadSafeDaemonConfig(ldcaHome);
    if (!daemon) return c.json({ error: daemonErr ?? "Failed to load daemon config" }, 500);

    const body = (await c.req.json().catch(() => ({}))) as {
      provider?: "github" | "gitlab" | "generic";
      hookId?: string;
      label?: string;
      cooldownMs?: number;
      defaultAgent?: string;
      approvalRequired?: boolean;
    };
    const provider = body.provider ?? "github";
    if (!["github", "gitlab", "generic"].includes(provider)) {
      return c.json({ error: `Unsupported provider "${provider}"` }, 400);
    }
    const hookId = slugifyFileSegment(body.hookId?.trim() || provider);
    const targetLabel = body.label?.trim() || "agent-ready";
    const cooldownMs =
      typeof body.cooldownMs === "number" && Number.isFinite(body.cooldownMs) && body.cooldownMs >= 0
        ? Math.round(body.cooldownMs)
        : 300_000;
    const approvalRequired = body.approvalRequired !== false;

    const existingNames = CONFIG_CANDIDATES.filter((f) => existsSync(path.join(ws.inputDir, f)));
    if (existingNames.length !== 1) {
      return c.json({ error: "Expected exactly one workspace config file (ldca.yaml/yml/json)" }, 400);
    }
    const cfgName = existingNames[0]!;
    const cfgPath = path.join(ws.inputDir, cfgName);
    const isJson = cfgName.endsWith(".json");
    const prevRaw = readFileSync(cfgPath, "utf8");
    const doc = (isJson ? JSON.parse(prevRaw) : parseYaml(prevRaw)) as Record<string, unknown>;

    const hooksObj =
      doc.hooks && typeof doc.hooks === "object" && !Array.isArray(doc.hooks)
        ? { ...(doc.hooks as Record<string, unknown>) }
        : {};
    hooksObj[hookId] = {
      source: `webhook:${provider}`,
      verifier: provider,
      maxBodyBytes: 1_048_576,
    };
    doc.hooks = hooksObj;

    const rulesArr = Array.isArray(doc.rules) ? [...(doc.rules as Array<Record<string, unknown>>)] : [];
    const ruleId =
      provider === "github"
        ? "github-labeled-issue"
        : provider === "gitlab"
          ? "gitlab-labeled-issue"
          : `generic-${hookId}`;
    const defaultAgent =
      body.defaultAgent?.trim() ||
      (doc.defaults && typeof doc.defaults === "object"
        ? String((doc.defaults as { agent?: string }).agent ?? "demo-builder")
        : "demo-builder");

    const newRule: Record<string, unknown> =
      provider === "github"
        ? {
            id: ruleId,
            enabled: true,
            source: "webhook:github",
            match: { action: "labeled", "label.name": targetLabel },
            dedupeField: "issue.number",
            cooldownMs,
            priority: 3,
            defaultAgent,
            promptTemplate: "Handle GitHub issue #{{issue.number}}: {{issue.title}}\n\n{{issue.body}}",
            approvalRequired,
          }
        : provider === "gitlab"
          ? {
              id: ruleId,
              enabled: true,
              source: "webhook:gitlab",
              match: { object_kind: "issue" },
              dedupeField: "object_attributes.iid",
              cooldownMs,
              priority: 3,
              defaultAgent,
              promptTemplate:
                "Handle GitLab issue #{{object_attributes.iid}}: {{object_attributes.title}}\n\n{{object_attributes.description}}",
              approvalRequired,
            }
          : {
              id: ruleId,
              enabled: true,
              source: "webhook:generic",
              match: { kind: "task" },
              cooldownMs: 0,
              priority: 5,
              defaultAgent,
              approvalRequired,
            };

    const existingRuleIdx = rulesArr.findIndex((r) => r.id === ruleId);
    if (existingRuleIdx >= 0) rulesArr[existingRuleIdx] = newRule;
    else rulesArr.push(newRule);
    doc.rules = rulesArr;

    const tmpPath = path.join(ws.inputDir, `.ldca-cfg-${randomBytes(6).toString("hex")}.tmp`);
    const nextText = isJson ? JSON.stringify(doc, null, 2) + "\n" : stringifyYaml(doc, { indent: 2 });
    writeFileSync(tmpPath, nextText, "utf8");
    renameSync(tmpPath, cfgPath);

    let loaded;
    try {
      loaded = await loadAndResolveWorkspaceConfig({
        daemon,
        inputDir: ws.inputDir,
        workspaceId: ws.id,
      });
    } catch (err) {
      writeFileSync(cfgPath, prevRaw, "utf8");
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }

    const db = openOfflineDb(ldcaHome)!;
    try {
      const updated: WorkspaceRecord = {
        ...ws,
        configPath: loaded.configPath,
        activeConfigHash: loaded.configHash,
        approvedCapsJson: JSON.stringify(loaded.capabilities),
        status: ws.status === "paused" ? "paused" : "active",
        statusDetail: null,
      };
      await db.registry.upsertWorkspace(updated);
      await db.forWorkspace(ws.id).saveConfigSnapshot(loaded.configHash, JSON.stringify(loaded));
    } finally {
      db.close();
    }

    await callControlApi(ldcaHome, "POST", "/daemon/reload").catch(() => null);
    return c.json({ ok: true, hookId, ruleId, hooks: loaded.hooks });
  });

  app.post("/api/workspaces/:id/hook-secret", async (c) => {
    const ws = await resolveWs(ldcaHome, c.req.param("id"));
    if (!ws) return c.json({ error: "Workspace not found" }, 404);
    const body = (await c.req.json().catch(() => ({}))) as { hookId?: string; secret?: string };
    const hookId = slugifyFileSegment(body.hookId ?? "");
    const secret = body.secret?.trim() ?? "";
    if (!hookId || !secret) {
      return c.json({ error: "Both hookId and secret are required" }, 400);
    }
    const db = openOfflineDb(ldcaHome)!;
    try {
      const authManager = new AuthSessionManager(db, ldcaHome, ws.id);
      const saved = authManager.setToken(`hook:${hookId}`, "bearer", secret, { scope: ws.id });
      return c.json({
        ok: true,
        hookId,
        version: saved.version,
        expiresAt: saved.expiresAt,
      });
    } finally {
      db.close();
    }
  });

  app.post("/api/workspaces/:id/test-hook", async (c) => {
    const ws = await resolveWs(ldcaHome, c.req.param("id"));
    if (!ws) return c.json({ error: "Workspace not found" }, 404);
    const { daemon, error: daemonErr } = await loadSafeDaemonConfig(ldcaHome);
    if (!daemon) return c.json({ error: daemonErr ?? "Failed to load daemon config" }, 500);

    const body = (await c.req.json().catch(() => ({}))) as {
      hookId?: string;
      label?: string;
    };
    const hookId = body.hookId?.trim() ?? "";
    if (!hookId) return c.json({ error: "hookId is required" }, 400);

    const resolvedCfg = await loadAndResolveWorkspaceConfig({
      daemon,
      inputDir: ws.inputDir,
      workspaceId: ws.id,
    });
    const hookCfg = resolvedCfg.hooks[hookId];
    if (!hookCfg) {
      return c.json(
        { error: `Hook "${hookId}" is not configured in ldca.yaml yet. Click "Save Hook Config" first.` },
        400
      );
    }

    const db = openOfflineDb(ldcaHome)!;
    let secret: string | null = null;
    try {
      const authManager = new AuthSessionManager(db, ldcaHome, ws.id);
      const tok = await authManager.getValidToken(
        {
          name: `hook:${hookId}`,
          enabled: true,
          mode: "gateway",
          transport: "http",
          headers: {},
          args: [],
          env: {},
          allowedTools: [],
          auth: { strategy: "bearer", refreshSkewSec: 0 },
        },
        Date.now(),
        ws.id
      );
      secret = tok?.ok ? tok.token : null;
    } finally {
      db.close();
    }

    if (!secret) {
      return c.json(
        { error: `No vault secret saved for hook "${hookId}". Save a secret first.` },
        400
      );
    }

    const deliveryId = `ldca-ping-${randomUUID()}`;
    const label = body.label?.trim() || "agent-ready";
    const samplePayload =
      hookCfg.verifier === "github"
        ? {
            action: "labeled",
            label: { name: label },
            issue: {
              number: Math.floor(Date.now() % 100_000),
              title: "LDCA UI webhook test ping",
              body: "Signed end-to-end test delivery sent from LDCA Control UI.",
            },
          }
        : hookCfg.verifier === "gitlab"
          ? {
              object_kind: "issue",
              object_attributes: {
                iid: Math.floor(Date.now() % 100_000),
                title: "LDCA UI webhook test ping",
                description: "Signed end-to-end test delivery sent from LDCA Control UI.",
                labels: [{ title: label }],
              },
            }
          : {
              kind: "task",
              title: "LDCA UI generic webhook test ping",
              prompt: "Signed end-to-end test delivery sent from LDCA Control UI.",
              labels: [label],
            };

    const rawBytes = new TextEncoder().encode(JSON.stringify(samplePayload));
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (hookCfg.verifier === "github") {
      headers["x-github-event"] = "issues";
      headers["x-github-delivery"] = deliveryId;
      headers["x-hub-signature-256"] = `sha256=${await hmacSha256Hex(secret, rawBytes)}`;
    } else if (hookCfg.verifier === "gitlab") {
      headers["x-gitlab-event"] = "Issue Hook";
      headers["x-gitlab-event-uuid"] = deliveryId;
      headers["x-gitlab-token"] = secret;
    } else if (hookCfg.verifier === "slack") {
      const ts = String(Math.floor(Date.now() / 1000));
      const base = new TextEncoder().encode(`v0:${ts}:`);
      const combined = new Uint8Array(base.byteLength + rawBytes.byteLength);
      combined.set(base, 0);
      combined.set(rawBytes, base.byteLength);
      headers["x-slack-request-timestamp"] = ts;
      headers["x-slack-request-id"] = deliveryId;
      headers["x-slack-signature"] = `v0=${await hmacSha256Hex(secret, combined)}`;
    } else {
      const ts = String(Math.floor(Date.now() / 1000));
      const prefix = new TextEncoder().encode(`${ts}.`);
      const combined = new Uint8Array(prefix.byteLength + rawBytes.byteLength);
      combined.set(prefix, 0);
      combined.set(rawBytes, prefix.byteLength);
      headers["x-ldca-timestamp"] = ts;
      headers["x-ldca-delivery"] = deliveryId;
      headers["x-ldca-signature"] = `sha256=${await hmacSha256Hex(secret, combined)}`;
    }

    const status = await probeDaemonStatus(ldcaHome);
    const hooksBase =
      opts.hooksBaseUrlOverride ??
      `http://${daemon.config.gateway.hooksHost}:${status.hooksPort ?? daemon.config.gateway.hooksPort}`;
    const targetUrl = `${hooksBase}/w/${encodeURIComponent(ws.id)}/hooks/${encodeURIComponent(hookId)}`;

    try {
      const res = await fetch(targetUrl, {
        method: "POST",
        headers,
        body: rawBytes,
      });
      const response = await res.json().catch(() => null);
      return c.json({
        ok: res.ok,
        status: res.status,
        verifier: hookCfg.verifier,
        targetUrl,
        response,
      });
    } catch (err) {
      return c.json(
        {
          ok: false,
          status: 0,
          verifier: hookCfg.verifier,
          targetUrl,
          error: `Could not reach hooks listener (${targetUrl}): ${err instanceof Error ? err.message : String(err)}. Is the daemon running?`,
        },
        502
      );
    }
  });
}
