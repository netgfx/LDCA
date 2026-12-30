import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import {
  ALLOWED_CREDENTIAL_ENV_KEYS,
  type ContainerRunResult,
  type ContainerRunSpec,
  type HostProbe,
  type RuntimeAdapter,
  type TaskEnvelope,
  type VerificationResult,
} from "@ldca/contracts";

const ALLOWED_CREDENTIAL_ENV_SET = new Set<string>(ALLOWED_CREDENTIAL_ENV_KEYS);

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
    onStdoutChunk?: (chunk: string) => void;
    onStderrChunk?: (chunk: string) => void;
  } = {}
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      ...(opts.env ? { env: opts.env } : {}),
    });
    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;

    const append = (target: "stdout" | "stderr", chunk: string) => {
      if (target === "stdout") {
        try {
          opts.onStdoutChunk?.(chunk);
        } catch {
          // live log callbacks must never disrupt container execution
        }
        if (stdout.length >= MAX_OUTPUT_BYTES) {
          if (!stdoutTruncated) {
            stdoutTruncated = true;
            stdout += "\n[ldca] stdout truncated at 4 MiB\n";
          }
          return;
        }
        stdout += chunk.slice(0, MAX_OUTPUT_BYTES - stdout.length);
      } else {
        try {
          opts.onStderrChunk?.(chunk);
        } catch {
          // live log callbacks must never disrupt container execution
        }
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

async function detectRuntimeBin(
  preferred: "podman" | "docker"
): Promise<{ bin: "podman" | "docker"; fallbackNotice: string | null }> {
  const order: Array<"podman" | "docker"> =
    preferred === "podman" ? ["podman", "docker"] : ["docker", "podman"];
  let firstInstalled: "podman" | "docker" | null = null;
  const failures: string[] = [];

  for (const bin of order) {
    try {
      await execFileAsync(bin, ["--version"], { timeout: 5000, windowsHide: true });
      if (!firstInstalled) firstInstalled = bin;
    } catch {
      failures.push(`${bin}: not found in PATH`);
      continue;
    }
    try {
      await execFileAsync(bin, ["info"], { timeout: 10_000, windowsHide: true });
      const fallbackNotice =
        bin !== preferred
          ? `${preferred} unavailable (${failures.join("; ")}); falling back to ${bin}.`
          : null;
      return { bin, fallbackNotice };
    } catch (err) {
      const firstLine = (err instanceof Error ? err.message : String(err)).split(/\r?\n/)[0]?.trim() || "unreachable";
      failures.push(`${bin}: daemon/machine unreachable (${firstLine})`);
    }
  }

  if (firstInstalled) {
    throw new Error(
      `No reachable container runtime daemon. ${failures.join("; ")}. Start Podman (\`podman machine start\`) or Docker Desktop and retry.`
    );
  }
  throw new Error("Neither podman nor docker was found in PATH.");
}

export interface BuildImageOptions {
  stream?: boolean;
  buildArgs?: Record<string, string>;
  timeoutMs?: number;
}

/**
 * Cross-platform Podman/Docker RuntimeAdapter.
 * Works identically on Windows (WSL2 Podman), macOS (Apple Hypervisor), and Linux (rootless Podman).
 * Future cloud sibling: CloudflareRuntimeAdapter (Dynamic Workers + Cloud Sandboxes).
 */
export class PodmanRuntimeAdapter implements RuntimeAdapter {
  private bin: "podman" | "docker" | null = null;
  private fallbackNotice: string | null = null;

  constructor(private readonly preferred: "podman" | "docker" = "podman") {}

  private async getBin(): Promise<"podman" | "docker"> {
    if (!this.bin) {
      const detected = await detectRuntimeBin(this.preferred);
      this.bin = detected.bin;
      this.fallbackNotice = detected.fallbackNotice;
    }
    return this.bin;
  }

  getFallbackNotice(): string | null {
    return this.fallbackNotice;
  }

  async probe(): Promise<HostProbe> {
    const bin = await this.getBin();
    const { stdout: verOut } = await execFileAsync(bin, ["--version"], { timeout: 5000, windowsHide: true });

    let rootless = false;
    let cgroupVersion = "unknown";
    let selinuxEnforcing = false;
    let gatewayHost = bin === "docker" ? "host.docker.internal" : "host.containers.internal";

    if (bin === "podman") {
      try {
        const { stdout } = await execFileAsync(
          bin,
          ["info", "--format", "{{.Host.Security.Rootless}}|{{.Host.CgroupsVersion}}|{{.Host.Security.SELinuxEnabled}}"],
          { timeout: 10000, windowsHide: true }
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
            { timeout: 10000, windowsHide: true }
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
    const probeCmd = bin === "podman" ? "exists" : "inspect";
    const check = await runBinary(bin, ["network", probeCmd, name], { timeoutMs: 8000 });
    if (check.exitCode === 0) return;
    const res = await runBinary(bin, ["network", "create", name], { timeoutMs: 10000 });
    if (res.exitCode !== 0 && !res.stderr.includes("already exists")) {
      throw new Error(`Failed to create network ${name}: ${res.stderr}`);
    }
  }

  async ensureVolume(name: string): Promise<void> {
    const bin = await this.getBin();
    const probeCmd = bin === "podman" ? "exists" : "inspect";
    const check = await runBinary(bin, ["volume", probeCmd, name], { timeoutMs: 8000 });
    if (check.exitCode === 0) return;
    const res = await runBinary(bin, ["volume", "create", name], { timeoutMs: 10000 });
    if (res.exitCode !== 0 && !res.stderr.includes("already exists")) {
      throw new Error(`Failed to create volume ${name}: ${res.stderr}`);
    }
  }

  async buildImage(
    tag: string,
    contextDir: string,
    containerfile: string,
    opts: BuildImageOptions = {}
  ): Promise<void> {
    const bin = await this.getBin();
    const args = ["build", "-t", tag, "-f", containerfile];
    if (opts.buildArgs) {
      for (const [key, value] of Object.entries(opts.buildArgs)) {
        if (value !== undefined && value !== "") {
          args.push("--build-arg", `${key}=${value}`);
        }
      }
    }
    args.push(contextDir);
    const timeoutMs = opts.timeoutMs ?? 600_000;

    if (opts.stream) {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(bin, args, {
          stdio: ["ignore", "inherit", "inherit"],
          windowsHide: true,
        });
        let settled = false;
        const timer =
          timeoutMs > 0
            ? setTimeout(() => {
                if (settled) return;
                settled = true;
                child.kill("SIGKILL");
                reject(new Error(`Container build for ${tag} timed out after ${timeoutMs}ms`));
              }, timeoutMs)
            : undefined;
        child.on("error", (err) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          reject(new Error(`Failed to invoke ${bin} build for ${tag}: ${err.message}`));
        });
        child.on("close", (code) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          if (code === 0) resolve();
          else reject(new Error(`Container build for ${tag} failed (${code ?? 1})`));
        });
      });
      return;
    }

    const res = await runBinary(bin, args, { timeoutMs });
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
    const probeCmd = bin === "podman" ? "exists" : "inspect";
    const check = await runBinary(bin, ["network", probeCmd, name], { timeoutMs: 8000 });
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
    const probeCmd = bin === "podman" ? "exists" : "inspect";
    const res = await runBinary(bin, ["image", probeCmd, tag], { timeoutMs: 8_000 });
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
    credentialEnv?: Record<string, string>;
    extraEnv?: Record<string, string>;
    signal?: AbortSignal;
    onStdoutChunk?: (chunk: string) => void;
    onStderrChunk?: (chunk: string) => void;
  }): Promise<ContainerRunResult> {
    const bin = await this.getBin();
    const started = Date.now();
    const hasRelay = await this.imageExists(params.relayImage);
    if (!hasRelay) {
      throw new Error(
        `Relay image "${params.relayImage}" not found. Build it with: ${bin} build -t ${params.relayImage} -f containers/Containerfile.relay containers`
      );
    }
    const hasAgentImage = await this.imageExists(params.image);
    if (!hasAgentImage) {
      throw new Error(
        `Agent image "${params.image}" not found on ${bin}. Run \`pnpm build-images\` (or \`pnpm build-images -- --agents\`) to build it before running tasks.`
      );
    }

    const safeId = params.task.id.replace(/[^a-zA-Z0-9-]/g, "-").slice(0, 48);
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
      const hostAlias = bin === "docker" ? "host.docker.internal" : "host.containers.internal";
      detachedRelayArgs.splice(detachedRelayArgs.length - 1, 0, "--add-host", `${hostAlias}:host-gateway`);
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
      if (bin === "docker") {
        // Attach the second network via `docker network connect` between create & start for cross-version Docker compatibility.
        const singleNetArgs: string[] = ["create"];
        let skippedHostNet = false;
        for (let i = 1; i < relayRunArgs.length; i++) {
          if (
            !skippedHostNet &&
            relayRunArgs[i] === "--network" &&
            relayRunArgs[i + 1] === params.hostNetwork
          ) {
            skippedHostNet = true;
            i++;
            continue;
          }
          singleNetArgs.push(relayRunArgs[i]!);
        }
        singleNetArgs.splice(singleNetArgs.length - 1, 0, "--add-host", "host.docker.internal:host-gateway");
        const created = await runBinary(bin, singleNetArgs, { timeoutMs: 20_000 });
        if (created.exitCode !== 0) {
          throw new Error(`Failed to create relay container ${relayName}: ${created.stderr}`);
        }
        const connected = await runBinary(bin, ["network", "connect", params.hostNetwork, relayName], {
          timeoutMs: 10_000,
        });
        if (connected.exitCode !== 0) {
          throw new Error(`Failed to connect relay container ${relayName} to ${params.hostNetwork}: ${connected.stderr}`);
        }
        const startedRelay = await runBinary(bin, ["start", relayName], { timeoutMs: 20_000 });
        if (startedRelay.exitCode !== 0) {
          throw new Error(`Failed to start relay container ${relayName}: ${startedRelay.stderr}`);
        }
      } else {
        const relayStart = await runBinary(bin, detachedRelayArgs, { timeoutMs: 20_000 });
        if (relayStart.exitCode !== 0) {
          throw new Error(`Failed to start relay container ${relayName}: ${relayStart.stderr}`);
        }
      }

      // Wait for relay to run and resolve its IP on the DNS-disabled internal network.
      let relayIp: string | undefined;
      const readyDeadline = Date.now() + 5_000;
      let lastInspectErr = "";
      while (Date.now() < readyDeadline) {
        const insp = await runBinary(
          bin,
          ["inspect", "--format", "{{json .}}", relayName],
          { timeoutMs: 8_000 }
        );
        if (insp.exitCode === 0) {
          try {
            const raw = JSON.parse(insp.stdout.trim()) as {
              State?: { Running?: boolean; ExitCode?: number };
              NetworkSettings?: {
                Networks?: Record<string, { IPAddress?: string; GlobalIPv6Address?: string }>;
              };
            };
            const obj = Array.isArray(raw) ? raw[0] : raw;
            if (obj?.State && obj.State.Running === false) {
              const relayLogs = await runBinary(bin, ["logs", relayName], { timeoutMs: 5_000 });
              throw new Error(
                `Relay container ${relayName} exited prematurely (code=${obj.State.ExitCode ?? "?"}): ${relayLogs.stderr || relayLogs.stdout}`.trim()
              );
            }
            const netInfo = obj?.NetworkSettings?.Networks?.[internalNet];
            const ip = netInfo?.IPAddress || netInfo?.GlobalIPv6Address;
            if (ip) {
              relayIp = ip;
              break;
            }
          } catch (err) {
            if (err instanceof Error && err.message.includes("exited prematurely")) {
              throw err;
            }
            lastInspectErr = err instanceof Error ? err.message : String(err);
          }
        } else {
          lastInspectErr = insp.stderr.trim();
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      if (!relayIp) {
        throw new Error(
          `Could not resolve ${relayName} IP on internal network ${internalNet}${lastInspectErr ? `: ${lastInspectErr}` : ""}`
        );
      }

      // Brief readiness pause so relay HTTP listeners bind before agent fetches /broker/context.
      await new Promise((r) => setTimeout(r, 300));

      const mergedCredEnv: Record<string, string> = {};
      if (params.subscriptionToken) {
        mergedCredEnv.CLAUDE_CODE_OAUTH_TOKEN = params.subscriptionToken;
      }
      if (params.credentialEnv) {
        for (const [k, v] of Object.entries(params.credentialEnv)) {
          if (ALLOWED_CREDENTIAL_ENV_SET.has(k) && v) {
            mergedCredEnv[k] = v;
          }
        }
      }
      const credentialEnvKeys = Object.keys(mergedCredEnv);

      const agentArgs = this.buildIsolatedAgentRunArgs({
        name: agentName,
        image: params.image,
        internalNetwork: internalNet,
        relayHost: relayName,
        relayIp,
        cpus: params.task.sandbox.cpus,
        memoryMb: params.task.sandbox.memoryMb,
        pidsLimit: params.task.sandbox.pidsLimit,
        agentMode: params.agentMode,
        installId: params.installId,
        workspaceId: params.workspaceId,
        taskId: params.task.id,
        attempt: params.attempt,
        credentialEnvKeys,
        extraEnv: params.extraEnv,
      });

      const spawnEnv: NodeJS.ProcessEnv = {
        ...process.env,
        LDCA_TASK_TOKEN: params.taskToken,
        ...mergedCredEnv,
      };

      const res = await runBinary(bin, agentArgs, {
        timeoutMs: params.task.sandbox.timeoutSec * 1000,
        env: spawnEnv,
        onTimeout: cleanup,
        onStdoutChunk: params.onStdoutChunk,
        onStderrChunk: params.onStderrChunk,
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
      "/tmp:rw,noexec,nosuid,size=16m,mode=1777",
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
    relayIp?: string;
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
    credentialEnvKeys?: string[];
    extraEnv?: Record<string, string>;
  }): string[] {
    const brokerPort = params.relayBrokerPort ?? 4312;
    const proxyPort = params.relayProxyPort ?? 8888;
    const connectHost = params.relayIp
      ? params.relayIp.includes(":")
        ? `[${params.relayIp}]`
        : params.relayIp
      : params.relayHost;
    const proxyUrl = `http://${connectHost}:${proxyPort}`;
    const noProxy = [
      "127.0.0.1",
      "localhost",
      params.relayHost,
      ...(params.relayIp ? [params.relayIp] : []),
    ].join(",");
    const args: string[] = [
      "run",
      "--rm",
      "--init",
      ...(params.image.startsWith("localhost/") ? ["--pull=never"] : []),
      "--name",
      params.name,
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--tmpfs",
      "/tmp:rw,noexec,nosuid,size=64m,mode=1777",
      "--tmpfs",
      "/tmp/ldca-session:rw,nosuid,size=64m,mode=1777",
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
      ...(params.relayIp ? ["--add-host", `${params.relayHost}:${params.relayIp}`] : []),
      "-e",
      "HOME=/tmp/ldca-session/home",
      "-e",
      `HTTP_PROXY=${proxyUrl}`,
      "-e",
      `HTTPS_PROXY=${proxyUrl}`,
      "-e",
      `NO_PROXY=${noProxy}`,
    ];

    if (params.extraEnv) {
      for (const [k, v] of Object.entries(params.extraEnv)) {
        if (k === "LDCA_GATEWAY_URL" || k === "LDCA_TASK_TOKEN" || ALLOWED_CREDENTIAL_ENV_SET.has(k)) {
          continue;
        }
        args.push("-e", `${k}=${v}`);
      }
    }

    args.push(
      "-e",
      `LDCA_GATEWAY_URL=http://${connectHost}:${brokerPort}`,
      "-e",
      "LDCA_TASK_TOKEN",
      "-e",
      `LDCA_AGENT_MODE=${params.agentMode}`
    );
    const credKeys = new Set<string>();
    if (params.hasSubscriptionToken) credKeys.add("CLAUDE_CODE_OAUTH_TOKEN");
    for (const k of params.credentialEnvKeys ?? []) {
      if (ALLOWED_CREDENTIAL_ENV_SET.has(k)) credKeys.add(k);
    }
    for (const k of credKeys) {
      args.push("-e", k);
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
      "/tmp:rw,noexec,nosuid,size=64m,mode=1777",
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
      const hostAlias = bin === "docker" ? "host.docker.internal" : "host.containers.internal";
      args.push("--add-host", `${hostAlias}:host-gateway`);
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
      onStdoutChunk: spec.onStdoutChunk,
      onStderrChunk: spec.onStderrChunk,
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
      "/tmp:rw,noexec,nosuid,size=32m,mode=1777",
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
