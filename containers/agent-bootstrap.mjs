// Runs INSIDE the locked-down Podman agent container.
// Zero raw host provider API keys, zero host filesystem mounts, zero Podman socket access.
// Communicates strictly through the host Hono broker (via ldca-relay) using LDCA_TASK_TOKEN.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";

const gatewayUrl = process.env.LDCA_GATEWAY_URL;
const token = process.env.LDCA_TASK_TOKEN;
const agentMode = process.env.LDCA_AGENT_MODE || "demo-builder";

if (!gatewayUrl || !token) {
  console.error("[bootstrap] Missing LDCA_GATEWAY_URL or LDCA_TASK_TOKEN");
  process.exit(2);
}

const headers = {
  "content-type": "application/json",
  authorization: `Bearer ${token}`,
};

async function postEvent(kind, message, data) {
  const res = await fetch(`${gatewayUrl}/broker/events`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ts: new Date().toISOString(),
      source: "agent",
      kind,
      message,
      ...(data ? { data } : {}),
    }),
  });
  if (!res.ok) {
    console.error(`[bootstrap] Failed to post event: ${res.status}`);
  }
}

async function checkEgress(url) {
  const res = await fetch(`${gatewayUrl}/broker/egress-check`, {
    method: "POST",
    headers,
    body: JSON.stringify({ url }),
  });
  return { status: res.status, body: await res.json() };
}

async function uploadArtifactBytes(filename, buf, contentType, opts = {}) {
  const res = await fetch(`${gatewayUrl}/broker/artifact`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      filename,
      contentType,
      contentBase64: Buffer.from(buf).toString("base64"),
      ...(opts.preservePath ? { preservePath: true } : {}),
    }),
  });
  if (!res.ok) {
    throw new Error(`Artifact upload failed (${res.status}): ${await res.text()}`);
  }
  return res.json();
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function buildLdcaHtml(ctx) {
  const generatedAt = new Date().toISOString();
  const layers = [
    ["Listeners & Hooks", "@ldca/triggers", "Reads .ldca-inbox/*.task.json, GitHub/GitLab webhooks, and schedules. Declarative YAML rules filter, dedupe, and emit normalized TaskEnvelopes without eval()."],
    ["Wrapper & Gateway API", "@ldca/gateway", "Hono HTTP router backed by Node 22 built-in node:sqlite (WAL). Owns task leases, fencing, capability tokens, MCP broker endpoints, and egress audit checks."],
    ["Egress Policy Gate", "ldca-relay + /broker", "Per-run internal network (DNS off) + relay CONNECT allowlist proxy. Mirrors Cloudflare Dynamic Workers globalOutbound."],
    ["Agent Adapters", "@ldca/agents", "Pluggable headless CLI registry supporting demo-builder, claude-code, gemini-cli, codex-cli, and antigravity-cli with isolated session plans and stdin prompts."],
    ["Sandbox Runtime", "@ldca/runtime", "Hardened Podman runner using execFile(), read-only rootfs, cap-drop=ALL, no-new-privileges, --init, memory/CPU/PID caps, and internal per-run networks."],
    ["Shared Storage", "@ldca/storage", "Content-addressed disk blob store (<stateDir>/blobs/<wsId>/<sha256>) with sealed verification and namespaced output bundles."],
    ["Verifier Gate & Output", "@ldca/artifacts", "Second clean Podman container (--network=none) validates produced artifacts via stdin before writing manifest.json, events.jsonl, logs.txt, and summary.md."],
  ];

  const stackRows = [
    ["Language & Runtime", "TypeScript + Node.js 22 (ESM, tsx)", "Zero native build steps across Windows, macOS, and Linux"],
    ["Gateway Framework", "Hono (@hono/node-server)", "Core routers contain zero Node built-ins for Cloudflare Workers parity"],
    ["Local Database", "node:sqlite (DatabaseSync, WAL)", "Maps cleanly to Durable Object SQLite / D1 in cloud mode"],
    ["Schemas & Config", "Zod (.strict()) + YAML/JSON", "Daemon vs. workspace trust boundary with capability approval"],
    ["Local Sandbox", "Podman (Docker fallback)", "Rootless/WSL2/Hypervisor support via execFile() argument arrays"],
    ["Future Cloud Control", "Cloudflare Dynamic Workers", "env.LOADER.get() for user code + globalOutbound"],
    ["Future Cloud Heavy Runs", "Cloudflare Sandboxes / Containers", "Linux microVMs for full CLI agents at cloud scale"],
  ];

  const layerHtml = layers
    .map(
      ([title, pkg, desc]) =>
        `<article class="card"><h3>${escapeHtml(title)}</h3><p class="pkg">${escapeHtml(pkg)}</p><p>${escapeHtml(desc)}</p></article>`
    )
    .join("\n        ");

  const stackHtml = stackRows
    .map(
      ([area, tech, note]) =>
        `<tr><td><strong>${escapeHtml(area)}</strong></td><td><code>${escapeHtml(tech)}</code></td><td>${escapeHtml(note)}</td></tr>`
    )
    .join("\n          ");

  const agentCfg = ctx.agentConfig || {};
  const guardrails = Array.isArray(ctx.guardrails) ? ctx.guardrails : [];
  const skills = Array.isArray(ctx.skills) ? ctx.skills : [];
  const mcps = Array.isArray(ctx.mcps) ? ctx.mcps : [];
  const configMeta = [
    `model: ${agentCfg.model ?? "default"}`,
    `effort: ${agentCfg.thinkingEffort ?? "default"}`,
    `temp: ${agentCfg.temperature ?? "default"}`,
    `guardrails: ${guardrails.length}`,
    `skills: ${skills.length}`,
    `mcps: ${mcps.length}`,
  ].join(" | ");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(ctx.title)}</title>
  <style>
    :root { --bg: #f5f7fa; --surface: #ffffff; --ink: #17212b; --muted: #4b5d70; --line: #cfd8e3; --accent: #0f5c99; --edge: #c45112; --ok: #166b4f; }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: "Segoe UI", -apple-system, BlinkMacSystemFont, sans-serif; background: var(--bg); color: var(--ink); line-height: 1.55; }
    main { max-width: 1060px; margin: 0 auto; padding: 36px 24px 56px; }
    header { border-bottom: 2px solid var(--ink); padding-bottom: 18px; margin-bottom: 28px; }
    h1 { margin: 0 0 8px; font-size: 2rem; letter-spacing: -0.02em; }
    .meta { font-family: ui-monospace, Consolas, monospace; font-size: 0.84rem; color: var(--muted); }
    .badge { display: inline-block; background: #e8f5ef; color: var(--ok); border: 1px solid var(--ok); padding: 2px 8px; font-family: ui-monospace, Consolas, monospace; font-size: 0.78rem; margin-bottom: 10px; }
    h2 { margin: 32px 0 12px; font-size: 1.25rem; border-bottom: 1px solid var(--line); padding-bottom: 6px; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; }
    .card { background: var(--surface); border: 1px solid var(--line); border-top: 3px solid var(--accent); padding: 16px; }
    .card h3 { margin: 0 0 4px; font-size: 1rem; }
    .pkg { margin: 0 0 8px; font-family: ui-monospace, Consolas, monospace; font-size: 0.8rem; color: var(--accent); }
    .card p { margin: 0; font-size: 0.91rem; color: var(--muted); }
    table { width: 100%; border-collapse: collapse; background: var(--surface); border: 1px solid var(--line); font-size: 0.9rem; }
    th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid var(--line); vertical-align: top; }
    th { background: #eef3f7; font-weight: 600; }
    code { font-family: ui-monospace, Consolas, monospace; font-size: 0.83rem; background: #edf1f5; padding: 1px 4px; }
    pre { background: #17212b; color: #e6edf3; padding: 14px 16px; overflow-x: auto; font-size: 0.84rem; }
    pre code { background: transparent; color: inherit; padding: 0; font-size: inherit; }
    .note { margin-top: 16px; border-left: 3px solid var(--edge); background: #fdf1ea; padding: 12px 16px; font-size: 0.92rem; }
  </style>
</head>
<body>
  <main>
    <header>
      <div class="badge">Generated inside isolated Podman sandbox</div>
      <h1>${escapeHtml(ctx.title)}</h1>
      <p class="meta">taskId: ${escapeHtml(ctx.id)} | agent: ${escapeHtml(ctx.agent)} | generated: ${escapeHtml(generatedAt)}</p>
      <p class="meta">${escapeHtml(configMeta)}</p>
    </header>
    <section>
      <h2>Original Task Prompt</h2>
      <p>${escapeHtml(ctx.prompt)}</p>
    </section>
    <section>
      <h2>Architecture Layers</h2>
      <div class="grid">
        ${layerHtml}
      </div>
    </section>
    <section>
      <h2>Technology Stack</h2>
      <table>
        <thead><tr><th>Layer</th><th>Choice</th><th>Why it fits LDCA</th></tr></thead>
        <tbody>
          ${stackHtml}
        </tbody>
      </table>
    </section>
    <section>
      <h2>Local Commands</h2>
      <pre><code>pnpm install
pnpm doctor
pnpm build-image
pnpm ldca init &lt;repo&gt;
pnpm ldca attach &lt;repo&gt; --output &lt;out&gt;
pnpm ldca up</code></pre>
      <div class="note"><strong>Future Cloudflare Migration:</strong> Core Hono routers, webhook HMAC verification, and trigger matching contain zero Node built-ins and map cleanly to Workers, Dynamic Workers (<code>env.LOADER.get()</code>), Durable Objects, R2, and Cloud Sandboxes.</div>
    </section>
  </main>
</body>
</html>
`;
}

function runCommand(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd || "/workspace",
      env: { ...process.env, ...(opts.env || {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdout.on("data", (d) => process.stdout.write(d));
    child.stderr.on("data", (d) => process.stderr.write(d));
    child.stdin.on("error", () => {});
    if (opts.stdin !== undefined) {
      child.stdin.write(opts.stdin);
    }
    child.stdin.end();
    child.on("error", (err) => {
      console.error(`[bootstrap] Could not launch ${cmd}: ${err.message}`);
      resolve(127);
    });
    child.on("close", (code) => resolve(code ?? 1));
  });
}

async function prepareSession(plan) {
  await mkdir("/tmp/ldca-session/home", { recursive: true });
  await mkdir("/tmp/ldca-session/claude", { recursive: true });
  await mkdir("/tmp/ldca-session/codex", { recursive: true });
  await mkdir("/tmp/ldca-session/home/.gemini", { recursive: true });
  await mkdir("/tmp/ldca-session/home/.copilot", { recursive: true });
  if (plan?.filesToWrite && Array.isArray(plan.filesToWrite)) {
    for (const file of plan.filesToWrite) {
      await mkdir(path.dirname(file.path), { recursive: true });
      await writeFile(file.path, file.content, "utf8");
      if (file.mode) {
        await chmod(file.path, file.mode).catch(() => {});
      }
    }
  }
  // Materialize OAuth credential JSON files passed strictly via bare-`-e` spawn env,
  // then scrub the raw env vars so child tool subprocesses never inherit them.
  const credFiles = [
    ["LDCA_CODEX_AUTH_JSON", "/tmp/ldca-session/codex/auth.json"],
    ["LDCA_GEMINI_OAUTH_JSON", "/tmp/ldca-session/home/.gemini/oauth_creds.json"],
    ["LDCA_GEMINI_ACCOUNTS_JSON", "/tmp/ldca-session/home/.gemini/google_accounts.json"],
  ];
  for (const [envKey, targetPath] of credFiles) {
    const val = process.env[envKey];
    if (val && val.trim()) {
      await mkdir(path.dirname(targetPath), { recursive: true });
      await writeFile(targetPath, val, "utf8");
      await chmod(targetPath, 0o600).catch(() => {});
    }
    delete process.env[envKey];
  }
}

function resolveInsideWorkdir(workDir, rel) {
  const full = path.resolve(workDir, rel || ".");
  const diff = path.relative(workDir, full);
  if (diff.startsWith("..") || path.isAbsolute(diff)) {
    throw new Error(`Path escapes workspace: ${rel}`);
  }
  return full;
}

async function runOpenAiCompatibleAgent(ctx, workDir, plan) {
  const baseUrl = (plan?.env?.LDCA_LLM_BASE_URL || `${gatewayUrl}/broker/llm/openai`).replace(/\/+$/, "");
  const model = plan?.env?.LDCA_LLM_MODEL || ctx.agentConfig?.model || "gpt-4o-mini";
  const maxTurns = Number(ctx.agentConfig?.maxTurns) > 0 ? Number(ctx.agentConfig.maxTurns) : 20;
  let systemPrompt = "You are a concise, thorough software engineering agent running inside an isolated container workspace. Use the provided tools to inspect files, make edits, and verify your work before giving a final summary.";
  if (existsSync("/tmp/ldca-session/system-prompt.md")) {
    const extra = await readFile("/tmp/ldca-session/system-prompt.md", "utf8");
    if (extra.trim()) systemPrompt += `\n\n${extra.trim()}`;
  }

  const tools = [
    {
      type: "function",
      function: {
        name: "list_files",
        description: "List files in a directory inside the workspace (relative path).",
        parameters: { type: "object", properties: { dir: { type: "string" } } },
      },
    },
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Read a UTF-8 text file inside the workspace.",
        parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
      },
    },
    {
      type: "function",
      function: {
        name: "write_file",
        description: "Write a UTF-8 text file inside the workspace (creates parent directories).",
        parameters: {
          type: "object",
          properties: { path: { type: "string" }, content: { type: "string" } },
          required: ["path", "content"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "run_shell",
        description: "Execute a shell command inside the workspace.",
        parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      },
    },
  ];

  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: plan?.stdinPrompt ?? ctx.prompt },
  ];

  const execTool = async (name, argsObj) => {
    try {
      if (name === "list_files") {
        const target = resolveInsideWorkdir(workDir, argsObj.dir || ".");
        const { readdir } = await import("node:fs/promises");
        const entries = await readdir(target, { withFileTypes: true });
        return entries.slice(0, 200).map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).join("\n") || "(empty)";
      }
      if (name === "read_file") {
        const target = resolveInsideWorkdir(workDir, argsObj.path);
        const content = await readFile(target, "utf8");
        return content.length > 32_000 ? `${content.slice(0, 32_000)}\n...[truncated]` : content;
      }
      if (name === "write_file") {
        const target = resolveInsideWorkdir(workDir, argsObj.path);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, String(argsObj.content ?? ""), "utf8");
        return `Wrote ${argsObj.path} (${Buffer.byteLength(String(argsObj.content ?? ""), "utf8")} bytes)`;
      }
      if (name === "run_shell") {
        const res = await new Promise((resolve) => {
          const child = spawn("sh", ["-c", String(argsObj.command || "")], {
            cwd: workDir,
            env: process.env,
            stdio: ["ignore", "pipe", "pipe"],
          });
          let out = "";
          const push = (d) => {
            if (out.length < 32_000) out += d.toString("utf8").slice(0, 32_000 - out.length);
          };
          child.stdout.on("data", push);
          child.stderr.on("data", push);
          child.on("error", (err) => resolve({ code: 127, out: err.message }));
          child.on("close", (code) => resolve({ code: code ?? 1, out }));
        });
        return `[exit ${res.code}]\n${res.out}`;
      }
      return `Unknown tool: ${name}`;
    } catch (err) {
      return `Error: ${err.message}`;
    }
  };

  for (let turn = 1; turn <= maxTurns; turn++) {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        messages,
        tools,
        ...(ctx.agentConfig?.temperature !== undefined ? { temperature: ctx.agentConfig.temperature } : {}),
        ...(ctx.agentConfig?.maxTokens !== undefined ? { max_tokens: ctx.agentConfig.maxTokens } : {}),
      }),
    });
    const text = await res.text();
    if (!res.ok) {
      console.error(`[bootstrap] OpenAI-compatible proxy error (${res.status}): ${text.slice(0, 400)}`);
      await postEvent("error", `LLM proxy error ${res.status}: ${text.slice(0, 200)}`);
      return 1;
    }
    const json = JSON.parse(text);
    const choice = json?.choices?.[0];
    const msg = choice?.message;
    if (!msg) {
      console.error("[bootstrap] Empty response from OpenAI-compatible endpoint");
      return 1;
    }
    messages.push(msg);
    if (typeof msg.content === "string" && msg.content.trim()) {
      console.log(msg.content);
    }
    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (toolCalls.length === 0) {
      return 0;
    }
    for (const tc of toolCalls) {
      const fnName = tc?.function?.name || "";
      let parsedArgs = {};
      try {
        parsedArgs = tc?.function?.arguments ? JSON.parse(tc.function.arguments) : {};
      } catch {
        parsedArgs = {};
      }
      await postEvent("tool_call", `${fnName}(${JSON.stringify(parsedArgs).slice(0, 140)})`, { tool: fnName });
      const output = await execTool(fnName, parsedArgs);
      await postEvent("tool_result", output.slice(0, 200), { tool: fnName });
      messages.push({ role: "tool", tool_call_id: tc.id, content: output });
    }
  }
  await postEvent("info", `Reached maxTurns (${maxTurns}) in openai-compatible loop`);
  return 0;
}

const MAX_EXPORT_FILES = 25;
const MAX_SINGLE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_EXPORT_BYTES = 10 * 1024 * 1024;
const MAX_PATCH_BYTES = 4 * 1024 * 1024;

function runCapture(cmd, args, cwd, maxBytes = MAX_PATCH_BYTES) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    const outChunks = [];
    const errChunks = [];
    let outLen = 0;
    let errLen = 0;
    let truncated = false;
    child.stdout.on("data", (d) => {
      if (outLen + d.length <= maxBytes) {
        outChunks.push(d);
        outLen += d.length;
      } else if (!truncated) {
        const remain = maxBytes - outLen;
        if (remain > 0) outChunks.push(d.subarray(0, remain));
        outLen = maxBytes;
        truncated = true;
      }
    });
    child.stderr.on("data", (d) => {
      if (errLen + d.length <= 64 * 1024) {
        errChunks.push(d);
        errLen += d.length;
      }
    });
    child.on("error", (err) => {
      resolve({ code: 127, stdout: Buffer.alloc(0), stderr: Buffer.from(err.message), truncated: false });
    });
    child.on("close", (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(outChunks),
        stderr: Buffer.concat(errChunks),
        truncated,
      });
    });
  });
}

function guessContentType(relPath) {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === ".md") return "text/markdown; charset=utf-8";
  if (ext === ".json") return "application/json; charset=utf-8";
  if (ext === ".html" || ext === ".htm") return "text/html; charset=utf-8";
  if (ext === ".css") return "text/css; charset=utf-8";
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return "text/javascript; charset=utf-8";
  if (ext === ".ts" || ext === ".tsx" || ext === ".jsx" || ext === ".yaml" || ext === ".yml" || ext === ".toml" || ext === ".txt" || ext === ".diff" || ext === ".patch") {
    return "text/plain; charset=utf-8";
  }
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".svg") return "image/svg+xml";
  return "application/octet-stream";
}

function isSensitiveOrIgnoredPath(relPath) {
  const parts = relPath.replaceAll("\\", "/").split("/");
  if (parts.some((p) => p === ".git" || p === "node_modules" || p === ".ldca-output")) {
    return "ignored directory";
  }
  const base = (parts[parts.length - 1] || "").toLowerCase();
  if (
    (base === ".env" || (base.startsWith(".env.") && ![".env.example", ".env.sample", ".env.template"].includes(base))) ||
    base.endsWith(".pem") ||
    base.endsWith(".key") ||
    base.endsWith(".p12") ||
    base.endsWith(".pfx") ||
    base.startsWith("id_rsa") ||
    base.startsWith("id_ed25519") ||
    base === ".npmrc" ||
    base === ".netrc" ||
    base === "credentials.json" ||
    base === ".master.key"
  ) {
    return "sensitive filename blocked";
  }
  return null;
}

function looksLikeText(buf) {
  const sample = buf.subarray(0, Math.min(buf.byteLength, 8192));
  return !sample.includes(0);
}

async function collectChangedRepoEntries(repoDir) {
  const map = new Map();
  const trackedRes = await runCapture("git", ["diff", "HEAD", "--name-status", "-z"], repoDir, 1024 * 1024);
  if (trackedRes.code === 0 && trackedRes.stdout.byteLength > 0) {
    const tokens = trackedRes.stdout.toString("utf8").split("\0");
    for (let i = 0; i < tokens.length; ) {
      const code = tokens[i++];
      if (!code) break;
      const status = code[0];
      if (status === "R" || status === "C") {
        i++; // skip old path
        const newPath = tokens[i++];
        if (newPath) map.set(newPath.replaceAll("\\", "/"), status);
      } else {
        const p = tokens[i++];
        if (p) map.set(p.replaceAll("\\", "/"), status);
      }
    }
  }
  const untrackedRes = await runCapture(
    "git",
    ["ls-files", "--others", "--exclude-standard", "-z"],
    repoDir,
    1024 * 1024
  );
  if (untrackedRes.code === 0 && untrackedRes.stdout.byteLength > 0) {
    for (const p of untrackedRes.stdout.toString("utf8").split("\0")) {
      if (!p) continue;
      const norm = p.replaceAll("\\", "/");
      if (!map.has(norm)) map.set(norm, "??");
    }
  }
  return [...map.entries()].map(([relPath, status]) => ({ path: relPath, status }));
}

async function uploadRepoChangesIfAny(repoDir, requiredFile) {
  if (!existsSync(path.join(repoDir, ".git"))) return;
  const bundleOut = "/tmp/ldca-session/result.bundle";

  // 1. Collect all staged, unstaged, and untracked changes without committing to HEAD.
  const entries = await collectChangedRepoEntries(repoDir);
  const patchChunks = [];
  let patchBytes = 0;

  const trackedDiff = await runCapture("git", ["diff", "HEAD", "--binary"], repoDir, MAX_PATCH_BYTES);
  if (trackedDiff.code === 0 && trackedDiff.stdout.byteLength > 0) {
    patchChunks.push(trackedDiff.stdout);
    patchBytes += trackedDiff.stdout.byteLength;
  }

  const exportedFiles = [];
  const skippedFiles = [];
  let totalExportBytes = 0;

  for (const entry of entries) {
    const blockedReason = isSensitiveOrIgnoredPath(entry.path);
    if (blockedReason) {
      skippedFiles.push({ path: entry.path, status: entry.status, reason: blockedReason });
      continue;
    }
    if (entry.status === "D") {
      skippedFiles.push({ path: entry.path, status: entry.status, reason: "deleted (captured in patch.diff)" });
      continue;
    }
    if (exportedFiles.length >= MAX_EXPORT_FILES) {
      skippedFiles.push({ path: entry.path, status: entry.status, reason: `export file cap (${MAX_EXPORT_FILES}) reached` });
      continue;
    }

    const fullPath = path.resolve(repoDir, entry.path);
    const relCheck = path.relative(repoDir, fullPath);
    if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
      skippedFiles.push({ path: entry.path, status: entry.status, reason: "path escaped repo root" });
      continue;
    }

    let st;
    try {
      st = await lstat(fullPath);
    } catch {
      skippedFiles.push({ path: entry.path, status: entry.status, reason: "file missing" });
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      skippedFiles.push({ path: entry.path, status: entry.status, reason: "not a regular file" });
      continue;
    }
    if (st.size > MAX_SINGLE_FILE_BYTES) {
      skippedFiles.push({
        path: entry.path,
        status: entry.status,
        reason: `exceeds ${Math.round(MAX_SINGLE_FILE_BYTES / (1024 * 1024))} MiB per-file limit`,
      });
      continue;
    }
    if (totalExportBytes + st.size > MAX_TOTAL_EXPORT_BYTES) {
      skippedFiles.push({
        path: entry.path,
        status: entry.status,
        reason: `exceeds ${Math.round(MAX_TOTAL_EXPORT_BYTES / (1024 * 1024))} MiB total export limit`,
      });
      continue;
    }

    const buf = await readFile(fullPath);
    const sha256 = createHash("sha256").update(buf).digest("hex");
    const exportedAs = `uncommitted/${entry.path}`;

    if (entry.status === "??" && looksLikeText(buf) && patchBytes < MAX_PATCH_BYTES) {
      const noIdx = await runCapture(
        "git",
        ["diff", "--no-index", "--", "/dev/null", entry.path],
        repoDir,
        MAX_PATCH_BYTES - patchBytes
      );
      // git diff --no-index exits 1 when files differ (expected for new files).
      if ((noIdx.code === 0 || noIdx.code === 1) && noIdx.stdout.byteLength > 0) {
        patchChunks.push(noIdx.stdout);
        patchBytes += noIdx.stdout.byteLength;
      }
    }

    try {
      await uploadArtifactBytes(exportedAs, buf, guessContentType(entry.path), { preservePath: true });
      totalExportBytes += buf.byteLength;
      exportedFiles.push({
        path: entry.path,
        status: entry.status,
        bytes: buf.byteLength,
        sha256,
        exportedAs,
      });
    } catch (err) {
      skippedFiles.push({
        path: entry.path,
        status: entry.status,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let hasPatch = false;
  if (patchChunks.length > 0) {
    const patchBuf = Buffer.concat(patchChunks);
    if (patchBuf.byteLength > 0) {
      await uploadArtifactBytes("patch.diff", patchBuf, "text/x-diff; charset=utf-8");
      hasPatch = true;
      await postEvent("tool_result", `Uploaded patch.diff (${patchBuf.byteLength} bytes)`);
    }
  }

  if (entries.length > 0) {
    const branchRes = await runCapture("git", ["branch", "--show-current"], repoDir, 4096);
    const containerBranch =
      branchRes.code === 0 ? branchRes.stdout.toString("utf8").trim() || null : null;
    const manifest = {
      version: 1,
      exportedPrefix: "uncommitted/",
      patchFile: hasPatch ? "patch.diff" : null,
      containerBranch,
      files: exportedFiles,
      skipped: skippedFiles,
    };
    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8");
    await uploadArtifactBytes("uncommitted-manifest.json", manifestBuf, "application/json; charset=utf-8");
    await postEvent(
      "tool_result",
      `Exported ${exportedFiles.length} uncommitted/untracked file(s) to artifacts/uncommitted/` +
        (skippedFiles.length > 0 ? ` (${skippedFiles.length} skipped)` : "")
    );
  }

  // 2. Always export committed HEAD history as result.bundle (imports into refs/ldca/<taskId>).
  const bundleCode = await runCommand("git", ["bundle", "create", bundleOut, "HEAD"], { cwd: repoDir });
  if (bundleCode === 0 && existsSync(bundleOut)) {
    const buf = await readFile(bundleOut);
    await uploadArtifactBytes("result.bundle", buf, "application/octet-stream");
    await postEvent("tool_result", `Uploaded result.bundle (${buf.byteLength} bytes)`);
  }

  if (requiredFile) {
    const candidate = path.join(repoDir, requiredFile);
    if (existsSync(candidate)) {
      const buf = await readFile(candidate);
      await uploadArtifactBytes(requiredFile, buf, "application/octet-stream");
    }
  }
}

function formatFetchError(err) {
  const cause = err && typeof err === "object" ? err.cause : undefined;
  const parts = [err?.message || String(err)];
  if (cause && typeof cause === "object") {
    const code = cause.code ? `${cause.code}` : "";
    const msg = cause.message ? `${cause.message}` : "";
    const detail = [code, msg].filter(Boolean).join(": ");
    if (detail) parts.push(`(${detail})`);
  }
  return parts.join(" ");
}

async function fetchBrokerContextWithRetry() {
  const maxAttempts = 25;
  let lastErr;
  for (let i = 1; i <= maxAttempts; i++) {
    try {
      const res = await fetch(`${gatewayUrl}/broker/context`, { headers });
      if (!res.ok) {
        throw new Error(`Failed to fetch broker context: ${res.status}`);
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      if (err instanceof Error && err.message.startsWith("Failed to fetch broker context:")) {
        throw err;
      }
      if (i < maxAttempts) {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
  }
  throw new Error(`Could not reach relay broker at ${gatewayUrl}: ${formatFetchError(lastErr)}`);
}

async function main() {
  console.log(`[bootstrap] Starting task in mode=${agentMode}`);
  const ctx = await fetchBrokerContextWithRetry();
  const agentCfg = ctx.agentConfig || {};
  const adapter = agentCfg.adapter || agentMode;

  await postEvent("info", `Container fetched context for "${ctx.title}"`, {
    nodeVersion: process.version,
    agentMode: adapter,
    agentProfile: ctx.agentProfile || ctx.agent,
    model: agentCfg.model || null,
    thinkingEffort: agentCfg.thinkingEffort || null,
    temperature: agentCfg.temperature ?? null,
    guardrailsCount: Array.isArray(ctx.guardrails) ? ctx.guardrails.length : 0,
    skillsCount: Array.isArray(ctx.skills) ? ctx.skills.length : 0,
    mcpsCount: Array.isArray(ctx.mcps) ? ctx.mcps.length : 0,
    workspace: "/workspace",
  });

  if (adapter === "demo-builder") {
    const allowedCheck = await checkEgress("https://api.anthropic.com/v1/messages");
    const blockedCheck = await checkEgress("https://untrusted.example.com/exfil");
    console.log(`[bootstrap] Egress check allowed=${allowedCheck.status} blocked=${blockedCheck.status}`);

    const outFile = ctx.verify?.requiredFile || "ldca-stack-overview.html";
    await postEvent("tool_call", `Generating ${outFile} inside /workspace`, {
      tool: "write_html",
      outFile,
    });
    const html = buildLdcaHtml(ctx);
    await writeFile(path.join("/workspace", outFile), html, "utf8");
    const uploaded = await uploadArtifactBytes(outFile, Buffer.from(html, "utf8"), "text/html; charset=utf-8");
    await postEvent("tool_result", `Uploaded ${uploaded.filename} (${uploaded.bytes} bytes)`, {
      sha256: uploaded.sha256,
    });
    await postEvent("exit", "demo-builder completed with exit code 0", { exitCode: 0 });
    return;
  }

  // Real external CLI adapters: isolated session files + optional repo bundle clone + stdin prompt.
  const plan = ctx.sessionPlan;
  await prepareSession(plan);

  let workDir = "/workspace";
  if (ctx.repoBundleBase64) {
    const inBundle = "/tmp/ldca-session/in.bundle";
    await writeFile(inBundle, Buffer.from(ctx.repoBundleBase64, "base64"));
    const repoDir = "/workspace/repo";
    const cloneCode = await runCommand("git", ["clone", inBundle, repoDir], { cwd: "/workspace" });
    if (cloneCode === 0) {
      workDir = repoDir;
      await postEvent("info", "Cloned repository bundle into /workspace/repo");
    }
  }

  let code = 127;
  if (adapter === "openai-compatible") {
    code = await runOpenAiCompatibleAgent(ctx, workDir, plan);
  } else if (plan?.cliCommand && Array.isArray(plan.cliCommand) && plan.cliCommand.length > 0) {
    const [cmd, ...baseArgs] = plan.cliCommand;
    const args = plan.promptArgFlag
      ? [...baseArgs, plan.promptArgFlag, plan.stdinPrompt ?? ctx.prompt]
      : baseArgs;
    code = await runCommand(cmd, args, {
      cwd: workDir,
      env: plan.env || {},
      ...(plan.promptArgFlag ? {} : { stdin: plan.stdinPrompt ?? ctx.prompt }),
    });
  } else if (Array.isArray(ctx.cliCommand) && ctx.cliCommand.length > 0) {
    const [cmd, ...args] = ctx.cliCommand;
    code = await runCommand(cmd, args, { cwd: workDir });
  }

  // Always upload repo changes and/or required artifact before exiting.
  try {
    await uploadRepoChangesIfAny(workDir, ctx.verify?.requiredFile);
    if (ctx.verify?.requiredFile && existsSync(path.join("/workspace", ctx.verify.requiredFile))) {
      const buf = await readFile(path.join("/workspace", ctx.verify.requiredFile));
      await uploadArtifactBytes(ctx.verify.requiredFile, buf, "application/octet-stream");
    }
  } catch (err) {
    await postEvent("error", `Artifact upload error: ${err.message}`);
  }

  await postEvent("exit", `Agent ${adapter} exited with code ${code}`, { exitCode: code });
  process.exit(code);
}

main().catch(async (err) => {
  const msg = formatFetchError(err);
  console.error("[bootstrap] Error:", msg);
  try {
    await postEvent("error", msg);
  } catch {
    // ignore secondary error
  }
  process.exit(1);
});
