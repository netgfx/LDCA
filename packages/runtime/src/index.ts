import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import type {
  ContainerRunResult,
  ContainerRunSpec,
  HostProbe,
  RuntimeAdapter,
  TaskEnvelope,
  VerificationResult,
} from "@ldca/contracts";

const execFileAsync = promisify(execFile);
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Safe subprocess execution via argument arrays (never shell string interpolation). */
function runBinary(
  bin: string,
  args: string[],
  opts: {
    stdin?: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    onTimeout?: () => Promise<void> | void;
  } = {}
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      ...(opts.env ? { env: opts.env } : {}),
    });
    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;

    const append = (target: "stdout" | "stderr", chunk: string) => {
      if (target === "stdout") {
        if (stdout.length >= MAX_OUTPUT_BYTES) {
          if (!stdoutTruncated) {
            stdoutTruncated = true;
            stdout += "\n[ldca] stdout truncated at 4 MiB\n";
          }
          return;
        }
        stdout += chunk.slice(0, MAX_OUTPUT_BYTES - stdout.length);
      } else {
        if (stderr.length >= MAX_OUTPUT_BYTES) {
          if (!stderrTruncated) {
            stderrTruncated = true;
            stderr += "\n[ldca] stderr truncated at 4 MiB\n";
          }
          return;
        }
        stderr += chunk.slice(0, MAX_OUTPUT_BYTES - stderr.length);
      }
    };

    const timer =
      opts.timeoutMs && opts.timeoutMs > 0
        ? setTimeout(async () => {
            if (settled) return;
            settled = true;
            child.kill("SIGKILL");
            try {
              await opts.onTimeout?.();
            } catch {
              // ignore cleanup errors on timeout
            }
            resolve({
              exitCode: 124,
              stdout,
              stderr: `${stderr}\n[ldca] timed out after ${opts.timeoutMs}ms`,
            });
          }, opts.timeoutMs)
        : undefined;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => append("stdout", chunk));
    child.stderr.on("data", (chunk: string) => append("stderr", chunk));
    // Guard against EPIPE if a container/verifier exits before consuming stdin (B13).
    child.stdin.on("error", () => {});

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ exitCode: 127, stdout, stderr: `${stderr}\n${err.message}` });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout, stderr });
    });

    if (opts.stdin !== undefined) {
      child.stdin.write(opts.stdin);
    }
    child.stdin.end();
  });
}

async function detectRuntimeBin(preferred: "podman" | "docker"): Promise<"podman" | "docker"> {
  const order: Array<"podman" | "docker"> =
    preferred === "podman" ? ["podman", "docker"] : ["docker", "podman"];
  for (const bin of order) {
    try {
      await execFileAsync(bin, ["--version"], { timeout: 5000 });
      return bin;
    } catch {
      // try next
    }
  }
  throw new Error("Neither podman nor docker was found in PATH.");
}

/**
 * Cross-platform Podman/Docker RuntimeAdapter.
 * Works identically on Windows (WSL2 Podman), macOS (Apple Hypervisor), and Linux (rootless Podman).
 * Future cloud sibling: CloudflareRuntimeAdapter (Dynamic Workers + Cloud Sandboxes).
 */
export class PodmanRuntimeAdapter implements RuntimeAdapter {
  private bin: "podman" | "docker" | null = null;

  constructor(private readonly preferred: "podman" | "docker" = "podman") {}

  private async getBin(): Promise<"podman" | "docker"> {
    if (!this.bin) {
      this.bin = await detectRuntimeBin(this.preferred);
    }
    return this.bin;
  }

  async probe(): Promise<HostProbe> {
    const bin = await this.getBin();
    const { stdout: verOut } = await execFileAsync(bin, ["--version"], { timeout: 5000 });

    let rootless = false;
    let cgroupVersion = "unknown";
    let selinuxEnforcing = false;
    let gatewayHost = "host.containers.internal";

    if (bin === "podman") {
      try {
        const { stdout } = await execFileAsync(
          bin,
          ["info", "--format", "{{.Host.Security.Rootless}}|{{.Host.CgroupsVersion}}|{{.Host.Security.SELinuxEnabled}}"],
          { timeout: 10000 }
        );
        const [r, cg, se] = stdout.trim().split("|");
        rootless = r === "true";
        cgroupVersion = cg || "unknown";
        selinuxEnforcing = process.platform === "linux" && se === "true";
      } catch {
        // leave defaults
      }

      // On Windows WSL2 NAT mode, `host.containers.internal` resolves to the WSL2 Linux VM
      // rather than the Windows host. The Windows host is the WSL2 VM's default route gateway.
      if (process.platform === "win32") {
        try {
          const { stdout: routeOut } = await execFileAsync(
            bin,
            ["machine", "ssh", "--", "ip", "route", "show", "default"],
            { timeout: 10000 }
          );
          const match = routeOut.match(/default\s+via\s+(\d+\.\d+\.\d+\.\d+)/);
          if (match?.[1]) {
            gatewayHost = match[1];
          }
        } catch {
          // fall back to host.containers.internal (e.g. WSL mirrored networking)
        }
      }
    }

    return {
      os: process.platform,
      arch: process.arch,
      runtimeBin: bin,
      runtimeVersion: verOut.trim(),
      rootless,
      cgroupVersion,
      selinuxEnforcing,
      gatewayHost,
    };
  }

  async ensureNetwork(name: string): Promise<void> {
    const bin = await this.getBin();
    const check = await runBinary(bin, ["network", "exists", name], { timeoutMs: 8000 });
    if (check.exitCode === 0) return;
    const res = await runBinary(bin, ["network", "create", name], { timeoutMs: 10000 });
    if (res.exitCode !== 0 && !res.stderr.includes("already exists")) {
      throw new Error(`Failed to create network ${name}: ${res.stderr}`);
    }
  }

  async ensureVolume(name: string): Promise<void> {
    const bin = await this.getBin();
    const check = await runBinary(bin, ["volume", "exists", name], { timeoutMs: 8000 });
    if (check.exitCode === 0) return;
    const res = await runBinary(bin, ["volume", "create", name], { timeoutMs: 10000 });
    if (res.exitCode !== 0 && !res.stderr.includes("already exists")) {
      throw new Error(`Failed to create volume ${name}: ${res.stderr}`);
    }
  }

  async buildImage(tag: string, contextDir: string, containerfile: string): Promise<void> {
    const bin = await this.getBin();
    const res = await runBinary(
      bin,
      ["build", "-t", tag, "-f", containerfile, contextDir],
      { timeoutMs: 180_000 }
    );
    if (res.exitCode !== 0) {
      throw new Error(`Container build failed (${res.exitCode}):\n${res.stderr}\n${res.stdout}`);
    }
  }

  async killContainer(name: string): Promise<void> {
    const bin = await this.getBin();
    await runBinary(bin, ["rm", "-f", name], { timeoutMs: 10_000 });
  }

  /** Create a per-run --internal network with DNS disabled (falls back to --internal if unsupported). */
  async ensureInternalNetwork(name: string): Promise<void> {
    const bin = await this.getBin();
    const check = await runBinary(bin, ["network", "exists", name], { timeoutMs: 8000 });
    if (check.exitCode === 0) return;
    let res = await runBinary(bin, ["network", "create", "--internal", "--disable-dns", name], {
      timeoutMs: 10_000,
    });
    if (res.exitCode !== 0 && /unknown flag|disable-dns/i.test(res.stderr)) {
      res = await runBinary(bin, ["network", "create", "--internal", name], { timeoutMs: 10_000 });
    }
    if (res.exitCode !== 0 && !res.stderr.includes("already exists")) {
      throw new Error(`Failed to create internal network ${name}: ${res.stderr}`);
    }
  }

  /** Check whether a local container image exists without pulling. */
  async imageExists(tag: string): Promise<boolean> {
    const bin = await this.getBin();
    const res = await runBinary(bin, ["image", "exists", tag], { timeoutMs: 8_000 });
    return res.exitCode === 0;
  }

  /** Remove a per-run network cleanly (best-effort). */
  async removeNetwork(name: string): Promise<void> {
    const bin = await this.getBin();
    await runBinary(bin, ["network", "rm", "-f", name], { timeoutMs: 10_000 });
  }

  /**
   * Execute an agent container strictly on a per-run --internal, DNS-disabled network
   * behind an ephemeral ldca-relay sidecar. Never mounts host credentials or .git.
   */
  async runIsolatedAgentWithRelay(params: {
    task: TaskEnvelope;
    image: string;
    relayImage: string;
    hostNetwork: string;
    hostBrokerUrl: string;
    taskToken: string;
    hostProbe: HostProbe;
    installId: string;
    workspaceId: string;
    attempt: number;
    agentMode: string;
    subscriptionToken?: string;
    extraEnv?: Record<string, string>;
    signal?: AbortSignal;
  }): Promise<ContainerRunResult> {
    const bin = await this.getBin();
    const started = Date.now();
    const hasRelay = await this.imageExists(params.relayImage);
    if (!hasRelay) {
      throw new Error(
        `Relay image "${params.relayImage}" not found. Build it with: ${bin} build -t ${params.relayImage} -f containers/Containerfile.relay containers`
      );
    }

    const safeId = params.task.id.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 48);
    const internalNet = `ldca-int-${safeId}`;
    const relayName = `ldca-relay-${safeId}`;
    const agentName = `ldca-agent-${safeId}`;

    await this.ensureNetwork(params.hostNetwork);
    await this.ensureInternalNetwork(internalNet);

    const relayRunArgs = this.buildRelayRunArgs({
      name: relayName,
      relayImage: params.relayImage,
      internalNetwork: internalNet,
      hostNetwork: params.hostNetwork,
      hostBrokerUrl: params.hostBrokerUrl,
      egressAllowlist: params.task.sandbox.egressAllowlist,
      installId: params.installId,
      workspaceId: params.workspaceId,
      taskId: params.task.id,
    });
    const detachedRelayArgs = ["run", "-d", ...relayRunArgs.slice(1)];
    if (bin === "docker" || process.platform === "linux") {
      detachedRelayArgs.splice(detachedRelayArgs.length - 1, 0, "--add-host", "host.containers.internal:host-gateway");
    }

    const cleanup = async () => {
      await runBinary(bin, ["rm", "-f", agentName], { timeoutMs: 10_000 });
      await runBinary(bin, ["rm", "-f", relayName], { timeoutMs: 10_000 });
      await runBinary(bin, ["network", "rm", "-f", internalNet], { timeoutMs: 10_000 });
    };

    const onAbort = () => {
      void cleanup();
    };
    params.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const relayStart = await runBinary(bin, detachedRelayArgs, { timeoutMs: 20_000 });
      if (relayStart.exitCode !== 0) {
        throw new Error(`Failed to start relay container ${relayName}: ${relayStart.stderr}`);
      }

      // Brief readiness pause so relay HTTP listeners bind before agent fetches /broker/context.
      await new Promise((r) => setTimeout(r, 300));

      const agentArgs = this.buildIsolatedAgentRunArgs({
        name: agentName,
        image: params.image,
        internalNetwork: internalNet,
        relayHost: relayName,
        cpus: params.task.sandbox.cpus,
        memoryMb: params.task.sandbox.memoryMb,
        pidsLimit: params.task.sandbox.pidsLimit,
        agentMode: params.agentMode,
        installId: params.installId,
        workspaceId: params.workspaceId,
        taskId: params.task.id,
        attempt: params.attempt,
        hasSubscriptionToken: Boolean(params.subscriptionToken),
        extraEnv: params.extraEnv,
      });

      const spawnEnv: NodeJS.ProcessEnv = {
        ...process.env,
        LDCA_TASK_TOKEN: params.taskToken,
      };
      if (params.subscriptionToken) {
        spawnEnv.CLAUDE_CODE_OAUTH_TOKEN = params.subscriptionToken;
      }

      const res = await runBinary(bin, agentArgs, {
        timeoutMs: params.task.sandbox.timeoutSec * 1000,
        env: spawnEnv,
        onTimeout: cleanup,
      });
      return {
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr: res.stderr,
        durationMs: Date.now() - started,
      };
    } finally {
      params.signal?.removeEventListener("abort", onAbort);
      await cleanup();
    }
  }

  /** Remove stale containers labeled with this LDCA install ID (safe orphan recovery). */
  async cleanupOrphanContainers(installId: string): Promise<number> {
    const bin = await this.getBin();
    const list = await runBinary(
      bin,
      ["ps", "-a", "--filter", `label=ldca.install=${installId}`, "--format", "{{.Names}}"],
      { timeoutMs: 10_000 }
    );
    if (list.exitCode !== 0) return 0;
    const names = list.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const n of names) {
      await runBinary(bin, ["rm", "-f", n], { timeoutMs: 10_000 });
    }
    return names.length;
  }

  /** Build hardened argv for the per-run ldca-relay container (zero secrets stored inside). */
  buildRelayRunArgs(params: {
    name: string;
    relayImage: string;
    internalNetwork: string;
    hostNetwork: string;
    hostBrokerUrl: string;
    egressAllowlist: string[];
    installId: string;
    workspaceId: string;
    taskId: string;
  }): string[] {
    return [
      "run",
      "--rm",
      "--init",
      "--name",
      params.name,
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,size=16m",
      "--memory",
      "128m",
      "--pids-limit",
      "64",
      "--label",
      `ldca.install=${params.installId}`,
      "--label",
      `ldca.workspace=${params.workspaceId}`,
      "--label",
      `ldca.task=${params.taskId}`,
      "--network",
      params.internalNetwork,
      "--network",
      params.hostNetwork,
      "-e",
      `LDCA_HOST_BROKER_URL=${params.hostBrokerUrl}`,
      "-e",
      `LDCA_EGRESS_ALLOWLIST=${params.egressAllowlist.join(",")}`,
      params.relayImage,
    ];
  }

  /**
   * Build hardened argv for an isolated agent container wired strictly through ldca-relay.
   * Uses bare `-e NAME` inheritance for secrets so tokens never appear in host process arguments,
   * and NEVER mounts ~/.claude, ~/.gemini, ~/.codex, or /cache.
   */
  buildIsolatedAgentRunArgs(params: {
    name: string;
    image: string;
    internalNetwork: string;
    relayHost: string;
    relayBrokerPort?: number;
    relayProxyPort?: number;
    cpus: number;
    memoryMb: number;
    pidsLimit: number;
    agentMode: string;
    installId: string;
    workspaceId: string;
    taskId: string;
    attempt: number;
    hasSubscriptionToken?: boolean;
    extraEnv?: Record<string, string>;
  }): string[] {
    const brokerPort = params.relayBrokerPort ?? 4312;
    const proxyPort = params.relayProxyPort ?? 8888;
    const proxyUrl = `http://${params.relayHost}:${proxyPort}`;
    const args: string[] = [
      "run",
      "--rm",
      "--init",
      "--name",
      params.name,
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,size=64m",
      "--tmpfs",
      "/tmp/ldca-session:rw,nosuid,size=64m",
      "--tmpfs",
      "/workspace:rw,nosuid,size=512m,mode=1777",
      "--cpus",
      String(params.cpus),
      "--memory",
      `${params.memoryMb}m`,
      "--pids-limit",
      String(params.pidsLimit),
      "--label",
      `ldca.install=${params.installId}`,
      "--label",
      `ldca.workspace=${params.workspaceId}`,
      "--label",
      `ldca.task=${params.taskId}`,
      "--label",
      `ldca.attempt=${params.attempt}`,
      "--network",
      params.internalNetwork,
      "-e",
      "HOME=/tmp/ldca-session/home",
      "-e",
      `HTTP_PROXY=${proxyUrl}`,
      "-e",
      `HTTPS_PROXY=${proxyUrl}`,
      "-e",
      `NO_PROXY=127.0.0.1,localhost,${params.relayHost}`,
    ];

    if (params.extraEnv) {
      for (const [k, v] of Object.entries(params.extraEnv)) {
        if (k === "LDCA_GATEWAY_URL" || k === "LDCA_TASK_TOKEN" || k === "CLAUDE_CODE_OAUTH_TOKEN") {
          continue;
        }
        args.push("-e", `${k}=${v}`);
      }
    }

    args.push(
      "-e",
      `LDCA_GATEWAY_URL=http://${params.relayHost}:${brokerPort}`,
      "-e",
      "LDCA_TASK_TOKEN",
      "-e",
      `LDCA_AGENT_MODE=${params.agentMode}`
    );
    if (params.hasSubscriptionToken) {
      args.push("-e", "CLAUDE_CODE_OAUTH_TOKEN");
    }
    args.push(params.image, "node", "/bootstrap/agent-bootstrap.mjs");
    return args;
  }

  async runAgentContainer(spec: ContainerRunSpec): Promise<ContainerRunResult> {
    const bin = await this.getBin();
    const started = Date.now();
    const containerName = `ldca-agent-${spec.task.id}`;
    const args: string[] = [
      "run",
      "--rm",
      "--name",
      containerName,
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,size=64m",
      "--tmpfs",
      "/workspace:rw,nosuid,size=256m,mode=1777",
      "--cpus",
      String(spec.task.sandbox.cpus),
      "--memory",
      `${spec.task.sandbox.memoryMb}m`,
      "--pids-limit",
      String(spec.task.sandbox.pidsLimit),
      "--network",
      spec.network,
    ];

    // Cross-platform host gateway resolution
    if (bin === "docker" || process.platform === "linux") {
      args.push("--add-host", "host.containers.internal:host-gateway");
    }
    if (bin === "podman" && process.platform === "linux" && spec.hostProbe.rootless) {
      args.push("--userns=keep-id");
    }

    // Non-secret profile env vars (added before gateway auth vars so they cannot override them)
    if (spec.env) {
      for (const [k, v] of Object.entries(spec.env)) {
        if (k === "LDCA_GATEWAY_URL" || k === "LDCA_TASK_TOKEN") continue;
        args.push("-e", `${k}=${v}`);
      }
    }

    // Inherit LDCA_TASK_TOKEN from spawn env so the token value never appears in host process args.
    args.push(
      "-e",
      `LDCA_GATEWAY_URL=${spec.gatewayUrl}`,
      "-e",
      "LDCA_TASK_TOKEN",
      "-e",
      `LDCA_AGENT_MODE=${spec.env?.LDCA_AGENT_MODE ?? spec.task.agent}`,
      spec.image,
      "node",
      "/bootstrap/agent-bootstrap.mjs"
    );

    const res = await runBinary(bin, args, {
      timeoutMs: spec.task.sandbox.timeoutSec * 1000,
      env: { ...process.env, LDCA_TASK_TOKEN: spec.taskToken },
      // Force-remove the container on timeout so it cannot keep running detached (B5).
      onTimeout: () => this.killContainer(containerName),
    });
    return {
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      durationMs: Date.now() - started,
    };
  }

  /**
   * Second clean sandbox with --network=none and zero mounts.
   * Artifact bytes flow via stdin so it works identically on Windows, macOS, and Linux.
   */
  async runVerifierContainer(params: {
    image: string;
    task: TaskEnvelope;
    artifactContent: string;
  }): Promise<VerificationResult> {
    const bin = await this.getBin();
    const started = Date.now();
    const payload = JSON.stringify({
      filename: params.task.verify.requiredFile,
      requiredTerms: params.task.verify.requiredTerms,
      content: params.artifactContent,
    });

    const containerName = `ldca-verify-${params.task.id}`;
    const args = [
      "run",
      "--rm",
      "-i",
      "--name",
      containerName,
      "--network=none",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,size=32m",
      "--memory",
      "256m",
      "--pids-limit",
      "64",
      params.image,
      "node",
      "/bootstrap/verify-html.mjs",
    ];

    const res = await runBinary(bin, args, {
      stdin: payload,
      timeoutMs: 30_000,
      onTimeout: () => this.killContainer(containerName),
    });
    const durationMs = Date.now() - started;

    try {
      const parsed = JSON.parse(res.stdout.trim()) as {
        passed: boolean;
        checks: Array<{ name: string; passed: boolean; detail: string }>;
      };
      return {
        passed: res.exitCode === 0 && parsed.passed,
        checks: parsed.checks,
        rawLogs: [res.stdout, res.stderr].filter(Boolean).join("\n"),
        durationMs,
      };
    } catch {
      return {
        passed: false,
        checks: [
          {
            name: "verifier-json-output",
            passed: false,
            detail: `Verifier exited ${res.exitCode} without valid JSON`,
          },
        ],
        rawLogs: [res.stdout, res.stderr].filter(Boolean).join("\n"),
        durationMs,
      };
    }
  }
}
