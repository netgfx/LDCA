// Runs INSIDE the locked-down Podman agent container.
// Zero raw API keys, zero host filesystem mounts, zero Podman socket access.
// Communicates strictly through the host Hono gateway using LDCA_TASK_TOKEN.

import { writeFile } from "node:fs/promises";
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

async function postEvent(source, kind, message, data) {
  const res = await fetch(`${gatewayUrl}/broker/events`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      ts: new Date().toISOString(),
      source,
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

async function uploadArtifact(filename, content, contentType) {
  const res = await fetch(`${gatewayUrl}/broker/artifact`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      filename,
      contentType,
      contentBase64: Buffer.from(content, "utf8").toString("base64"),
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
    ["Listeners & Hooks", "@ldca/triggers", "Reads inbox/*.task.json, webhooks, and schedules. Declarative YAML rules filter, dedupe, and emit normalized TaskEnvelopes without eval()."],
    ["Wrapper & Gateway API", "@ldca/gateway", "Hono HTTP router backed by Node 22 built-in node:sqlite (WAL). Owns task leases, capability tokens, MCP broker endpoints, and egress audit checks."],
    ["Egress Policy Gate", "/broker/egress-check", "Allowlists outbound hostnames per task and logs every allowed or blocked call. Mirrors Cloudflare Dynamic Workers globalOutbound: HttpGateway."],
    ["Agent Adapters", "@ldca/agents", "Pluggable headless CLI registry supporting demo-builder, claude-code, gemini-cli, and codex-cli behind one interface."],
    ["Sandbox Runtime", "@ldca/runtime", "Hardened Podman runner using execFile(), read-only rootfs, cap-drop=ALL, no-new-privileges, memory/CPU/PID caps, and isolated netavark bridge network."],
    ["Shared Storage", "@ldca/storage", "Separates fast Podman named volumes (caches) from ephemeral /workspace tmpfs and per-task output bundles to avoid slow WSL2/9p bind mounts."],
    ["Verifier Gate & Output", "@ldca/artifacts", "Second clean Podman container (--network=none) validates produced artifacts via stdin before writing manifest.json, events.jsonl, logs.txt, and summary.md."],
  ];

  const stackRows = [
    ["Language & Runtime", "TypeScript + Node.js 22 (ESM, tsx)", "Zero native build steps across Windows, macOS, and Linux"],
    ["Gateway Framework", "Hono (@hono/node-server)", "Same router runs locally on Node and deploys unchanged to Cloudflare Workers"],
    ["Local Database", "node:sqlite (DatabaseSync, WAL)", "Maps cleanly to Durable Object SQLite / D1 in cloud mode"],
    ["Schemas & Config", "Zod + YAML", "Single strict contract across trigger rules, tasks, events, and manifests"],
    ["Local Sandbox", "Podman (Docker fallback)", "Rootless/WSL2/Hypervisor support via execFile() argument arrays"],
    ["Future Cloud Control", "Cloudflare Dynamic Workers", "env.LOADER.get(hash) for rules/Code Mode + @cloudflare/dynamic-workflows"],
    ["Future Cloud Heavy Runs", "Cloudflare Sandboxes / Containers", "Linux microVMs for full CLI agents when scaling beyond local hardware"],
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
      <h2>Architecture Layers (Sketch-to-Code)</h2>
      <div class="grid">
        ${layerHtml}
      </div>
    </section>

    <section>
      <h2>Technology Stack</h2>
      <table>
        <thead>
          <tr><th>Layer</th><th>Choice</th><th>Why it fits LDCA</th></tr>
        </thead>
        <tbody>
          ${stackHtml}
        </tbody>
      </table>
    </section>

    <section>
      <h2>Local Setup Commands</h2>
      <pre><code>pnpm install
pnpm doctor
pnpm build-image
pnpm run-once</code></pre>
      <div class="note">
        <strong>Future Cloudflare Migration:</strong> Control-plane trigger predicates, tool orchestration (Code Mode), and egress interception map straight to <strong>Dynamic Workers</strong> (<code>env.LOADER.get()</code> + <code>globalOutbound</code>), while full CLI agent runs map to Cloudflare Sandboxes / Containers or self-hosted Podman workers.
      </div>
    </section>
  </main>
</body>
</html>
`;
}

function runExternalCli(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (d) => process.stdout.write(d));
    child.stderr.on("data", (d) => process.stderr.write(d));
    child.on("error", (err) => {
      console.error(`[bootstrap] Could not launch ${cmd}: ${err.message}`);
      resolve(127);
    });
    child.on("close", (code) => resolve(code ?? 1));
  });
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

  await postEvent("agent", "info", `Container fetched context for "${ctx.title}"`, {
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

  // Live egress policy demonstration: one allowed host, one blocked host.
  const allowedCheck = await checkEgress("https://api.anthropic.com/v1/messages");
  const blockedCheck = await checkEgress("https://untrusted.example.com/exfil");
  console.log(`[bootstrap] Egress check allowed=${allowedCheck.status} blocked=${blockedCheck.status}`);

  if (adapter === "demo-builder") {
    const outFile = ctx.verify?.requiredFile || "ldca-stack-overview.html";
    await postEvent("agent", "tool_call", `Generating ${outFile} inside /workspace`, {
      tool: "write_html",
      outFile,
    });
    const html = buildLdcaHtml(ctx);
    await writeFile(path.join("/workspace", outFile), html, "utf8");
    const uploaded = await uploadArtifact(outFile, html, "text/html; charset=utf-8");
    await postEvent("agent", "tool_result", `Uploaded ${uploaded.filename} (${uploaded.bytes} bytes)`, {
      sha256: uploaded.sha256,
    });
    await postEvent("agent", "exit", "demo-builder completed with exit code 0", { exitCode: 0 });
    return;
  }

  // Real external CLI adapters — prefer host-resolved cliCommand (includes model, effort, guardrails/skills, extraArgs).
  let code = 127;
  if (Array.isArray(ctx.cliCommand) && ctx.cliCommand.length > 0) {
    const [cmd, ...args] = ctx.cliCommand;
    code = await runExternalCli(cmd, args);
  } else if (adapter === "claude-code") {
    code = await runExternalCli("claude", ["-p", ctx.prompt, "--output-format", "stream-json", "--verbose"]);
  } else if (adapter === "gemini-cli") {
    code = await runExternalCli("gemini", ["-p", ctx.prompt, "--output-format", "stream-json"]);
  } else if (adapter === "codex-cli") {
    code = await runExternalCli("codex", ["exec", "--json", ctx.prompt]);
  }
  await postEvent("agent", "exit", `Agent ${adapter} exited with code ${code}`, { exitCode: code });
  process.exit(code);
}

main().catch(async (err) => {
  console.error("[bootstrap] Error:", err.message);
  try {
    await postEvent("agent", "error", err.message);
  } catch {
    // ignore secondary error
  }
  process.exit(1);
});
