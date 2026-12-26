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

interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Safe subprocess execution via argument arrays (never shell string interpolation). */
function runBinary(
  bin: string,
  args: string[],
  opts: { stdin?: string; timeoutMs?: number } = {}
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer =
      opts.timeoutMs && opts.timeoutMs > 0
        ? setTimeout(() => {
            if (!settled) {
              settled = true;
              child.kill("SIGKILL");
              resolve({ exitCode: 124, stdout, stderr: `${stderr}\n[ldca] timed out after ${opts.timeoutMs}ms` });
            }
          }, opts.timeoutMs)
        : undefined;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));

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

  async runAgentContainer(spec: ContainerRunSpec): Promise<ContainerRunResult> {
    const bin = await this.getBin();
    const started = Date.now();
    const args: string[] = [
      "run",
      "--rm",
      "--name",
      `ldca-agent-${spec.task.id}`,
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
      "--mount",
      `type=volume,source=${spec.cacheVolume},target=/cache`,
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

    // Ephemeral task-scoped credentials ONLY — zero raw provider API keys
    args.push(
      "-e",
      `LDCA_GATEWAY_URL=${spec.gatewayUrl}`,
      "-e",
      `LDCA_TASK_TOKEN=${spec.taskToken}`,
      "-e",
      `LDCA_AGENT_MODE=${spec.env?.LDCA_AGENT_MODE ?? spec.task.agent}`,
      spec.image,
      "node",
      "/bootstrap/agent-bootstrap.mjs"
    );

    const res = await runBinary(bin, args, {
      timeoutMs: spec.task.sandbox.timeoutSec * 1000,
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

    const args = [
      "run",
      "--rm",
      "-i",
      "--name",
      `ldca-verify-${params.task.id}`,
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

    const res = await runBinary(bin, args, { stdin: payload, timeoutMs: 30_000 });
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
