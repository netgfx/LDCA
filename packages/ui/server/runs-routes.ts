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
  buildRestartTaskEnvelope,
  DaemonConfigSchema,
  sanitizeArtifactRelPath,
  TaskQuestionAnswerInputSchema,
  TaskRestartRequestSchema,
  type ResolvedWorkspaceConfig,
  type StoredTaskRecord,
  type WorkspaceRecord,
} from "@ldca/contracts";
import { FactoryDatabase } from "@ldca/gateway";
import { parseYaml, stringifyYaml } from "@ldca/triggers";
import { parseAgentActivity, type AgentActivityFeed } from "../src/agent-activity.js";
import { callControlApi } from "./daemon-client.js";

const execFileAsync = promisify(execFile);
const SAFE_FILENAME_RE = /^[a-zA-Z0-9._-]+$/;
const MAX_TEXT_BYTES = 256 * 1024;
const LOG_HEAD_BYTES = 16 * 1024;
const LOG_TAIL_BYTES = MAX_TEXT_BYTES - LOG_HEAD_BYTES;
const MAX_PARSE_LOG_BYTES = 8 * 1024 * 1024;
const DAEMON_CONFIG_CANDIDATES = ["daemon.yaml", "daemon.yml", "daemon.json"] as const;

export interface AgentRunResultSummary {
  text: string;
  isError: boolean;
  model: string | null;
  numTurns: number | null;
  durationMs: number | null;
  totalCostUsd: number | null;
  stopReason: string | null;
  untrackedFiles: string[];
}

function openOfflineDb(ldcaHome: string): FactoryDatabase | null {
  const dbPath = path.join(ldcaHome, "factory.sqlite");
  if (!existsSync(dbPath)) return null;
  return new FactoryDatabase(dbPath);
}

function loadLiveActivity(bundleDir: string): AgentActivityFeed {
  const livePath = path.join(bundleDir, "live.log");
  const logsPath = path.join(bundleDir, "logs.txt");
  const candidates: Array<{ file: string; source: "live.log" | "logs.txt"; isLive: boolean }> = [
    { file: livePath, source: "live.log", isLive: true },
    { file: logsPath, source: "logs.txt", isLive: false },
  ];
  for (const cand of candidates) {
    if (!existsSync(cand.file)) continue;
    try {
      const st = statSync(cand.file);
      if (!st.isFile() || st.size === 0) continue;
      if (st.size > MAX_PARSE_LOG_BYTES) {
        return { isLive: cand.isLive, source: cand.source, bytes: st.size, totalItems: 0, items: [] };
      }
      const raw = readFileSync(cand.file, "utf8");
      const parsed = parseAgentActivity(raw, { maxItems: 120 });
      return {
        isLive: cand.isLive,
        source: cand.source,
        bytes: st.size,
        totalItems: parsed.totalItems,
        items: parsed.items,
      };
    } catch {
      continue;
    }
  }
  return { isLive: false, source: null, bytes: 0, totalItems: 0, items: [] };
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

function extractAgentResultFromLogs(raw: string): AgentRunResultSummary | null {
  const lines = raw.split(/\r?\n/);
  let resultIdx = -1;
  let resultObj: Record<string, unknown> | null = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = lines[i]!.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (obj.type === "result" && typeof obj.result === "string") {
        resultObj = obj;
        resultIdx = i;
        break;
      }
    } catch {
      // skip non-JSON or truncated line
    }
  }
  if (!resultObj) return null;

  const modelUsage =
    resultObj.modelUsage && typeof resultObj.modelUsage === "object"
      ? Object.keys(resultObj.modelUsage as Record<string, unknown>)
      : [];
  const untrackedFiles: string[] = [];
  for (let i = resultIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("[stderr]") || line.startsWith("=== ")) break;
    const match = line.match(/^(?:\?\?|[MADRCU][ MADRCU]|[ ][MADRCU])\s+(.+)$/);
    if (match?.[1]) {
      untrackedFiles.push(match[1].trim());
    }
  }

  return {
    text: resultObj.result as string,
    isError: Boolean(resultObj.is_error),
    model: modelUsage[0] ?? null,
    numTurns: typeof resultObj.num_turns === "number" ? resultObj.num_turns : null,
    durationMs: typeof resultObj.duration_ms === "number" ? resultObj.duration_ms : null,
    totalCostUsd: typeof resultObj.total_cost_usd === "number" ? resultObj.total_cost_usd : null,
    stopReason: typeof resultObj.stop_reason === "string" ? resultObj.stop_reason : null,
    untrackedFiles,
  };
}

function readLogsBundle(filePath: string): {
  logsText: string | null;
  logsTotalBytes: number;
  logsTruncated: boolean;
  agentResult: AgentRunResultSummary | null;
} {
  if (!existsSync(filePath)) {
    return { logsText: null, logsTotalBytes: 0, logsTruncated: false, agentResult: null };
  }
  try {
    const st = statSync(filePath);
    if (!st.isFile()) {
      return { logsText: null, logsTotalBytes: 0, logsTruncated: false, agentResult: null };
    }
    if (st.size > MAX_PARSE_LOG_BYTES) {
      return {
        logsText: `[logs.txt is ${(st.size / (1024 * 1024)).toFixed(2)} MiB — exceeds ${MAX_PARSE_LOG_BYTES / (1024 * 1024)} MiB inline viewer limit]`,
        logsTotalBytes: st.size,
        logsTruncated: true,
        agentResult: null,
      };
    }
    const raw = readFileSync(filePath, "utf8");
    const totalBytes = Buffer.byteLength(raw, "utf8");
    const agentResult = extractAgentResultFromLogs(raw);
    if (raw.length <= MAX_TEXT_BYTES) {
      return { logsText: raw, logsTotalBytes: totalBytes, logsTruncated: false, agentResult };
    }
    let headEnd = LOG_HEAD_BYTES;
    const headNl = raw.indexOf("\n", headEnd);
    if (headNl !== -1 && headNl - headEnd < 4096) headEnd = headNl;
    let tailStart = raw.length - LOG_TAIL_BYTES;
    const tailNl = raw.indexOf("\n", tailStart);
    if (tailNl !== -1 && tailNl < raw.length - 1024) tailStart = tailNl + 1;
    const omitted = Math.max(0, tailStart - headEnd);
    const logsText =
      raw.slice(0, headEnd) +
      `\n\n[... ${omitted.toLocaleString()} bytes omitted from middle of logs.txt (showing head + tail so final output and stderr are kept) ...]\n\n` +
      raw.slice(tailStart);
    return { logsText, logsTotalBytes: totalBytes, logsTruncated: true, agentResult };
  } catch {
    return { logsText: null, logsTotalBytes: 0, logsTruncated: false, agentResult: null };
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

function readConfiguredGitMode(ldcaHome: string): "worktree" | "isolated-ref" {
  for (const f of DAEMON_CONFIG_CANDIDATES) {
    const cand = path.join(ldcaHome, f);
    if (!existsSync(cand)) continue;
    try {
      const text = readFileSync(cand, "utf8");
      const rawObj = (cand.endsWith(".json") ? JSON.parse(text) : parseYaml(text)) as Record<string, unknown>;
      const parsed = DaemonConfigSchema.safeParse(rawObj);
      if (parsed.success) return parsed.data.runtime.gitMode;
    } catch {
      return "worktree";
    }
  }
  return "worktree";
}

async function loadGitRefDiff(
  repoDir: string,
  taskId: string,
  ldcaHome: string,
  events: unknown[]
) {
  const gitMode = readConfiguredGitMode(ldcaHome);
  let branchName: string | null = null;
  let worktreeDir: string | null = null;
  let patchApplied = false;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i] as { source?: string; data?: Record<string, unknown> } | undefined;
    if (ev?.source === "gateway" && typeof ev.data?.worktreeDir === "string") {
      worktreeDir = ev.data.worktreeDir;
      branchName = typeof ev.data.branchName === "string" ? ev.data.branchName : null;
      patchApplied = Boolean(ev.data.patchApplied);
      break;
    }
  }
  const worktreeExists = worktreeDir ? existsSync(worktreeDir) : false;

  if (!repoDir || !existsSync(path.join(repoDir, ".git"))) {
    return {
      available: false,
      refName: null,
      commitSha: null,
      stat: "",
      diff: "",
      gitMode,
      branchName,
      worktreeDir: worktreeExists ? worktreeDir : null,
      patchApplied,
    };
  }
  const safeTaskId = taskId.replace(/[^a-zA-Z0-9._-]/g, "-");
  const refName = `refs/ldca/${safeTaskId}`;
  try {
    const { stdout: shaOut } = await execFileAsync(
      "git",
      ["-C", repoDir, "rev-parse", "--verify", refName],
      { timeout: 5_000, windowsHide: true }
    );
    const commitSha = shaOut.trim();
    const [{ stdout: statOut }, { stdout: diffOut }] = await Promise.all([
      execFileAsync("git", ["-C", repoDir, "diff", "--stat", `HEAD..${refName}`], {
        timeout: 10_000,
        windowsHide: true,
      }).catch(() => ({ stdout: "" })),
      execFileAsync("git", ["-C", repoDir, "diff", "--no-color", `HEAD..${refName}`], {
        timeout: 15_000,
        windowsHide: true,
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
      gitMode,
      branchName,
      worktreeDir: worktreeExists ? worktreeDir : null,
      patchApplied,
    };
  } catch {
    return {
      available: false,
      refName,
      commitSha: null,
      stat: "",
      diff: "",
      gitMode,
      branchName,
      worktreeDir: worktreeExists ? worktreeDir : null,
      patchApplied,
    };
  }
}

function listArtifactsRecursive(baseDir: string, maxEntries = 200, maxDepth = 8): string[] {
  const out: string[] = [];
  function walk(dir: string, prefix: string, depth: number) {
    if (depth > maxDepth || out.length >= maxEntries) return;
    let items: string[];
    try {
      items = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of items) {
      if (out.length >= maxEntries) break;
      if (name === "." || name === "..") continue;
      const full = path.join(dir, name);
      if (!isInsideDir(baseDir, full)) continue;
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      const rel = prefix ? `${prefix}/${name}` : name;
      if (st.isDirectory()) {
        walk(full, rel, depth + 1);
      } else if (st.isFile()) {
        out.push(rel);
      }
    }
  }
  walk(baseDir, "", 0);
  return out;
}

function contentTypeForArtifact(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".html" || ext === ".htm") return "text/html; charset=utf-8";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".svg") return "image/svg+xml";
  if (ext === ".json") return "application/json; charset=utf-8";
  if (ext === ".md" || ext === ".txt" || ext === ".log" || ext === ".diff" || ext === ".patch") return "text/plain; charset=utf-8";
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
    let logsTotalBytes = 0;
    let logsTruncated = false;
    let agentResult: AgentRunResultSummary | null = null;
    let liveActivity: AgentActivityFeed = { isLive: false, source: null, bytes: 0, totalItems: 0, items: [] };
    let manifest: Record<string, unknown> | null = null;
    let summaryText: string | null = null;
    let bundleArtifacts: string[] = [];
    let uncommittedManifest: Record<string, unknown> | null = null;
    let screenshots: string[] = [];
    let htmlPreviewFile: string | null = null;

    if (bundleDir) {
      liveActivity = loadLiveActivity(bundleDir);
      const logInfo = readLogsBundle(path.join(bundleDir, "logs.txt"));
      logsText = logInfo.logsText;
      logsTotalBytes = logInfo.logsTotalBytes;
      logsTruncated = logInfo.logsTruncated;
      agentResult = logInfo.agentResult;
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
        bundleArtifacts = listArtifactsRecursive(artDir);
        htmlPreviewFile =
          bundleArtifacts.find((f) => !f.includes("/") && /\.html?$/i.test(f)) ?? null;
        const uncommittedRaw = readTextCapped(path.join(artDir, "uncommitted-manifest.json"));
        if (uncommittedRaw) {
          try {
            uncommittedManifest = JSON.parse(uncommittedRaw) as Record<string, unknown>;
          } catch {
            uncommittedManifest = null;
          }
        }
      }
      const shotDir = path.join(bundleDir, "screenshots");
      if (existsSync(shotDir) && statSync(shotDir).isDirectory()) {
        screenshots = readdirSync(shotDir).filter(
          (f) => SAFE_FILENAME_RE.test(f) && /\.(png|jpe?g|webp)$/i.test(f)
        );
      }
    }

    const gitDiff = await loadGitRefDiff(found.workspace.inputDir, found.task.id, ldcaHome, found.events);
    let questions: unknown[] = [];
    const qDb = openOfflineDb(ldcaHome);
    if (qDb) {
      try {
        questions = qDb.questions.listQuestionsForTask(found.workspace.id, found.task.id);
      } finally {
        qDb.close();
      }
    }

    return c.json({
      task: { ...found.task, workspaceSlug: found.workspace.slug },
      workspace: {
        id: found.workspace.id,
        slug: found.workspace.slug,
        inputDir: found.workspace.inputDir,
        outputDir: found.workspace.outputDir,
      },
      events: found.events,
      questions,
      dbArtifacts: found.artifacts,
      bundle: bundleDir
        ? {
            dir: bundleDir,
            logsText,
            logsTotalBytes,
            logsTruncated,
            agentResult,
            liveActivity,
            manifest,
            summaryText,
            artifacts: bundleArtifacts,
            uncommittedManifest,
            screenshots,
            htmlPreviewFile,
          }
        : null,
      gitDiff,
    });
  });

  app.get("/api/runs/:taskId/artifact-file", async (c) => {
    const taskId = c.req.param("taskId");
    const rawRel = c.req.query("path") ?? "";
    const download = c.req.query("download") === "1";
    let safeRel: string;
    try {
      safeRel = sanitizeArtifactRelPath(rawRel);
    } catch {
      return c.json({ error: "Invalid artifact relative path" }, 400);
    }
    const found = await resolveTaskAndWorkspace(ldcaHome, taskId, c.req.query("workspaceId") || undefined);
    if (!found) return c.json({ error: "Task not found" }, 404);
    const bundleDir = findBundleDir(found.workspace, found.task);
    if (!bundleDir) return c.json({ error: "Bundle not found" }, 404);

    const artDir = path.join(bundleDir, "artifacts");
    const target = path.resolve(artDir, safeRel);
    if (!isInsideDir(artDir, target) || !existsSync(target) || !statSync(target).isFile()) {
      return c.json({ error: "Artifact not found" }, 404);
    }

    const baseName = path.basename(safeRel);
    const bytes = readFileSync(target);
    const detectedCt = contentTypeForArtifact(baseName);
    const isActiveMarkup = detectedCt.startsWith("text/html") || detectedCt.startsWith("image/svg");
    const headers: Record<string, string> = {
      "Content-Type": !download && isActiveMarkup ? "text/plain; charset=utf-8" : detectedCt,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "sandbox; default-src 'none';",
    };
    if (download) {
      headers["Content-Disposition"] = `attachment; filename="${baseName.replace(/["\\\r\n]/g, "_")}"`;
    }
    return c.body(bytes, 200, headers);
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

  app.post("/api/runs/:taskId/answer", async (c) => {
    const taskId = c.req.param("taskId");
    const wsHint = c.req.query("workspaceId") || undefined;
    const qp = wsHint ? `?workspaceId=${encodeURIComponent(wsHint)}` : "";
    let rawBody: Record<string, unknown> = {};
    try {
      const parsedJson = (await c.req.json()) as unknown;
      if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
        return c.json({ error: "Answer payload must be a JSON object" }, 400);
      }
      rawBody = parsedJson as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const parsed = TaskQuestionAnswerInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") },
        400
      );
    }

    const apiRes = await callControlApi(
      ldcaHome,
      "POST",
      `/tasks/${encodeURIComponent(taskId)}/answer${qp}`,
      parsed.data
    );
    if (apiRes) return c.json(apiRes.data ?? {}, apiRes.status as 200 | 400 | 404 | 409);

    const found = await resolveTaskAndWorkspace(ldcaHome, taskId, wsHint);
    if (!found) return c.json({ error: "Task not found" }, 404);
    if (found.task.state !== "waiting_for_response") {
      return c.json({ error: `Task state is "${found.task.state}", not waiting_for_response` }, 409);
    }
    const db = openOfflineDb(ldcaHome)!;
    try {
      const answered = db.questions.answerAndRequeueTask({
        workspaceId: found.workspace.id,
        taskId: found.task.id,
        questionId: parsed.data.questionId,
        answer: parsed.data.answer,
        answeredBy: parsed.data.answeredBy ?? "operator",
        answerSource: "ui",
      });
      if (!answered) return c.json({ error: "No open question found for this task" }, 409);
      const updatedTask = await db.forWorkspace(found.workspace.id).getTask(found.task.id);
      return c.json({ ok: true, question: answered, task: updatedTask });
    } finally {
      db.close();
    }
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

  app.post("/api/runs/:taskId/restart", async (c) => {
    const taskId = c.req.param("taskId");
    const wsHint = c.req.query("workspaceId") || undefined;
    const qp = wsHint ? `?workspaceId=${encodeURIComponent(wsHint)}` : "";

    let rawBody: Record<string, unknown> = {};
    const rawText = await c.req.text();
    if (rawText.trim()) {
      try {
        const parsedJson = JSON.parse(rawText) as unknown;
        if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
          return c.json({ error: "Restart payload must be a JSON object" }, 400);
        }
        rawBody = parsedJson as Record<string, unknown>;
      } catch {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
    }

    const parsed = TaskRestartRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: parsed.error.issues
            .map((i) => `${i.path.join(".") || "body"}: ${i.message}`)
            .join("; "),
        },
        400
      );
    }

    const apiRes = await callControlApi(
      ldcaHome,
      "POST",
      `/tasks/${encodeURIComponent(taskId)}/restart${qp}`,
      parsed.data
    );
    if (apiRes) {
      const payload =
        apiRes.data && typeof apiRes.data === "object"
          ? { ...(apiRes.data as Record<string, unknown>), daemonRunning: true }
          : apiRes.data ?? {};
      return c.json(payload, apiRes.status as 200 | 201 | 202 | 400 | 404 | 409);
    }

    const overrides = parsed.data;
    const found = await resolveTaskAndWorkspace(ldcaHome, taskId, wsHint);
    if (!found) return c.json({ error: "Task not found" }, 404);
    const { workspace: ws, task: source } = found;
    if (ws.status !== "active") {
      return c.json({ error: `Workspace "${ws.slug}" is ${ws.status}` }, 409);
    }

    const db = openOfflineDb(ldcaHome)!;
    try {
      const store = db.forWorkspace(ws.id);
      const targetHash = overrides.useLatestConfig
        ? ws.activeConfigHash ?? source.configHash
        : source.configHash || ws.activeConfigHash;
      const snapRaw = targetHash ? await store.getConfigSnapshot(targetHash) : null;
      if (!snapRaw || !targetHash) {
        return c.json({ error: `Workspace "${ws.slug}" has no config snapshot` }, 409);
      }
      const cfg = JSON.parse(snapRaw) as ResolvedWorkspaceConfig;
      const chosenAgent = overrides.agent?.trim() || source.envelope.agent;
      if (!cfg.resolved.agents[chosenAgent]) {
        return c.json(
          { error: `Unknown agent profile "${chosenAgent}" in workspace "${ws.slug}"` },
          400
        );
      }
      const nowMs = Date.now();
      const newTaskId = `task_${nowMs.toString(36)}_${randomBytes(4).toString("hex")}`;
      const envelope = buildRestartTaskEnvelope({
        source,
        overrides,
        newTaskId,
        nowMs,
        resolvedDefaults: cfg.resolved.defaults,
      });
      const accepted = await store.acceptEvent({
        dedupeKey: envelope.idempotencyKey,
        cooldownMs: 0,
        nowMs,
        envelope,
        configHash: cfg.configHash ?? targetHash,
      });
      if (!accepted.accepted || !accepted.task) {
        return c.json({ error: accepted.reason }, 409);
      }
      await store.appendEvent(
        {
          ts: new Date(nowMs).toISOString(),
          taskId: accepted.task.id,
          source: "gateway",
          kind: "info",
          message: `Restarted from ${source.id} (agent=${chosenAgent}, config=${overrides.useLatestConfig ? "latest" : "pinned"})`,
          data: {
            restartedFromTaskId: source.id,
            restartRootTaskId: envelope.metadata.restartRootTaskId,
            agent: chosenAgent,
            useLatestConfig: overrides.useLatestConfig,
          },
        },
        { attempt: 1 }
      );
      return c.json(
        {
          accepted: true,
          restartedFromTaskId: source.id,
          daemonRunning: false,
          task: { ...accepted.task, workspaceSlug: ws.slug },
        },
        202
      );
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
