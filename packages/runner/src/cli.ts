import path from "node:path";
import readline from "node:readline";
import { getAgentAdapter, listAgentAdapters } from "@ldca/agents";
import { runVisualValidation } from "@ldca/artifacts";
import {
  AuthSessionManager,
  createGatewayApp,
  FactoryDatabase,
  startGatewayServer,
} from "@ldca/gateway";
import { PodmanRuntimeAdapter } from "@ldca/runtime";
import { StorageLayout } from "@ldca/storage";
import {
  CriteriaEngine,
  loadFactoryConfig,
  readInboxEvents,
  redactFactoryConfig,
} from "@ldca/triggers";
import { executeTask } from "./orchestrator.js";

const rootDir = process.cwd();

function parseGlobalArgs(argv: string[]): { configPath?: string; positionals: string[] } {
  let configPath: string | undefined;
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--config" && argv[i + 1]) {
      configPath = argv[++i];
    } else if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length);
    } else {
      positionals.push(arg);
    }
  }
  return { configPath, positionals };
}

const { configPath: explicitConfigPath, positionals } = parseGlobalArgs(process.argv.slice(2));

async function loadConfig() {
  return loadFactoryConfig(rootDir, explicitConfigPath);
}

function makeStorage(cfg: Awaited<ReturnType<typeof loadConfig>>) {
  return new StorageLayout(rootDir, cfg.paths.outputDir, cfg.paths.stateDir, cfg.paths.inboxDir);
}

async function readSecret(promptText: string, fromStdinFlag: boolean): Promise<string> {
  if (fromStdinFlag) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString("utf8").trim();
  }
  if (!process.stdin.isTTY) {
    throw new Error("Non-interactive terminal: pass --token-stdin or set LDCA_AUTH_TOKEN.");
  }
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const origWrite = (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput;
    (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = (s: string) => {
      if (s.includes(promptText)) {
        process.stdout.write(s);
      }
    };
    rl.question(promptText, (answer) => {
      (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = origWrite;
      process.stdout.write("\n");
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function cmdDoctor() {
  const cfg = await loadConfig();
  const runtime = new PodmanRuntimeAdapter(cfg.runtime.preferred);
  const probe = await runtime.probe();
  const profileNames = Object.keys(cfg.agents);
  console.log("=== LDCA Doctor ===");
  console.log(`Config:      ${cfg.configPath}`);
  console.log(`Node:        ${process.version}`);
  console.log(`OS / Arch:   ${probe.os} / ${probe.arch}`);
  console.log(`Runtime:     ${probe.runtimeBin} (${probe.runtimeVersion})`);
  console.log(`Rootless:    ${probe.rootless}`);
  console.log(`Cgroup:      ${probe.cgroupVersion}`);
  console.log(`SELinux:     ${probe.selinuxEnforcing}`);
  console.log(`GatewayHost: ${probe.gatewayHost}`);
  console.log(`Adapters:    ${listAgentAdapters().map((a) => a.id).join(", ")}`);
  console.log(`Profiles:    ${profileNames.length ? profileNames.join(", ") : "(defaults only)"}`);
  console.log(`Resources:   ${cfg.guardrails.length} guardrail(s), ${cfg.skills.length} skill(s), ${cfg.mcps.length} MCP(s), ${cfg.rules.length} rule(s)`);
  console.log("Status:      OK");
}

async function cmdBuildImage() {
  const cfg = await loadConfig();
  const runtime = new PodmanRuntimeAdapter(cfg.runtime.preferred);
  const ctxDir = path.resolve(rootDir, "containers");
  const file = path.join(ctxDir, "Containerfile.base");
  console.log(`Building ${cfg.runtime.image} from ${file}...`);
  await runtime.buildImage(cfg.runtime.image, ctxDir, file);
  console.log(`Built ${cfg.runtime.image} successfully.`);
}

async function cmdRunOnce() {
  const cfg = await loadConfig();
  const storage = makeStorage(cfg);
  await storage.ensureLocalDirs();

  const runtime = new PodmanRuntimeAdapter(cfg.runtime.preferred);
  const probe = await runtime.probe();
  await runtime.ensureNetwork(cfg.runtime.network);
  await runtime.ensureVolume(cfg.runtime.cacheVolume);

  const db = new FactoryDatabase(storage.dbPath);
  const authManager = new AuthSessionManager(db, storage.stateDir);
  const criteria = new CriteriaEngine(cfg.rules, db, cfg.defaults);
  const app = createGatewayApp(db, criteria, {
    config: cfg,
    authManager,
    buildCliCommand: (task, profile) => getAgentAdapter(profile.adapter).buildCliCommand(task, profile),
  });
  const server = await startGatewayServer(app, cfg.gateway.host, cfg.gateway.port);

  try {
    console.log(`Gateway listening on http://${cfg.gateway.host}:${server.port} (container target: http://${probe.gatewayHost}:${server.port})`);

    // 1. Scan inbox/ through the declarative CriteriaEngine
    const events = await readInboxEvents(storage.inboxDir);
    console.log(`Found ${events.length} inbox event(s).`);
    for (const ev of events) {
      const result = criteria.evaluate(ev);
      if (result.matched && result.envelope) {
        db.enqueueTask(result.envelope);
        console.log(`  [+] Queued ${result.envelope.id} (${result.reason})`);
      } else {
        console.log(`  [-] Ignored ${ev.id} (${result.reason})`);
      }
    }

    // 2. Drain queued tasks one by one
    let processed = 0;
    while (true) {
      const leased = db.claimNextQueued("local-runner");
      if (!leased) break;
      console.log(`Running ${leased.id}: "${leased.envelope.title}" [${leased.envelope.agent}]`);
      const out = await executeTask({
        task: leased,
        db,
        runtime,
        storage,
        hostProbe: probe,
        image: cfg.runtime.image,
        network: cfg.runtime.network,
        cacheVolume: cfg.runtime.cacheVolume,
        gatewayPort: server.port,
        config: cfg,
      });
      console.log(`  -> state=${out.state} verify=${out.verification.passed ? "PASS" : "FAIL"} visual=${out.visualVerification ? (out.visualVerification.passed ? "PASS" : "FAIL") : "SKIP"}`);
      console.log(`  -> bundle=${out.bundleDir}`);
      processed++;
    }

    if (processed === 0) {
      console.log("No new queued tasks to execute (existing inbox files were already deduplicated).");
    }
  } finally {
    await server.close();
    db.close();
  }
}

async function cmdStatus() {
  const cfg = await loadConfig();
  const storage = makeStorage(cfg);
  const db = new FactoryDatabase(storage.dbPath);
  try {
    const tasks = db.listTasks();
    if (tasks.length === 0) {
      console.log("No tasks recorded yet.");
      return;
    }
    for (const t of tasks) {
      console.log(`${t.id}  [${t.state}]  agent=${t.envelope.agent}  title="${t.envelope.title}"`);
    }
  } finally {
    db.close();
  }
}

async function cmdUp() {
  const cfg = await loadConfig();
  const storage = makeStorage(cfg);
  await storage.ensureLocalDirs();
  const db = new FactoryDatabase(storage.dbPath);
  const authManager = new AuthSessionManager(db, storage.stateDir);
  const criteria = new CriteriaEngine(cfg.rules, db, cfg.defaults);
  const app = createGatewayApp(db, criteria, {
    config: cfg,
    authManager,
    buildCliCommand: (task, profile) => getAgentAdapter(profile.adapter).buildCliCommand(task, profile),
  });
  const server = await startGatewayServer(app, cfg.gateway.host, cfg.gateway.port);
  console.log(`LDCA Gateway running on http://${cfg.gateway.host}:${server.port} using ${cfg.configPath} (Ctrl+C to stop)`);
  process.on("SIGINT", async () => {
    await server.close();
    db.close();
    process.exit(0);
  });
}

async function cmdVisual() {
  const cfg = await loadConfig();
  const targetArg = positionals[1];
  if (!targetArg) {
    console.error("Usage: pnpm ldca visual <path-to-html>");
    process.exit(1);
  }
  const absTarget = path.resolve(rootDir, targetArg);
  const screenshotsDir = path.resolve(rootDir, cfg.paths.stateDir, "visual-checks", path.basename(absTarget, ".html"));
  const result = await runVisualValidation({
    htmlFilePath: absTarget,
    screenshotsDir,
    serveRoot: path.dirname(absTarget),
    browserPath: cfg.visual.browserPath,
    desktopViewport: cfg.visual.desktopViewport,
    narrowViewport: cfg.visual.narrowViewport,
  });
  console.log(`=== LDCA Visual Validation: ${targetArg} ===`);
  console.log(`Engine:      ${result.engine} (${result.browserPath})`);
  console.log(`Duration:    ${result.durationMs}ms`);
  console.log(`Result:      ${result.passed ? "PASS" : "FAIL"}`);
  for (const c of result.checks) {
    console.log(`  [${c.passed ? "PASS" : "FAIL"}] ${c.name} — ${c.detail}`);
  }
  console.log(`Screenshots: ${screenshotsDir}`);
  if (!result.passed) process.exit(1);
}

async function cmdConfig() {
  const sub = positionals[1] ?? "show";
  const cfg = await loadConfig();
  if (sub === "validate") {
    console.log(`Config OK: ${cfg.configPath}`);
    console.log(
      `  agents=${Object.keys(cfg.agents).length} guardrails=${cfg.guardrails.length} skills=${cfg.skills.length} mcps=${cfg.mcps.length} rules=${cfg.rules.length}`
    );
    return;
  }
  if (sub === "show") {
    console.log(JSON.stringify(redactFactoryConfig(cfg), null, 2));
    return;
  }
  console.error(`Unknown config subcommand "${sub}". Available: show, validate`);
  process.exit(1);
}

async function cmdAuth() {
  const sub = positionals[1] ?? "status";
  const cfg = await loadConfig();
  const storage = makeStorage(cfg);
  await storage.ensureLocalDirs();
  const db = new FactoryDatabase(storage.dbPath);
  const authManager = new AuthSessionManager(db, storage.stateDir);

  try {
    if (sub === "status") {
      const statuses = authManager.getAllStatuses(cfg.mcps);
      if (statuses.length === 0) {
        console.log("No MCP servers configured.");
        return;
      }
      for (const s of statuses) {
        const exp = s.expiresAt ? `expires=${s.expiresAt}` : "expires=never";
        const src = s.source ? `source=${s.source}` : "";
        console.log(
          `${s.name}  [${s.status}]  mode=${s.mode} transport=${s.transport} strategy=${s.strategy} ${exp} ${src}`.trim()
        );
      }
      return;
    }

    if (sub === "login") {
      const mcpName = positionals[2];
      if (!mcpName) {
        console.error("Usage: pnpm ldca auth login <mcp-name> [--expires-in <sec>] [--token-stdin]");
        process.exit(1);
      }
      const mcp = cfg.mcps.find((m) => m.name === mcpName);
      if (!mcp) {
        console.error(`Unknown MCP "${mcpName}" in ${cfg.configPath}`);
        process.exit(1);
      }
      if (mcp.auth.strategy === "none") {
        console.log(`MCP "${mcpName}" has auth.strategy="none" — no login required.`);
        return;
      }
      const expiresIdx = positionals.indexOf("--expires-in");
      const expiresInSec =
        expiresIdx !== -1 && positionals[expiresIdx + 1]
          ? Number(positionals[expiresIdx + 1])
          : mcp.auth.ttlSec;
      if (expiresInSec !== undefined && (!Number.isFinite(expiresInSec) || expiresInSec <= 0)) {
        console.error("Invalid --expires-in value (must be a positive number of seconds).");
        process.exit(1);
      }
      const fromStdin = positionals.includes("--token-stdin");
      const token =
        process.env.LDCA_AUTH_TOKEN?.trim() ||
        (await readSecret(`Enter token/API key for MCP "${mcpName}": `, fromStdin));
      if (!token) {
        console.error("Empty token provided; aborting.");
        process.exit(1);
      }
      const saved = authManager.setToken(mcpName, mcp.auth.strategy, token, { expiresInSec });
      console.log(
        `Saved encrypted auth session for MCP "${mcpName}" (expires=${saved.expiresAt ?? "never"}).`
      );
      return;
    }

    if (sub === "logout") {
      const mcpName = positionals[2];
      if (!mcpName) {
        console.error("Usage: pnpm ldca auth logout <mcp-name>");
        process.exit(1);
      }
      const removed = authManager.clearToken(mcpName);
      console.log(
        removed
          ? `Cleared cached auth session for MCP "${mcpName}".`
          : `No cached auth session found for MCP "${mcpName}".`
      );
      return;
    }

    console.error(`Unknown auth subcommand "${sub}". Available: status, login, logout`);
    process.exit(1);
  } finally {
    db.close();
  }
}

const cmd = positionals[0] ?? "doctor";
const handlers: Record<string, () => Promise<void>> = {
  doctor: cmdDoctor,
  "build-image": cmdBuildImage,
  "run-once": cmdRunOnce,
  status: cmdStatus,
  up: cmdUp,
  visual: cmdVisual,
  config: cmdConfig,
  auth: cmdAuth,
};

const handler = handlers[cmd];
if (!handler) {
  console.error(`Unknown command "${cmd}". Available: ${Object.keys(handlers).join(", ")}`);
  process.exit(1);
}

handler().catch((err) => {
  console.error(`[ldca] Fatal: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
