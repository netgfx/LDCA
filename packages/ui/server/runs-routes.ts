import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { Hono } from "hono";
import {
  DaemonConfigSchema,
  type StoredTaskRecord,
  type WorkspaceRecord,
} from "@ldca/contracts";
import { FactoryDatabase } from "@ldca/gateway";
import { parseYaml, stringifyYaml } from "@ldca/triggers";
import { callControlApi } from "./daemon-client.js";

const execFileAsync = promisify(execFile);
const SAFE_FILENAME_RE = /^[a-zA-Z0-9._-]+$/;
const MAX_TEXT_BYTES = 256 * 1024;
const DAEMON_CONFIG_CANDIDATES = ["daemon.yaml", "daemon.yml", "daemon.json"] as const;

function openOfflineDb(ldcaHome: string): FactoryDatabase | null {
  const dbPath = path.join(ldcaHome, "factory.sqlite");
  if (!existsSync(dbPath)) return null;
  return new FactoryDatabase(dbPath);
}

function readTextCapped(filePath: string): string | null {
  if (!existsSync(filePath)) return null;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return null;
    const raw = readFileSync(filePath, "utf8");
    if (raw.length > MAX_TEXT_BYTES) {
      return raw.slice(0, MAX_TEXT_BYTES) + "\n\n[truncated at 256 KiB]";
    }
    return raw;
  } catch {
    return null;
  }
}

function isInsideDir(baseDir: string, targetPath: string): boolean {
  try {
    const baseReal = existsSync(baseDir) ? realpathSync.native(baseDir) : path.resolve(baseDir);
    const targetReal = existsSync(targetPath) ? realpathSync.native(targetPath) : path.resolve(targetPath);
    const b = process.platform === "win32" ? baseReal.toLowerCase() : baseReal;
    const t = process.platform === "win32" ? targetReal.toLowerCase() : targetReal;
    const rel = path.relative(b, t);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

function findBundleDir(ws: WorkspaceRecord, task: StoredTaskRecord): string | null {
  if (!ws.outputDir) return null;
  const id6 = ws.id.replace(/^ws_/, "").slice(-6).toLowerCase();
  const day = (task.envelope?.createdAt ?? task.updatedAt).slice(0, 10);
  const candidates = [
    path.resolve(ws.outputDir, `${ws.slug}--${id6}`, day, task.id),
    path.resolve(ws.outputDir, day, task.id),
  ];
  for (const dir of candidates) {
    if (existsSync(dir) && statSync(dir).isDirectory() && isInsideDir(ws.outputDir, dir)) {
      return dir;
    }
  }
  return null;
}

async function resolveTaskAndWorkspace(
  ldcaHome: string,
  taskId: string,
  workspaceIdHint?: string
): Promise<{ workspace: WorkspaceRecord; task: StoredTaskRecord; events: unknown[]; artifacts: unknown[] } | null> {
  const db = openOfflineDb(ldcaHome);
  if (!db) return null;
  try {
    const allWs = await db.registry.listWorkspaces();
    const targets = workspaceIdHint
      ? allWs.filter((w) => w.id === workspaceIdHint || w.slug === workspaceIdHint)
      : allWs;
    for (const ws of targets) {
      const store = db.forWorkspace(ws.id);
      const task = await store.getTask(taskId);
      if (task) {
        return {
          workspace: ws,
          task,
          events: await store.listEvents(task.id),
          artifacts: await store.listArtifacts(task.id),
        };
      }
    }
    return null;
  } finally {
    db.close();
  }
}

async function loadGitRefDiff(repoDir: string, taskId: string) {
  if (!repoDir || !existsSync(path.join(repoDir, ".git"))) {
    return { available: false, refName: null, commitSha: null, stat: "", diff: "" };
  }
  const safeTaskId = taskId.replace(/[^a-zA-Z0-9._-]/g, "-");
  const refName = `refs/ldca/${safeTaskId}`;
  try {
    const { stdout: shaOut } = await execFileAsync(
      "git",
      ["-C", repoDir, "rev-parse", "--verify", refName],
      { timeout: 5_000 }
    );
    const commitSha = shaOut.trim();
    const [{ stdout: statOut }, { stdout: diffOut }] = await Promise.all([
      execFileAsync("git", ["-C", repoDir, "diff", "--stat", `HEAD..${refName}`], {
        timeout: 10_000,
      }).catch(() => ({ stdout: "" })),
      execFileAsync("git", ["-C", repoDir, "diff", "--no-color", `HEAD..${refName}`], {
        timeout: 15_000,
        maxBuffer: 2 * 1024 * 1024,
      }).catch(() => ({ stdout: "" })),
    ]);
    return {
      available: true,
      refName,
      commitSha,
      stat: statOut.trim(),
      diff:
        diffOut.length > MAX_TEXT_BYTES
          ? diffOut.slice(0, MAX_TEXT_BYTES) + "\n\n[diff truncated at 256 KiB]"
          : diffOut,
    };
  } catch {
    return { available: false, refName, commitSha: null, stat: "", diff: "" };
  }
}

function contentTypeForArtifact(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".html" || ext === ".htm") return "text/html; charset=utf-8";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".svg") return "image/svg+xml";
  if (ext === ".json") return "application/json; charset=utf-8";
  if (ext === ".md" || ext === ".txt" || ext === ".log" || ext === ".diff") return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

export function mountRunsAndSettingsRoutes(app: Hono, ldcaHome: string) {
  app.get("/api/runs/:taskId", async (c) => {
    const taskId = c.req.param("taskId");
    const wsHint = c.req.query("workspaceId") || undefined;
    const found = await resolveTaskAndWorkspace(ldcaHome, taskId, wsHint);
    if (!found) return c.json({ error: "Task not found" }, 404);

    const bundleDir = findBundleDir(found.workspace, found.task);
    let logsText: string | null = null;
    let manifest: Record<string, unknown> | null = null;
    let summaryText: string | null = null;
    let bundleArtifacts: string[] = [];
    let screenshots: string[] = [];
    let htmlPreviewFile: string | null = null;

    if (bundleDir) {
      logsText = readTextCapped(path.join(bundleDir, "logs.txt"));
      summaryText = readTextCapped(path.join(bundleDir, "summary.md"));
      const manifestRaw = readTextCapped(path.join(bundleDir, "manifest.json"));
      if (manifestRaw) {
        try {
          manifest = JSON.parse(manifestRaw) as Record<string, unknown>;
        } catch {
          manifest = null;
        }
      }
      const artDir = path.join(bundleDir, "artifacts");
      if (existsSync(artDir) && statSync(artDir).isDirectory()) {
        bundleArtifacts = readdirSync(artDir).filter((f) => SAFE_FILENAME_RE.test(f));
        htmlPreviewFile = bundleArtifacts.find((f) => /\.html?$/i.test(f)) ?? null;
      }
      const shotDir = path.join(bundleDir, "screenshots");
      if (existsSync(shotDir) && statSync(shotDir).isDirectory()) {
        screenshots = readdirSync(shotDir).filter(
          (f) => SAFE_FILENAME_RE.test(f) && /\.(png|jpe?g|webp)$/i.test(f)
        );
      }
    }

    const gitDiff = await loadGitRefDiff(found.workspace.inputDir, found.task.id);

    return c.json({
      task: { ...found.task, workspaceSlug: found.workspace.slug },
      workspace: {
        id: found.workspace.id,
        slug: found.workspace.slug,
        inputDir: found.workspace.inputDir,
        outputDir: found.workspace.outputDir,
      },
      events: found.events,
      dbArtifacts: found.artifacts,
      bundle: bundleDir
        ? {
            dir: bundleDir,
            logsText,
            manifest,
            summaryText,
            artifacts: bundleArtifacts,
            screenshots,
            htmlPreviewFile,
          }
        : null,
      gitDiff,
    });
  });

  app.get("/api/runs/:taskId/artifact/:filename", async (c) => {
    const taskId = c.req.param("taskId");
    const filename = c.req.param("filename");
    if (!SAFE_FILENAME_RE.test(filename) || filename.includes("..")) {
      return c.json({ error: "Invalid artifact filename" }, 400);
    }
    const found = await resolveTaskAndWorkspace(ldcaHome, taskId, c.req.query("workspaceId") || undefined);
    if (!found) return c.json({ error: "Task not found" }, 404);
    const bundleDir = findBundleDir(found.workspace, found.task);
    if (!bundleDir) return c.json({ error: "Bundle not found" }, 404);

    const artDir = path.join(bundleDir, "artifacts");
    const target = path.resolve(artDir, filename);
    if (!isInsideDir(artDir, target) || !existsSync(target) || !statSync(target).isFile()) {
      return c.json({ error: "Artifact not found" }, 404);
    }

    const bytes = readFileSync(target);
    const ct = contentTypeForArtifact(filename);
    const headers: Record<string, string> = {
      "Content-Type": ct,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    };
    if (ct.startsWith("text/html")) {
      // Strict sandbox CSP so even direct navigation cannot execute scripts or access UI origin.
      headers["Content-Security-Policy"] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:;";
    }
    return c.body(bytes, 200, headers);
  });

  app.get("/api/runs/:taskId/screenshot/:filename", async (c) => {
    const taskId = c.req.param("taskId");
    const filename = c.req.param("filename");
    if (!SAFE_FILENAME_RE.test(filename) || filename.includes("..")) {
      return c.json({ error: "Invalid screenshot filename" }, 400);
    }
    const found = await resolveTaskAndWorkspace(ldcaHome, taskId, c.req.query("workspaceId") || undefined);
    if (!found) return c.json({ error: "Task not found" }, 404);
    const bundleDir = findBundleDir(found.workspace, found.task);
    if (!bundleDir) return c.json({ error: "Bundle not found" }, 404);

    const shotDir = path.join(bundleDir, "screenshots");
    const target = path.resolve(shotDir, filename);
    if (!isInsideDir(shotDir, target) || !existsSync(target) || !statSync(target).isFile()) {
      return c.json({ error: "Screenshot not found" }, 404);
    }

    return c.body(readFileSync(target), 200, {
      "Content-Type": contentTypeForArtifact(filename),
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    });
  });

  app.post("/api/runs/:taskId/approve", async (c) => {
    const taskId = c.req.param("taskId");
    const wsHint = c.req.query("workspaceId") || undefined;
    const qp = wsHint ? `?workspaceId=${encodeURIComponent(wsHint)}` : "";
    const apiRes = await callControlApi(ldcaHome, "POST", `/tasks/${encodeURIComponent(taskId)}/approve${qp}`);
    if (apiRes) return c.json(apiRes.data ?? {}, apiRes.status as 200 | 404 | 409);

    const found = await resolveTaskAndWorkspace(ldcaHome, taskId, wsHint);
    if (!found) return c.json({ error: "Task not found" }, 404);
    if (found.task.state !== "awaiting_review") {
      return c.json({ error: `Task state is "${found.task.state}", not awaiting_review` }, 409);
    }
    const db = openOfflineDb(ldcaHome)!;
    try {
      const store = db.forWorkspace(found.workspace.id);
      const ok = await store.transitionTask({
        taskId: found.task.id,
        leaseEpoch: found.task.leaseEpoch,
        allowedFrom: ["awaiting_review"],
        toState: "completed",
        message: "Approved by operator",
      });
      if (!ok) return c.json({ error: "Task state changed concurrently" }, 409);
      return c.json({ task: await store.getTask(found.task.id) });
    } finally {
      db.close();
    }
  });

  app.post("/api/runs/:taskId/cancel", async (c) => {
    const taskId = c.req.param("taskId");
    const wsHint = c.req.query("workspaceId") || undefined;
    const qp = wsHint ? `?workspaceId=${encodeURIComponent(wsHint)}` : "";
    const apiRes = await callControlApi(ldcaHome, "POST", `/tasks/${encodeURIComponent(taskId)}/cancel${qp}`);
    if (apiRes) return c.json(apiRes.data ?? {}, apiRes.status as 200 | 404 | 409);

    const found = await resolveTaskAndWorkspace(ldcaHome, taskId, wsHint);
    if (!found) return c.json({ error: "Task not found" }, 404);
    const db = openOfflineDb(ldcaHome)!;
    try {
      const updated = await db.forWorkspace(found.workspace.id).requestCancel(found.task.id, {
        message: "Cancelled / rejected by operator",
      });
      if (!updated) return c.json({ error: "Task not found" }, 404);
      return c.json({ task: updated });
    } finally {
      db.close();
    }
  });

  // --- Daemon Settings (daemon.yaml) ---

  app.get("/api/settings/daemon", (c) => {
    let foundPath: string | null = null;
    for (const f of DAEMON_CONFIG_CANDIDATES) {
      const cand = path.join(ldcaHome, f);
      if (existsSync(cand)) {
        foundPath = cand;
        break;
      }
    }

    let rawObj: Record<string, unknown> = {};
    let parseError: string | null = null;
    if (foundPath) {
      try {
        const text = readFileSync(foundPath, "utf8");
        rawObj = (foundPath.endsWith(".json") ? JSON.parse(text) : parseYaml(text)) as Record<string, unknown>;
      } catch (err) {
        parseError = err instanceof Error ? err.message : String(err);
      }
    }

    const parsed = DaemonConfigSchema.safeParse(rawObj);
    const config = parsed.success ? parsed.data : DaemonConfigSchema.parse({});
    return c.json({
      ldcaHome,
      configPath: foundPath ?? path.join(ldcaHome, "daemon.yaml"),
      exists: foundPath !== null,
      config,
      yaml: stringifyYaml(config, { indent: 2 }),
      parseError: parseError ?? (parsed.success ? null : parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")),
    });
  });

  app.post("/api/settings/daemon", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      config?: unknown;
      rawYaml?: string;
    };

    let candidate: unknown = body.config;
    if (typeof body.rawYaml === "string") {
      try {
        candidate = parseYaml(body.rawYaml);
      } catch (err) {
        return c.json({ error: `YAML parse error: ${err instanceof Error ? err.message : String(err)}` }, 400);
      }
    }

    const parsed = DaemonConfigSchema.safeParse(candidate);
    if (!parsed.success) {
      return c.json(
        {
          error: parsed.error.issues
            .map((i) => `${i.path.join(".") || "daemon"}: ${i.message}`)
            .join("; "),
        },
        400
      );
    }

    mkdirSync(ldcaHome, { recursive: true });
    let targetPath = path.join(ldcaHome, "daemon.yaml");
    for (const f of DAEMON_CONFIG_CANDIDATES) {
      const cand = path.join(ldcaHome, f);
      if (existsSync(cand)) {
        targetPath = cand;
        break;
      }
    }

    const formatted = targetPath.endsWith(".json")
      ? JSON.stringify(parsed.data, null, 2) + "\n"
      : stringifyYaml(parsed.data, { indent: 2 });
    const tmpPath = path.join(ldcaHome, `.daemon-cfg-${randomBytes(5).toString("hex")}.tmp`);
    writeFileSync(tmpPath, formatted, "utf8");
    renameSync(tmpPath, targetPath);

    const reloadRes = await callControlApi(ldcaHome, "POST", "/daemon/reload").catch(() => null);
    return c.json({
      ok: true,
      configPath: targetPath,
      config: parsed.data,
      yaml: stringifyYaml(parsed.data, { indent: 2 }),
      reloadedDaemon: Boolean(reloadRes?.ok),
    });
  });
}
