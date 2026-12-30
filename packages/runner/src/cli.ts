import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { buildAgentSessionPlan, getAgentAdapter, listAgentAdapters } from "@ldca/agents";
import { runVisualValidation } from "@ldca/artifacts";
import {
  DEFAULT_WORKSPACE_ID,
  MemoryKindSchema,
  MemoryStatusSchema,
  SHARED_AUTH_SCOPE,
  SHARED_MEMORY_SCOPE,
  type MemoryKind,
  type MemoryStatus,
  type ResolvedAgentProfile,
  type TaskEnvelope,
} from "@ldca/contracts";
import {
  AuthSessionManager,
  createBrokerApp,
  createControlApp,
  createHooksApp,
  createMemoryProvider,
  FactoryDatabase,
  loadOrCreateControlToken,
  MemoryService,
  startGatewayServer,
} from "@ldca/gateway";
import { PodmanRuntimeAdapter } from "@ldca/runtime";
import { LocalBlobStore, StorageLayout } from "@ldca/storage";
import { callControlApi, probeDaemonStatus, startDaemonProcess, startUiServer } from "@ldca/ui/server";
import {
  CriteriaEngine,
  getLdcaHome,
  loadDaemonConfig,
  loadFactoryConfig,
  readInboxEvents,
  redactFactoryConfig,
  resolveAgentProfile,
} from "@ldca/triggers";
import { resolveAdapterCredentials } from "./auth-credentials.js";
import { LdcaDaemon } from "./daemon.js";
import { deliverQuestionNotification } from "./notifier.js";
import { executeTask } from "./orchestrator.js";
import { createRepoBundle, isGitRepository } from "./repo-bundle.js";
import {
  attachWorkspace,
  detachWorkspace,
  initWorkspaceTemplate,
  reloadWorkspace,
  resolveWorkspace,
  setWorkspaceStatus,
  trustWorkspace,
} from "./workspaces.js";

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

function openDatabase(storage: StorageLayout): { db: FactoryDatabase; blobStore: LocalBlobStore } {
  const blobStore = new LocalBlobStore(storage.blobsDir);
  const db = new FactoryDatabase(storage.dbPath, {
    writeLegacyBlob: (workspaceId, bytes) => {
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const wsDir = path.join(storage.blobsDir, workspaceId);
      mkdirSync(wsDir, { recursive: true });
      writeFileSync(path.join(wsDir, sha256), bytes);
      return { blobKey: `${workspaceId}/${sha256}`, bytes: bytes.byteLength, sha256 };
    },
  });
  return { db, blobStore };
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

async function startSplitServers(params: {
  cfg: Awaited<ReturnType<typeof loadConfig>>;
  storage: StorageLayout;
  db: FactoryDatabase;
  blobStore: LocalBlobStore;
  brokerBindHost: string;
}) {
  const { cfg, storage, db, blobStore, brokerBindHost } = params;
  const controlToken = loadOrCreateControlToken(storage.stateDir);
  const authManager = new AuthSessionManager(db, storage.stateDir);
  const criteria = new CriteriaEngine(cfg.rules, db, cfg.defaults, cfg.labelPriorities);

  const sharedOpts = {
    config: cfg,
    authManager,
    blobStore,
    buildCliCommand: (task: TaskEnvelope, profile: ResolvedAgentProfile) =>
      getAgentAdapter(profile.adapter).buildCliCommand(task, profile),
  };

  const controlServer = await startGatewayServer(
    createControlApp(db, { ...sharedOpts, controlToken }),
    cfg.gateway.host,
    cfg.gateway.port
  );
  const hooksServer = await startGatewayServer(
    createHooksApp(db, criteria),
    cfg.gateway.hooksHost,
    cfg.gateway.hooksPort
  );
  const brokerServer = await startGatewayServer(
    createBrokerApp(db, sharedOpts),
    brokerBindHost,
    cfg.gateway.brokerPort
  );

  return {
    criteria,
    controlServer,
    hooksServer,
    brokerServer,
    closeAll: async () => {
      await Promise.all([controlServer.close(), hooksServer.close(), brokerServer.close()]);
    },
  };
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
  console.log(
    `Resources:   ${cfg.guardrails.length} guardrail(s), ${cfg.skills.length} skill(s), ${cfg.mcps.length} MCP(s), ${cfg.rules.length} rule(s)`
  );
  console.log("Status:      OK");
}

async function cmdBuildImage() {
  const cfg = await loadConfig();
  const runtime = new PodmanRuntimeAdapter(cfg.runtime.preferred);
  const ctxDir = path.resolve(rootDir, "containers");
  const file = path.join(ctxDir, "Containerfile.base");
  console.log(`Building ${cfg.runtime.image} from ${file}...`);
  await runtime.buildImage(cfg.runtime.image, ctxDir, file, { stream: true });
  const notice = runtime.getFallbackNotice();
  if (notice) console.warn(`[ldca] ${notice}`);
  console.log(`Built ${cfg.runtime.image} successfully.`);
}

interface ImageBuildTarget {
  key: "base" | "relay" | "claude" | "codex" | "gemini" | "antigravity" | "copilot" | "visual";
  tag: string;
  containerfile: string;
  buildArgs?: Record<string, string>;
}

function selectImagesToBuild(
  images: Record<string, string>,
  opts: { agents?: boolean; visual?: boolean; all?: boolean }
): { targets: ImageBuildTarget[]; skippedOptionalAgents: boolean } {
  const seen = new Set<string>();
  const targets: ImageBuildTarget[] = [];
  const push = (t: ImageBuildTarget) => {
    if (seen.has(t.tag)) return;
    seen.add(t.tag);
    targets.push(t);
  };

  push({
    key: "base",
    tag: images.default ?? "localhost/ldca-base:local",
    containerfile: "Containerfile.base",
  });
  push({
    key: "relay",
    tag: images.relay ?? "localhost/ldca-relay:local",
    containerfile: "Containerfile.relay",
  });

  const claudeTag = images["claude-code"] ?? images.claude;
  const codexTag = images["codex-cli"] ?? images.codex;
  const geminiTag = images["gemini-cli"] ?? images.gemini;
  const antigravityTag = images["antigravity-cli"] ?? images.antigravity;
  const copilotTag = images["copilot-cli"] ?? images.copilot;
  const wantAgents = Boolean(opts.agents || opts.all);

  let builtAnyAgent = false;
  if (wantAgents || claudeTag) {
    builtAnyAgent = true;
    push({
      key: "claude",
      tag: claudeTag ?? "localhost/ldca-claude:local",
      containerfile: "Containerfile.claude",
      ...(process.env.CLAUDE_CODE_VERSION ? { buildArgs: { CLAUDE_CODE_VERSION: process.env.CLAUDE_CODE_VERSION } } : {}),
    });
  }
  if (wantAgents || codexTag) {
    builtAnyAgent = true;
    push({
      key: "codex",
      tag: codexTag ?? "localhost/ldca-codex:local",
      containerfile: "Containerfile.codex",
      ...(process.env.CODEX_VERSION ? { buildArgs: { CODEX_VERSION: process.env.CODEX_VERSION } } : {}),
    });
  }
  if (wantAgents || geminiTag) {
    builtAnyAgent = true;
    push({
      key: "gemini",
      tag: geminiTag ?? "localhost/ldca-gemini:local",
      containerfile: "Containerfile.gemini",
      ...(process.env.GEMINI_CLI_VERSION ? { buildArgs: { GEMINI_CLI_VERSION: process.env.GEMINI_CLI_VERSION } } : {}),
    });
  }
  if (wantAgents || antigravityTag) {
    builtAnyAgent = true;
    push({
      key: "antigravity",
      tag: antigravityTag ?? "localhost/ldca-antigravity:local",
      containerfile: "Containerfile.antigravity",
    });
  }
  if (wantAgents || copilotTag) {
    builtAnyAgent = true;
    push({
      key: "copilot",
      tag: copilotTag ?? "localhost/ldca-copilot:local",
      containerfile: "Containerfile.copilot",
      ...(process.env.COPILOT_VERSION ? { buildArgs: { COPILOT_VERSION: process.env.COPILOT_VERSION } } : {}),
    });
  }

  if (opts.visual || opts.all || images.visual) {
    push({
      key: "visual",
      tag: images.visual ?? "localhost/ldca-visual:local",
      containerfile: "Containerfile.visual",
    });
  }

  return { targets, skippedOptionalAgents: !builtAnyAgent };
}

async function buildConfiguredImages(opts: { agents?: boolean; visual?: boolean; all?: boolean } = {}) {
  const daemonCfg = await loadDaemonConfig(getLdcaHome());
  const runtime = new PodmanRuntimeAdapter(daemonCfg.config.runtime.preferred);
  const probe = await runtime.probe();
  const notice = runtime.getFallbackNotice();
  if (notice) {
    console.warn(`[ldca] ${notice}`);
  }

  const ctxDir = path.resolve(rootDir, "containers");
  const { targets, skippedOptionalAgents } = selectImagesToBuild(daemonCfg.config.runtime.images, opts);
  console.log(
    `[ldca] Runtime: ${probe.runtimeBin} (${probe.runtimeVersion}) | Network: ${daemonCfg.config.runtime.network}`
  );
  console.log(`[ldca] Building ${targets.length} image(s): ${targets.map((t) => t.tag).join(", ")}`);

  for (const target of targets) {
    const file = path.join(ctxDir, target.containerfile);
    if (!existsSync(file)) {
      throw new Error(`Missing containerfile: ${file}`);
    }
    console.log(`\n[ldca] Building ${target.tag} (${target.containerfile})...`);
    await runtime.buildImage(target.tag, ctxDir, file, {
      stream: true,
      buildArgs: target.buildArgs,
    });
    const present = await runtime.imageExists(target.tag);
    if (!present) {
      throw new Error(`Image ${target.tag} was not found in ${probe.runtimeBin} after build.`);
    }
    console.log(`[ldca] Ready on ${probe.runtimeBin}: ${target.tag}`);
  }

  await runtime.ensureNetwork(daemonCfg.config.runtime.network);
  console.log(`[ldca] Network ready on ${probe.runtimeBin}: ${daemonCfg.config.runtime.network}`);
  if (skippedOptionalAgents) {
    console.log(
      `[ldca] Tip: pass --agents to also build claude/codex/gemini/antigravity images, or --all to include visual.`
    );
  }
  return { probe, builtTags: targets.map((t) => t.tag), network: daemonCfg.config.runtime.network };
}

async function cmdBuildImages() {
  await buildConfiguredImages({
    agents: positionals.includes("--agents"),
    visual: positionals.includes("--visual"),
    all: positionals.includes("--all"),
  });
}

async function buildUiBundle(repoRoot: string): Promise<void> {
  const uiDir = path.resolve(repoRoot, "packages/ui");
  const req = createRequire(path.join(uiDir, "package.json"));
  const vitePkgPath = req.resolve("vite/package.json");
  const vitePkg = JSON.parse(readFileSync(vitePkgPath, "utf8")) as {
    bin?: string | { vite?: string };
  };
  const relBin = typeof vitePkg.bin === "string" ? vitePkg.bin : vitePkg.bin?.vite;
  if (!relBin) {
    throw new Error(`Could not locate vite bin entry in ${vitePkgPath}`);
  }
  const viteBin = path.resolve(path.dirname(vitePkgPath), relBin);
  console.log("\n[ldca] Rebuilding Control UI bundle (@ldca/ui)...");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [viteBin, "build"], {
      cwd: uiDir,
      stdio: "inherit",
      shell: false,
      windowsHide: true,
    });
    child.on("error", (err) => reject(new Error(`Failed to run Vite build: ${err.message}`)));
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`UI build failed (${code ?? 1})`));
    });
  });
}

async function cmdStart() {
  if (positionals.includes("--help") || positionals.includes("-h")) {
    console.log(`Usage: pnpm start [options]

Rebuilds LDCA container images (Podman, with Docker fallback), ensures the
container network exists, rebuilds the local Control UI bundle, and starts
the UI server.

Options:
  --agents         Also build optional claude, codex, gemini, and antigravity agent images
  --visual         Also build the optional Playwright visual image
  --all            Build base, relay, claude, codex, gemini, antigravity, and visual images
  --skip-build     Skip rebuilding container images
  --skip-ui-build  Skip rebuilding packages/ui/dist
  --with-daemon    Also start the background LDCA daemon if not running
  --port <N>       UI server port (default: 4320)
  --no-open        Do not automatically open the browser`);
    return;
  }

  const portRaw = getFlagValue(positionals, "--port");
  const port = portRaw !== undefined ? Number(portRaw) : 4320;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid --port value: ${portRaw}`);
  }
  const openBrowser = !positionals.includes("--no-open");
  const skipBuild = positionals.includes("--skip-build");
  const skipUiBuild = positionals.includes("--skip-ui-build");
  const withDaemon = positionals.includes("--with-daemon");
  const ldcaHome = getLdcaHome();

  if (!skipBuild) {
    await buildConfiguredImages({
      agents: positionals.includes("--agents"),
      visual: positionals.includes("--visual"),
      all: positionals.includes("--all"),
    });
  }

  if (!skipUiBuild) {
    await buildUiBundle(rootDir);
  }

  if (withDaemon) {
    console.log("\n[ldca] Starting background daemon...");
    const existing = await probeDaemonStatus(ldcaHome);
    if (existing.running) {
      if (existing.activeRuns > 0) {
        console.warn(
          `[ldca] Daemon already running (pid=${existing.pid}) with ${existing.activeRuns} active run(s); skipping restart. Restart it once idle to pick up code changes.`
        );
      } else {
        console.log(`[ldca] Restarting idle daemon (pid=${existing.pid}) to pick up latest code...`);
        await callControlApi(ldcaHome, "POST", "/daemon/shutdown").catch(() => null);
        const deadline = Date.now() + 6_000;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 250));
          const next = await probeDaemonStatus(ldcaHome);
          if (!next.running) break;
        }
      }
    }
    const daemonRes = await startDaemonProcess(rootDir, ldcaHome);
    if (daemonRes.error) {
      throw new Error(daemonRes.error);
    }
    console.log(
      daemonRes.started
        ? `[ldca] Daemon running (pid=${daemonRes.status.pid}, control=:${daemonRes.status.controlPort}, hooks=:${daemonRes.status.hooksPort})`
        : `[ldca] Daemon already running (pid=${daemonRes.status.pid}, control=:${daemonRes.status.controlPort}, hooks=:${daemonRes.status.hooksPort})`
    );
  }

  const server = await startUiServer({
    port,
    openBrowser,
    ldcaHome,
    repoRoot: rootDir,
  });
  console.log(`\nLDCA Control UI: ${server.url} (loopback BFF; Ctrl+C to stop)`);
  if (!withDaemon) {
    console.log(
      `Note: background daemon is not running yet — click "Start Daemon" on the Dashboard (or pass --with-daemon) to enable port 4311 webhooks and task execution.`
    );
  }
  const handleExit = async () => {
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void handleExit());
  process.on("SIGTERM", () => void handleExit());
}

async function cmdRunOnce() {
  const cfg = await loadConfig();
  const storage = makeStorage(cfg);
  await storage.ensureLocalDirs();

  const runtime = new PodmanRuntimeAdapter(cfg.runtime.preferred);
  const probe = await runtime.probe();
  await runtime.ensureNetwork(cfg.runtime.network);

  const { db, blobStore } = openDatabase(storage);
  const brokerBindHost =
    probe.os === "win32" && /^\d{1,3}(\.\d{1,3}){3}$/.test(probe.gatewayHost)
      ? probe.gatewayHost
      : "0.0.0.0";
  const servers = await startSplitServers({ cfg, storage, db, blobStore, brokerBindHost });

  try {
    console.log(
      `Control: http://${cfg.gateway.host}:${servers.controlServer.port} (bearer token in ${path.join(cfg.paths.stateDir, "control.token")})`
    );
    console.log(`Hooks:   http://${cfg.gateway.hooksHost}:${servers.hooksServer.port}`);
    console.log(
      `Broker:  http://${brokerBindHost}:${servers.brokerServer.port} (container target: http://${probe.gatewayHost}:${servers.brokerServer.port})`
    );

    const wsStore = db.forWorkspace(DEFAULT_WORKSPACE_ID);
    // 1. Scan inbox/ through atomic acceptEvent (B4 + B11)
    const events = await readInboxEvents(storage.inboxDir, {
      onQuarantine: (q) => console.warn(`  [!] Quarantined ${q.filename}: ${q.error}`),
    });
    console.log(`Found ${events.length} inbox event(s).`);
    for (const ev of events) {
      const candidate = servers.criteria.matchCandidate(ev);
      if (!candidate.matched) {
        console.log(`  [-] Ignored ${ev.id} (${candidate.reason})`);
        continue;
      }
      const result = await wsStore.acceptEvent({
        dedupeKey: candidate.dedupeKey,
        cooldownMs: candidate.cooldownMs,
        nowMs: Date.now(),
        envelope: candidate.envelope,
      });
      if (result.accepted && result.task) {
        console.log(`  [+] Queued ${result.task.id} (p${result.task.priority}) (${result.reason})`);
      } else {
        console.log(`  [-] Ignored ${ev.id} (${result.reason})`);
      }
    }

    // 2. Drain queued tasks one by one
    let processed = 0;
    while (true) {
      const leased = await wsStore.claimNextTask("local-runner");
      if (!leased) break;
      console.log(`Running ${leased.id}: "${leased.envelope.title}" [${leased.envelope.agent}]`);
      const out = await executeTask({
        task: leased,
        db,
        blobStore,
        runtime,
        storage,
        hostProbe: probe,
        image: cfg.runtime.image,
        network: cfg.runtime.network,
        cacheVolume: cfg.runtime.cacheVolume,
        gatewayPort: servers.brokerServer.port,
        config: cfg,
      });
      console.log(
        `  -> state=${out.state} verify=${out.verification.passed ? "PASS" : "FAIL"} visual=${out.visualVerification ? (out.visualVerification.passed ? "PASS" : "FAIL") : "SKIP"}`
      );
      console.log(`  -> bundle=${out.bundleDir}`);
      processed++;
    }

    if (processed === 0) {
      console.log("No new queued tasks to execute (existing inbox files were already deduplicated).");
    }
  } finally {
    await servers.closeAll();
    db.close();
  }
}

async function cmdStatus() {
  const cfg = await loadConfig();
  const storage = makeStorage(cfg);
  const { db } = openDatabase(storage);
  try {
    const tasks = db.listTasks();
    if (tasks.length === 0) {
      console.log("No tasks recorded yet.");
      return;
    }
    for (const t of tasks) {
      console.log(`${t.id}  [${t.state}]  p${t.envelope.priority}  agent=${t.envelope.agent}  title="${t.envelope.title}"`);
    }
  } finally {
    db.close();
  }
}

async function cmdUp() {
  // Legacy single-workspace mode when --config is explicitly specified
  if (explicitConfigPath) {
    const cfg = await loadConfig();
    const storage = makeStorage(cfg);
    await storage.ensureLocalDirs();
    const { db, blobStore } = openDatabase(storage);
    const servers = await startSplitServers({ cfg, storage, db, blobStore, brokerBindHost: "127.0.0.1" });
    console.log(
      `LDCA Control: http://${cfg.gateway.host}:${servers.controlServer.port} (bearer token in ${path.join(cfg.paths.stateDir, "control.token")})`
    );
    console.log(`LDCA Hooks:   http://${cfg.gateway.hooksHost}:${servers.hooksServer.port}`);
    console.log(`LDCA Broker:  http://127.0.0.1:${servers.brokerServer.port}`);
    console.log(`Using config: ${cfg.configPath} (Ctrl+C to stop)`);
    process.on("SIGINT", async () => {
      await servers.closeAll();
      db.close();
      process.exit(0);
    });
    return;
  }

  const daemonCfg = await loadDaemonConfig(getLdcaHome());
  const { db, blobStore } = openDaemonDb(daemonCfg.ldcaHome);
  const runtime = new PodmanRuntimeAdapter(daemonCfg.config.runtime.preferred);
  const installId = createHash("sha256").update(daemonCfg.ldcaHome).digest("hex").slice(0, 12);

  // Best-effort cleanup of stale containers left behind by a prior daemon crash.
  await runtime.cleanupOrphanContainers(installId).catch(() => {});

  const daemon = new LdcaDaemon({
    daemon: daemonCfg,
    db,
    blobStore,
    runtime,
    execute: async ({ workspace, task, config, storage, visualSemaphore, signal }) => {
      const probe = await runtime.probe();
      await runtime.ensureNetwork(daemonCfg.config.runtime.network);
      const brokerBindHost =
    probe.os === "win32" && /^\d{1,3}(\.\d{1,3}){3}$/.test(probe.gatewayHost)
      ? probe.gatewayHost
      : "0.0.0.0";
      const controlToken = loadOrCreateControlToken(daemonCfg.ldcaHome);
      const authManager = new AuthSessionManager(db, daemonCfg.ldcaHome, task.workspaceId);

      const safeTaskId = task.id.replace(/[^a-zA-Z0-9-]/g, "-").slice(0, 48);
      const relayBrokerBase = `http://ldca-relay-${safeTaskId}:4312`;

      const profile = resolveAgentProfile(config.resolved, task.envelope.agent);
      const alias = config.imageAliases[profile.name];
      const agentImage =
        (alias && daemonCfg.config.runtime.images[alias]) ||
        daemonCfg.config.runtime.images[profile.adapter] ||
        daemonCfg.config.runtime.images.default ||
        "localhost/ldca-base:local";
      const relayImage =
        daemonCfg.config.runtime.images.relay ?? "localhost/ldca-relay:local";

      // Snapshot host repository commit into an isolated bundle (never bind-mount .git).
      let bundleTmpDir: string | null = null;
      let repoBundleBase64: string | null = null;
      let repoIsGit = false;
      if (workspace.inputDir && existsSync(workspace.inputDir)) {
        repoIsGit = await isGitRepository(workspace.inputDir);
        if (repoIsGit) {
          bundleTmpDir = await mkdtemp(path.join(os.tmpdir(), "ldca-bundle-"));
          const destPath = path.join(bundleTmpDir, "repo.bundle");
          await createRepoBundle({ repoDir: workspace.inputDir, destPath });
          const buf = await readFile(destPath);
          repoBundleBase64 = buf.toString("base64");
        }
      }

      // Resolve subscription OAuth credentials or host-side API-key proxy seams for every adapter.
      const resolvedCreds = await resolveAdapterCredentials({
        profile,
        authMode: task.envelope.authMode,
        workspaceId: task.workspaceId,
        workspaceSlug: workspace.slug,
        allowSubscriptionAuth: daemonCfg.config.grants.allowSubscriptionAuth,
        authManager,
      });
      if (resolvedCreds.warning) {
        await db.forWorkspace(task.workspaceId).appendEvent(
          {
            ts: new Date().toISOString(),
            taskId: task.id,
            source: "gateway",
            kind: resolvedCreds.warningSeverity ?? "info",
            message: resolvedCreds.warning,
          },
          { attempt: task.attempts || 1 }
        );
      }

      const memCfg = daemonCfg.config.memory;
      const memoryEnabled = memCfg.enabled && (config.resolved.memory?.enabled ?? true);
      const readSharedMemory = memCfg.allowShared && Boolean(config.resolved.memory?.readShared);
      const memoryService = new MemoryService({
        provider: createMemoryProvider(memCfg.provider, { factoryDb: db }),
        enabled: memoryEnabled,
        allowShared: memCfg.allowShared,
        trustedTriggers: memCfg.trustedTriggers,
        limits: memCfg.limits,
        auditSink: (wsId) => db.forWorkspace(wsId),
      });
      const memoryCount = memoryEnabled
        ? await memoryService.countVisibleForWorkspace(task.workspaceId, readSharedMemory)
        : 0;
      const priorQuestions = db.questions.listQuestionsForTask(task.workspaceId, task.id);

      const brokerServer = await startGatewayServer(
        createBrokerApp(
          db,
          {
            config: config.resolved,
            authManager,
            blobStore,
            controlToken,
            memoryService,
            readSharedMemory,
            questionStore: db.questions,
            llmProxy: resolvedCreds.llmProxy,
            onQuestionCreated: (question) =>
              deliverQuestionNotification({
                question,
                workspaceId: task.workspaceId,
                db,
                authManager,
              }),
            buildCliCommand: (t, p) => getAgentAdapter(p.adapter).buildCliCommand(t, p),
            buildSessionPlan: (t, p, mcps) =>
              buildAgentSessionPlan({
                task: t,
                profile: p,
                mcps,
                authMode: t.authMode,
                gatewayBaseUrl: relayBrokerBase,
                ...(memoryEnabled ? { memory: { count: memoryCount } } : {}),
                questionsEnabled: true,
                answeredQuestions: priorQuestions,
              }),
            getRepoBundleBase64: () => repoBundleBase64,
          },
          task.workspaceId
        ),
        brokerBindHost,
        0
      );
      try {
        await executeTask({
          task,
          db,
          blobStore,
          runtime,
          storage,
          hostProbe: probe,
          image: agentImage,
          network: daemonCfg.config.runtime.network,
          cacheVolume: "",
          gatewayPort: brokerServer.port,
          config: config.resolved,
          workspaceId: task.workspaceId,
          workspaceSlug: workspace.slug,
          workOutputDir: workspace.workOutputDir || undefined,
          isolatedRelay: {
            relayImage,
            installId,
            repoDir: repoIsGit ? workspace.inputDir : undefined,
            gitMode: daemonCfg.config.runtime.gitMode,
            credentialEnv: resolvedCreds.credentialEnv,
            signal,
          },
          withVisualLock: (fn) => visualSemaphore.run(fn),
        });
      } finally {
        await brokerServer.close();
        if (bundleTmpDir) {
          await rm(bundleTmpDir, { recursive: true, force: true }).catch(() => {});
        }
      }
    },
  });

  await daemon.start();
  const handleExit = async () => {
    await daemon.stop();
    db.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void handleExit());
  process.on("SIGTERM", () => void handleExit());
}

async function cmdDown() {
  const daemonCfg = await loadDaemonConfig(getLdcaHome());
  const portPath = path.join(daemonCfg.ldcaHome, "daemon.port");
  const tokenPath = path.join(daemonCfg.ldcaHome, "control.token");
  if (!existsSync(portPath) || !existsSync(tokenPath)) {
    console.log("No running LDCA daemon port/token found.");
    return;
  }
  const port = Number(readFileSync(portPath, "utf8").trim());
  const token = readFileSync(tokenPath, "utf8").trim();
  const res = await fetch(`http://${daemonCfg.config.gateway.controlHost}:${port}/daemon/shutdown`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    throw new Error(`Daemon shutdown request failed (${res.status}): ${await res.text()}`);
  }
  console.log(`Requested graceful shutdown of LDCA daemon on port ${port}.`);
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

function getFlagValue(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === flag && args[i + 1]) return args[i + 1];
    if (a.startsWith(`${flag}=`)) return a.slice(flag.length + 1);
  }
  return undefined;
}

function openDaemonDb(ldcaHome: string): { db: FactoryDatabase; blobStore: LocalBlobStore } {
  const dbPath = path.join(ldcaHome, "factory.sqlite");
  const blobsDir = path.join(ldcaHome, "blobs");
  mkdirSync(blobsDir, { recursive: true });
  const blobStore = new LocalBlobStore(blobsDir);
  const db = new FactoryDatabase(dbPath, {
    writeLegacyBlob: (workspaceId, bytes) => {
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const wsDir = path.join(blobsDir, workspaceId);
      mkdirSync(wsDir, { recursive: true });
      writeFileSync(path.join(wsDir, sha256), bytes);
      return { blobKey: `${workspaceId}/${sha256}`, bytes: bytes.byteLength, sha256 };
    },
  });
  return { db, blobStore };
}

async function cmdInit() {
  const targetDir = positionals[1] ?? ".";
  const name = getFlagValue(positionals, "--name");
  const force = positionals.includes("--force");
  const res = await initWorkspaceTemplate(targetDir, { name, force });
  console.log(`Initialized workspace template:`);
  console.log(`  config: ${res.configPath}`);
  console.log(`  inbox:  ${res.inboxDir}`);
  console.log(`Next: ldca attach "${path.resolve(targetDir)}" --output "<output-dir>"`);
}

async function cmdAttach() {
  const inputDir = positionals[1];
  if (!inputDir) {
    console.error("Usage: ldca attach <dir> [--output <dir>] [--name <slug>] [--max-concurrent N] [--relocate <ws>] [--yes]");
    process.exit(1);
  }
  const outputDir = getFlagValue(positionals, "--output");
  const workOutputDir = getFlagValue(positionals, "--work-output");
  const slug = getFlagValue(positionals, "--name");
  const relocate = getFlagValue(positionals, "--relocate");
  const maxConcRaw = getFlagValue(positionals, "--max-concurrent");
  const maxConcurrent = maxConcRaw !== undefined ? Number(maxConcRaw) : undefined;
  const daemon = await loadDaemonConfig(getLdcaHome());
  const { db } = openDaemonDb(daemon.ldcaHome);
  try {
    const { workspace, config } = await attachWorkspace({
      db,
      daemon,
      inputDir,
      outputDir,
      ...(workOutputDir !== undefined ? { workOutputDir } : {}),
      slug,
      maxConcurrent,
      relocate,
    });
    console.log(`${relocate ? "Relocated" : "Attached"} workspace "${workspace.slug}" (${workspace.id}):`);
    console.log(`  input:       ${workspace.inputDir}`);
    console.log(`  inbox:       ${config.inboxDir}`);
    console.log(`  work output: ${workspace.workOutputDir || "(default: repo worktree branch)"}`);
    console.log(`  artifacts:   ${workspace.outputDir}`);
    console.log(`  config: ${workspace.configPath}`);
    console.log(`  caps:   egress=[${config.capabilities.egressAllowlist.join(", ")}] adapters=[${config.capabilities.adapters.join(", ")}] hooks=[${config.capabilities.hooks.join(", ")}]`);
    const relOut = path.relative(workspace.inputDir, workspace.outputDir);
    if (relOut && !relOut.startsWith("..") && !path.isAbsolute(relOut) && (await isGitRepository(workspace.inputDir))) {
      console.log(`  tip:    add "${relOut.replaceAll("\\", "/")}/" to .gitignore so exported bundles and worktrees stay untracked.`);
    }
    if (config.sharedMcpRefs.length > 0) {
      console.log(`  shared MCP refs (require \`ldca auth grant <mcp> --workspace ${workspace.slug}\`): ${config.sharedMcpRefs.join(", ")}`);
    }
  } finally {
    db.close();
  }
}

async function cmdDetach() {
  const target = positionals[1];
  if (!target) {
    console.error("Usage: ldca detach <ws> [--cancel-running] [--purge]");
    process.exit(1);
  }
  const daemon = await loadDaemonConfig(getLdcaHome());
  const { db } = openDaemonDb(daemon.ldcaHome);
  try {
    const ws = await detachWorkspace({
      db,
      idOrSlug: target,
      cancelRunning: positionals.includes("--cancel-running"),
      purge: positionals.includes("--purge"),
    });
    console.log(`Detached workspace "${ws.slug}" (${ws.id}) [status=${positionals.includes("--purge") ? "purged" : ws.status}]. User files untouched.`);
  } finally {
    db.close();
  }
}

async function cmdList() {
  const daemon = await loadDaemonConfig(getLdcaHome());
  const { db } = openDaemonDb(daemon.ldcaHome);
  try {
    const list = await db.registry.listWorkspaces();
    if (list.length === 0) {
      console.log("No workspaces registered.");
      return;
    }
    for (const w of list) {
      console.log(`${w.slug}  (${w.id})  [${w.status}]  in="${w.inputDir || "(none)"}"  out="${w.outputDir || "(none)"}"`);
      if (w.statusDetail) console.log(`    detail: ${w.statusDetail}`);
    }
  } finally {
    db.close();
  }
}

async function cmdReload() {
  const target = positionals[1];
  const daemon = await loadDaemonConfig(getLdcaHome());
  const { db } = openDaemonDb(daemon.ldcaHome);
  try {
    const targets = target
      ? [target]
      : (await db.registry.listWorkspaces()).filter((w) => w.inputDir).map((w) => w.id);
    for (const t of targets) {
      const res = await reloadWorkspace({ db, daemon, idOrSlug: t });
      console.log(`${res.workspace.slug} -> ${res.status}${res.expansions ? ` (${res.expansions.join(", ")})` : ""}${res.error ? ` (${res.error})` : ""}`);
    }
  } finally {
    db.close();
  }
}

async function cmdTrust() {
  const target = positionals[1];
  if (!target) {
    console.error("Usage: ldca trust <ws>");
    process.exit(1);
  }
  const daemon = await loadDaemonConfig(getLdcaHome());
  const { db } = openDaemonDb(daemon.ldcaHome);
  try {
    const res = await trustWorkspace({ db, daemon, idOrSlug: target });
    console.log(`Approved capabilities for "${res.workspace.slug}" (${res.workspace.id}).`);
  } finally {
    db.close();
  }
}

async function cmdPauseResume(next: "paused" | "active") {
  const target = positionals[1];
  if (!target) {
    console.error(`Usage: ldca ${next === "paused" ? "pause" : "resume"} <ws>`);
    process.exit(1);
  }
  const daemon = await loadDaemonConfig(getLdcaHome());
  const { db } = openDaemonDb(daemon.ldcaHome);
  try {
    const ws = await setWorkspaceStatus(db, target, next);
    console.log(`Workspace "${ws.slug}" is now ${ws.status}.`);
  } finally {
    db.close();
  }
}

async function cmdAuth() {
  const sub = positionals[1] ?? "status";
  const wsFlag = getFlagValue(positionals, "--workspace");
  const sharedFlag = positionals.includes("--shared");

  if (wsFlag || sharedFlag || sub === "grant") {
    const daemon = await loadDaemonConfig(getLdcaHome());
    const { db } = openDaemonDb(daemon.ldcaHome);
    const authManager = new AuthSessionManager(db, daemon.ldcaHome, SHARED_AUTH_SCOPE);
    try {
      let scope = SHARED_AUTH_SCOPE;
      if (wsFlag) {
        const ws = await resolveWorkspace(db, wsFlag);
        if (!ws) throw new Error(`Unknown workspace: ${wsFlag}`);
        scope = ws.id;
      }

      if (sub === "grant") {
        const mcpName = positionals[2];
        if (!mcpName || !wsFlag) {
          console.error("Usage: ldca auth grant <mcp-name> --workspace <ws>");
          process.exit(1);
        }
        await db.authVault.grant(mcpName, scope);
        console.log(`Granted shared MCP "${mcpName}" access to workspace "${wsFlag}" (${scope}).`);
        return;
      }

      if (sub === "status") {
        const rows = db.listAuthSessions(wsFlag ? scope : undefined);
        if (rows.length === 0) {
          console.log("No cached auth sessions.");
          return;
        }
        for (const r of rows) {
          console.log(`scope=${r.scope} name=${r.name} strategy=${r.strategy} v=${r.version} expires=${r.expiresAt ?? "never"}`);
        }
        return;
      }

      if (sub === "login") {
        const mcpName = positionals[2];
        if (!mcpName) {
          console.error("Usage: ldca auth login <name> (--workspace <ws> | --shared) [--from-file <path>] [--expires-in <sec>] [--token-stdin]");
          console.error("  Plan auth keys: subscription:claude-code, subscription:codex-cli (--from-file ~/.codex/auth.json),");
          console.error("                  subscription:gemini-cli (--from-file ~/.gemini/oauth_creds.json), subscription:copilot-cli");
          console.error("  API key keys:   apikey:antigravity-cli, apikey:gemini-cli, apikey:codex-cli, apikey:openai-compatible, apikey:<profile>");
          process.exit(1);
        }
        const expiresRaw = getFlagValue(positionals, "--expires-in");
        const expiresInSec = expiresRaw ? Number(expiresRaw) : undefined;
        const fromFile = getFlagValue(positionals, "--from-file");
        const fromStdin = positionals.includes("--token-stdin");
        let token = "";
        if (fromFile) {
          const resolvedFile = fromFile.startsWith("~/") || fromFile.startsWith("~\\")
            ? path.join(os.homedir(), fromFile.slice(2))
            : path.resolve(fromFile);
          token = (await readFile(resolvedFile, "utf8")).trim();
        } else {
          token =
            process.env.LDCA_AUTH_TOKEN?.trim() ||
            (await readSecret(`Enter token/API key or JSON for "${mcpName}" (scope=${scope}): `, fromStdin));
        }
        if (!token) throw new Error("Empty token provided; aborting.");
        if (mcpName.includes("copilot") && token.startsWith("ghp_")) {
          throw new Error(
            'Classic PATs ("ghp_...") are rejected by GitHub Copilot CLI. Use a fine-grained PAT ("github_pat_...") with "Copilot Requests" permission or `gh auth token`.'
          );
        }
        const saved = authManager.setToken(mcpName, "bearer", token, { scope, expiresInSec });
        console.log(`Saved encrypted auth session for "${mcpName}" (scope=${scope}, expires=${saved.expiresAt ?? "never"}).`);
        return;
      }

      if (sub === "logout") {
        const mcpName = positionals[2];
        if (!mcpName) {
          console.error("Usage: ldca auth logout <mcp-name> (--workspace <ws> | --shared)");
          process.exit(1);
        }
        const removed = authManager.clearToken(mcpName, scope);
        console.log(removed ? `Cleared auth session for "${mcpName}" (scope=${scope}).` : `No auth session found for "${mcpName}" (scope=${scope}).`);
        return;
      }
      console.error(`Unknown auth subcommand "${sub}". Available: status, login, logout, grant`);
      process.exit(1);
    } finally {
      db.close();
    }
  }

  const cfg = await loadConfig();
  const storage = makeStorage(cfg);
  await storage.ensureLocalDirs();
  const { db } = openDatabase(storage);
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
        console.error("Usage: pnpm ldca auth login <mcp-name> [--workspace <ws> | --shared] [--expires-in <sec>] [--token-stdin]");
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
      const expiresRaw = getFlagValue(positionals, "--expires-in");
      const expiresInSec = expiresRaw ? Number(expiresRaw) : mcp.auth.ttlSec;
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

    console.error(`Unknown auth subcommand "${sub}". Available: status, login, logout, grant`);
    process.exit(1);
  } finally {
    db.close();
  }
}

async function cmdUi() {
  const portRaw = getFlagValue(positionals, "--port");
  const port = portRaw !== undefined ? Number(portRaw) : 4320;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid --port value: ${portRaw}`);
  }
  const openBrowser = !positionals.includes("--no-open");
  const server = await startUiServer({
    port,
    openBrowser,
    ldcaHome: getLdcaHome(),
    repoRoot: rootDir,
  });
  console.log(`LDCA Control UI: ${server.url} (loopback BFF; Ctrl+C to stop)`);
  const handleExit = async () => {
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void handleExit());
  process.on("SIGTERM", () => void handleExit());
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function cmdMemory() {
  const sub = positionals[1] ?? "list";
  const wsFlag = getFlagValue(positionals, "--workspace");
  const isShared = positionals.includes("--shared");
  const daemon = await loadDaemonConfig(getLdcaHome());
  const { db } = openDaemonDb(daemon.ldcaHome);
  const memCfg = daemon.config.memory;
  const service = new MemoryService({
    provider: createMemoryProvider(memCfg.provider, { factoryDb: db }),
    enabled: memCfg.enabled,
    allowShared: memCfg.allowShared,
    trustedTriggers: memCfg.trustedTriggers,
    limits: memCfg.limits,
    auditSink: (wsId) => db.forWorkspace(wsId),
  });

  try {
    const resolveScope = async (): Promise<string> => {
      if (isShared) return SHARED_MEMORY_SCOPE;
      if (!wsFlag) {
        throw new Error("Specify --workspace <ws> or --shared");
      }
      const ws = await resolveWorkspace(db, wsFlag);
      if (!ws) throw new Error(`Unknown workspace: ${wsFlag}`);
      return ws.id;
    };

    if (sub === "list") {
      const scope = await resolveScope();
      const statusRaw = getFlagValue(positionals, "--status");
      const statuses: MemoryStatus[] | undefined =
        statusRaw && statusRaw !== "all" ? [MemoryStatusSchema.parse(statusRaw)] : undefined;
      const kindRaw = getFlagValue(positionals, "--kind");
      const kind: MemoryKind | undefined = kindRaw ? MemoryKindSchema.parse(kindRaw) : undefined;
      const entries = await service.listForOperator(scope, {
        ...(statuses ? { statuses } : {}),
        ...(kind ? { kind } : {}),
      });
      if (entries.length === 0) {
        console.log(`No memories in scope "${scope}".`);
        return;
      }
      for (const e of entries) {
        const tags = e.tags.length ? ` [${e.tags.join(",")}]` : "";
        console.log(
          `${e.id}  [${e.status}]  [${e.trust}]  [${e.kind}]  use=${e.useCount}  ${e.title}${tags}`
        );
      }
      return;
    }

    if (sub === "show") {
      const id = positionals[2];
      if (!id) throw new Error("Usage: ldca memory show <id> (--workspace <ws> | --shared)");
      const scope = await resolveScope();
      const e = await service.getForOperator(scope, id);
      if (!e) throw new Error(`Memory "${id}" not found in scope "${scope}"`);
      console.log(
        `id: ${e.id}\nscope: ${e.scope}\nstatus: ${e.status}\ntrust: ${e.trust}\nkind: ${e.kind}\ntitle: ${e.title}\ntags: ${e.tags.join(", ") || "-"}\nimportance: ${e.importance}\nuseCount: ${e.useCount}\nsupersedesId: ${e.supersedesId ?? "-"}\nupdated: ${e.updatedAt}\n\n${e.body}`
      );
      return;
    }

    if (sub === "add") {
      const scope = await resolveScope();
      const kind = getFlagValue(positionals, "--kind");
      const title = getFlagValue(positionals, "--title");
      const tagsRaw = getFlagValue(positionals, "--tags") ?? "";
      const importanceRaw = getFlagValue(positionals, "--importance");
      if (!kind || !title) {
        throw new Error(
          'Usage: ldca memory add (--workspace <ws> | --shared) --kind decision|gotcha|fact|command --title "<sentence>" [--tags a,b] [--importance 1-5] < body'
        );
      }
      const body = (await readAllStdin()).trim();
      if (!body) throw new Error("Memory body on stdin is empty");
      const res = await service.createForOperator(scope, {
        kind,
        title,
        body,
        tags: tagsRaw.split(",").map((s) => s.trim()).filter(Boolean),
        ...(importanceRaw !== undefined ? { importance: Number(importanceRaw) } : {}),
      });
      console.log(
        `${res.deduplicated ? "Deduplicated" : "Saved"} ${res.entry.id} (scope=${scope}, status=${res.entry.status}).`
      );
      return;
    }

    if (sub === "promote") {
      const id = positionals[2];
      if (!id || !wsFlag) throw new Error("Usage: ldca memory promote <id> --workspace <ws>");
      const scope = await resolveScope();
      const entry = await service.promoteForOperator(scope, id);
      console.log(`Promoted ${entry.id} -> active (scope=${scope}).`);
      return;
    }

    if (sub === "archive") {
      const id = positionals[2];
      if (!id) throw new Error("Usage: ldca memory archive <id> (--workspace <ws> | --shared)");
      const scope = await resolveScope();
      const entry = await service.archiveForOperator(scope, id);
      console.log(`Archived ${entry.id} (scope=${scope}).`);
      return;
    }

    if (sub === "share") {
      const id = positionals[2];
      if (!id || !wsFlag) throw new Error("Usage: ldca memory share <id> --workspace <ws>");
      const ws = await resolveWorkspace(db, wsFlag);
      if (!ws) throw new Error(`Unknown workspace: ${wsFlag}`);
      const res = await service.shareFromWorkspace(ws.id, id);
      console.log(
        `${res.deduplicated ? "Already shared as" : "Shared as"} ${res.entry.id} (scope=shared, trust=operator).`
      );
      return;
    }

    if (sub === "delete") {
      const id = positionals[2];
      if (!id) throw new Error("Usage: ldca memory delete <id> (--workspace <ws> | --shared)");
      const scope = await resolveScope();
      const ok = await service.deleteForOperator(scope, id);
      console.log(
        ok ? `Deleted ${id} from scope "${scope}".` : `Memory "${id}" not found in scope "${scope}".`
      );
      return;
    }

    throw new Error(
      `Unknown memory subcommand "${sub}". Available: list, show, add, promote, archive, share, delete`
    );
  } finally {
    db.close();
  }
}

const cmd = positionals[0] ?? "doctor";
const handlers: Record<string, () => Promise<void>> = {
  doctor: cmdDoctor,
  "build-image": cmdBuildImage,
  "build-images": cmdBuildImages,
  start: cmdStart,
  "run-once": cmdRunOnce,
  status: cmdStatus,
  up: cmdUp,
  down: cmdDown,
  ui: cmdUi,
  visual: cmdVisual,
  config: cmdConfig,
  auth: cmdAuth,
  memory: cmdMemory,
  init: cmdInit,
  attach: cmdAttach,
  detach: cmdDetach,
  list: cmdList,
  reload: cmdReload,
  trust: cmdTrust,
  pause: () => cmdPauseResume("paused"),
  resume: () => cmdPauseResume("active"),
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
