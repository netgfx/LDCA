import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import path from "node:path";
import { FactoryDatabase } from "@ldca/gateway";
import { PodmanRuntimeAdapter } from "@ldca/runtime";
import { loadDaemonConfig, type LoadedDaemonConfig } from "@ldca/triggers";
import type { HostProbe } from "@ldca/contracts";

export interface DaemonEndpointInfo {
  running: boolean;
  pid: number | null;
  controlPort: number | null;
  controlHost: string;
  hooksPort: number | null;
  activeRuns: number;
  usedMemoryMb: number;
  maxGlobal: number;
  maxMemoryMb: number;
  circuitBreaker: string;
  stopping: boolean;
  runtime: string;
  ldcaHome: string;
  logTail: string[];
  configError: string | null;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function readDaemonPid(ldcaHome: string): number | null {
  const lockPath = path.join(ldcaHome, "daemon.lock");
  if (!existsSync(lockPath)) return null;
  const pid = Number(readFileSync(lockPath, "utf8").trim());
  return Number.isInteger(pid) && pid > 0 && isPidAlive(pid) ? pid : null;
}

export function readDaemonPort(ldcaHome: string): number | null {
  const portPath = path.join(ldcaHome, "daemon.port");
  if (!existsSync(portPath)) return null;
  const port = Number(readFileSync(portPath, "utf8").trim());
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

/** Reads control.token strictly server-side; callers MUST NEVER serialize this to responses. */
function readControlToken(ldcaHome: string): string | null {
  const tokenPath = path.join(ldcaHome, "control.token");
  if (!existsSync(tokenPath)) return null;
  const token = readFileSync(tokenPath, "utf8").trim();
  return token || null;
}

export function readLogTail(ldcaHome: string, maxLines = 25): string[] {
  const logPath = path.join(ldcaHome, "daemon.log");
  if (!existsSync(logPath)) return [];
  try {
    const raw = readFileSync(logPath, "utf8");
    return raw
      .split(/\r?\n/)
      .filter((l) => l.length > 0)
      .slice(-maxLines);
  } catch {
    return [];
  }
}

export async function loadSafeDaemonConfig(ldcaHome: string): Promise<{
  daemon: LoadedDaemonConfig | null;
  error: string | null;
}> {
  try {
    return { daemon: await loadDaemonConfig(ldcaHome), error: null };
  } catch (err) {
    return { daemon: null, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function callControlApi(
  ldcaHome: string,
  method: "GET" | "POST" | "DELETE",
  routePath: string,
  body?: unknown,
  timeoutMs = 5_000
): Promise<{ ok: boolean; status: number; data: unknown } | null> {
  const port = readDaemonPort(ldcaHome);
  const token = readControlToken(ldcaHome);
  if (!port || !token) return null;

  const { daemon } = await loadSafeDaemonConfig(ldcaHome);
  const host = daemon?.config.gateway.controlHost ?? "127.0.0.1";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
    };
    let payload: string | undefined;
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await fetch(`http://${host}:${port}${routePath}`, {
      method,
      headers,
      body: payload,
      signal: ctrl.signal,
    });
    let data: unknown = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { ok: res.ok, status: res.status, data };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function probeDaemonStatus(ldcaHome: string): Promise<DaemonEndpointInfo> {
  const { daemon, error: configError } = await loadSafeDaemonConfig(ldcaHome);
  const controlHost = daemon?.config.gateway.controlHost ?? "127.0.0.1";
  const maxGlobal = daemon?.config.concurrency.maxGlobal ?? 2;
  const maxMemoryMb = daemon?.config.concurrency.maxMemoryMb ?? 2048;
  const runtimePref = daemon?.config.runtime.preferred ?? "podman";
  const port = readDaemonPort(ldcaHome);

  if (port) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1_500);
    try {
      const res = await fetch(`http://${controlHost}:${port}/health`, { signal: ctrl.signal });
      if (res.ok) {
        const h = (await res.json()) as Record<string, unknown>;
        return {
          running: true,
          pid: typeof h.pid === "number" ? h.pid : readDaemonPid(ldcaHome),
          controlPort: typeof h.controlPort === "number" ? h.controlPort : port,
          controlHost,
          hooksPort: typeof h.hooksPort === "number" ? h.hooksPort : daemon?.config.gateway.hooksPort ?? 4311,
          activeRuns: typeof h.activeRuns === "number" ? h.activeRuns : 0,
          usedMemoryMb: typeof h.usedMemoryMb === "number" ? h.usedMemoryMb : 0,
          maxGlobal: typeof h.maxGlobal === "number" ? h.maxGlobal : maxGlobal,
          maxMemoryMb: typeof h.maxMemoryMb === "number" ? h.maxMemoryMb : maxMemoryMb,
          circuitBreaker: typeof h.circuitBreaker === "string" ? h.circuitBreaker : "closed",
          stopping: Boolean(h.stopping),
          runtime: typeof h.runtime === "string" ? h.runtime : runtimePref,
          ldcaHome,
          logTail: readLogTail(ldcaHome),
          configError,
        };
      }
    } catch {
      // daemon not reachable
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    running: false,
    pid: readDaemonPid(ldcaHome),
    controlPort: null,
    controlHost,
    hooksPort: daemon?.config.gateway.hooksPort ?? 4311,
    activeRuns: 0,
    usedMemoryMb: 0,
    maxGlobal,
    maxMemoryMb,
    circuitBreaker: "unknown",
    stopping: false,
    runtime: runtimePref,
    ldcaHome,
    logTail: readLogTail(ldcaHome),
    configError,
  };
}

export function openOfflineDb(ldcaHome: string): FactoryDatabase | null {
  const dbPath = path.join(ldcaHome, "factory.sqlite");
  if (!existsSync(dbPath)) return null;
  return new FactoryDatabase(dbPath);
}

export async function startDaemonProcess(
  repoRoot: string,
  ldcaHome: string
): Promise<{ started: boolean; status: DaemonEndpointInfo; error?: string }> {
  const current = await probeDaemonStatus(ldcaHome);
  if (current.running) {
    return { started: false, status: current };
  }

  mkdirSync(ldcaHome, { recursive: true });
  const cliPath = path.resolve(repoRoot, "packages/runner/src/cli.ts");
  if (!existsSync(cliPath)) {
    return { started: false, status: current, error: `Runner CLI not found at ${cliPath}` };
  }

  const logPath = path.join(ldcaHome, "daemon.log");
  const logFd = openSync(logPath, "a");
  try {
    const child = spawn(process.execPath, ["--import", "tsx", cliPath, "up"], {
      cwd: repoRoot,
      env: { ...process.env, LDCA_HOME: ldcaHome },
      detached: true,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
    });
    child.unref();
  } finally {
    closeSync(logFd);
  }

  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 300));
    const status = await probeDaemonStatus(ldcaHome);
    if (status.running) {
      return { started: true, status };
    }
  }

  return {
    started: false,
    status: await probeDaemonStatus(ldcaHome),
    error: "Daemon did not become healthy within 8s. Check daemon.log below.",
  };
}

let probeCache: { at: number; preferred: string; value: { ok: boolean; probe: HostProbe | null; error: string | null } } | null = null;

export async function probeContainerRuntimeCached(preferred: "podman" | "docker") {
  const now = Date.now();
  if (probeCache && probeCache.preferred === preferred && now - probeCache.at < 15_000) {
    return probeCache.value;
  }
  try {
    const adapter = new PodmanRuntimeAdapter(preferred);
    const probe = await adapter.probe();
    const value = { ok: true, probe, error: null };
    probeCache = { at: now, preferred, value };
    return value;
  } catch (err) {
    const value = { ok: false, probe: null, error: err instanceof Error ? err.message : String(err) };
    probeCache = { at: now, preferred, value };
    return value;
  }
}
