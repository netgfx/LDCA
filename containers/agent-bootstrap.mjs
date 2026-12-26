// Runs INSIDE the locked-down Podman agent container.
// Zero raw host provider API keys, zero host filesystem mounts, zero Podman socket access.
// Communicates strictly through the host Hono broker (via ldca-relay) using LDCA_TASK_TOKEN.

import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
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

async function uploadArtifactBytes(filename, buf, contentType) {
  const res = await fetch(`${gatewayUrl}/broker/artifact`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      filename,
      contentType,
      contentBase64: Buffer.from(buf).toString("base64"),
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
    ["Agent Adapters", "@ldca/agents", "Pluggable headless CLI registry supporting demo-builder, claude-code, gemini-cli, and codex-cli with isolated session plans and stdin prompts."],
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
  if (plan?.filesToWrite && Array.isArray(plan.filesToWrite)) {
    for (const file of plan.filesToWrite) {
      await mkdir(path.dirname(file.path), { recursive: true });
      await writeFile(file.path, file.content, "utf8");
      if (file.mode) {
        await chmod(file.path, file.mode).catch(() => {});
      }
    }
  }
}

async function uploadRepoChangesIfAny(repoDir, requiredFile) {
  if (!existsSync(path.join(repoDir, ".git"))) return;
  const bundleOut = "/tmp/ldca-session/result.bundle";
  const diffOut = "/tmp/ldca-session/patch.diff";

  const statusCode = await runCommand("git", ["status", "--porcelain"], { cwd: repoDir });
  if (statusCode === 0) {
    const diffCode = await runCommand("git", ["diff", "--output", diffOut], { cwd: repoDir });
    if (diffCode === 0 && existsSync(diffOut)) {
      const diffBuf = await readFile(diffOut);
      if (diffBuf.byteLength > 0) {
        await uploadArtifactBytes("patch.diff", diffBuf, "text/x-diff; charset=utf-8");
        await postEvent("tool_result", `Uploaded patch.diff (${diffBuf.byteLength} bytes)`);
      }
    }
  }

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

async function main() {
  console.log(`[bootstrap] Starting task in mode=${agentMode}`);
  const ctxRes = await fetch(`${gatewayUrl}/broker/context`, { headers });
  if (!ctxRes.ok) {
    throw new Error(`Failed to fetch broker context: ${ctxRes.status}`);
  }
  const ctx = await ctxRes.json();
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
  if (plan?.cliCommand && Array.isArray(plan.cliCommand) && plan.cliCommand.length > 0) {
    const [cmd, ...args] = plan.cliCommand;
    code = await runCommand(cmd, args, {
      cwd: workDir,
      env: plan.env || {},
      stdin: plan.stdinPrompt ?? ctx.prompt,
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
  console.error("[bootstrap] Error:", err.message);
  try {
    await postEvent("error", err.message);
  } catch {
    // ignore secondary error
  }
  process.exit(1);
});
