import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { constantTimeEqualStr } from "@ldca/gateway";
import { getLdcaHome } from "@ldca/triggers";
import { mountUiRoutes } from "./routes.js";

const SESSION_COOKIE = "ldca_ui_session";
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]"]);

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    out[key] = decodeURIComponent(val);
  }
  return out;
}

function parseHostname(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null;
  if (hostHeader.startsWith("[")) {
    const close = hostHeader.indexOf("]");
    return close > 0 ? hostHeader.slice(0, close + 1).toLowerCase() : null;
  }
  const colon = hostHeader.lastIndexOf(":");
  return (colon > 0 ? hostHeader.slice(0, colon) : hostHeader).toLowerCase();
}

function isAllowedLoopbackHost(hostHeader: string | undefined, expectedPort?: number): boolean {
  const host = parseHostname(hostHeader);
  if (!host || !LOOPBACK_HOSTNAMES.has(host)) return false;
  if (expectedPort === undefined || !hostHeader) return true;
  if (hostHeader.startsWith("[")) {
    const rest = hostHeader.slice(host.length);
    return rest === "" || rest === `:${expectedPort}`;
  }
  const colon = hostHeader.lastIndexOf(":");
  if (colon <= 0) return expectedPort === 80;
  return hostHeader.slice(colon + 1) === String(expectedPort);
}

function isAllowedLoopbackOrigin(origin: string, expectedPort?: number): boolean {
  try {
    const u = new URL(origin);
    if (u.protocol !== "http:") return false;
    const normalizedHost = u.hostname.includes(":") ? `[${u.hostname}]` : u.hostname;
    if (!LOOPBACK_HOSTNAMES.has(normalizedHost.toLowerCase())) return false;
    if (expectedPort !== undefined && u.port !== String(expectedPort)) return false;
    return true;
  } catch {
    return false;
  }
}

export interface CreateUiBffOptions {
  ldcaHome?: string;
  repoRoot?: string;
  distDir?: string;
  expectedPort?: number;
  allowNativePicker?: boolean;
  hooksBaseUrlOverride?: string;
}

export function createUiBffApp(opts: CreateUiBffOptions = {}) {
  const defaultPkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const repoRoot = opts.repoRoot ?? path.resolve(defaultPkgDir, "../..");
  const distDir = path.resolve(opts.distDir ?? path.join(defaultPkgDir, "dist"));
  const ldcaHome = opts.ldcaHome ?? getLdcaHome();

  const sessionId = randomBytes(32).toString("hex");
  const csrfToken = randomBytes(32).toString("hex");
  const app = new Hono();

  const setSecurityHeaders = (c: { header: (k: string, v: string) => void }) => {
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Frame-Options", "DENY");
  };

  const setSessionCookie = (c: { header: (k: string, v: string) => void }) => {
    c.header(
      "Set-Cookie",
      `${SESSION_COOKIE}=${sessionId}; HttpOnly; SameSite=Strict; Path=/`
    );
  };

  // Host check + security headers + Origin/CSRF enforcement on all mutating /api/* routes.
  app.use("*", async (c, next) => {
    setSecurityHeaders(c);
    if (!isAllowedLoopbackHost(c.req.header("host"), opts.expectedPort)) {
      return c.json({ error: "Invalid Host header (loopback only)" }, 403);
    }

    const reqPath = c.req.path;
    const method = c.req.method.toUpperCase();
    const isMutating = !["GET", "HEAD", "OPTIONS"].includes(method);

    if (reqPath.startsWith("/api/")) {
      const origin = c.req.header("origin");
      if (origin && !isAllowedLoopbackOrigin(origin, opts.expectedPort)) {
        return c.json({ error: "Cross-origin request rejected" }, 403);
      }

      if (isMutating) {
        const cookies = parseCookieHeader(c.req.header("cookie"));
        const cookieVal = cookies[SESSION_COOKIE] ?? "";
        if (!cookieVal || !constantTimeEqualStr(cookieVal, sessionId)) {
          return c.json({ error: "Missing or invalid UI session cookie" }, 403);
        }
        const csrfHeader = c.req.header("x-ldca-csrf") ?? "";
        if (!csrfHeader || !constantTimeEqualStr(csrfHeader, csrfToken)) {
          return c.json({ error: "Missing or invalid CSRF token" }, 403);
        }
      } else if (reqPath === "/api/session") {
        setSessionCookie(c);
      }
    }

    await next();
  });

  mountUiRoutes(app, {
    ldcaHome,
    repoRoot,
    csrfToken,
    allowNativePicker: opts.allowNativePicker ?? true,
    hooksBaseUrlOverride: opts.hooksBaseUrlOverride,
  });

  // Static SPA serving with strict distDir containment.
  app.get("*", (c) => {
    const reqPath = c.req.path === "/" ? "/index.html" : c.req.path;
    const safeRel = reqPath.replace(/^\/+/, "");
    const candidate = path.resolve(distDir, safeRel);
    const insideDist =
      candidate === distDir || candidate.startsWith(distDir + path.sep);

    if (insideDist && existsSync(candidate) && statSync(candidate).isFile()) {
      const ext = path.extname(candidate).toLowerCase();
      if (ext === ".html") setSessionCookie(c);
      const data = readFileSync(candidate);
      return c.body(data, 200, {
        "Content-Type": CONTENT_TYPES[ext] ?? "application/octet-stream",
        ...(ext === ".html" ? { "Cache-Control": "no-store" } : { "Cache-Control": "public, max-age=3600" }),
      });
    }

    const indexPath = path.join(distDir, "index.html");
    if (existsSync(indexPath)) {
      setSessionCookie(c);
      return c.body(readFileSync(indexPath), 200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      });
    }

    return c.text(
      "LDCA UI bundle not built yet. Run `pnpm --filter @ldca/ui build` first.",
      503
    );
  });

  return { app, sessionId, csrfToken, ldcaHome, repoRoot, distDir };
}

function openBrowserBestEffort(url: string): void {
  try {
    if (process.platform === "win32") {
      spawn("cmd.exe", ["/c", "start", "", url], { detached: true, stdio: "ignore", shell: false, windowsHide: true }).unref();
    } else if (process.platform === "darwin") {
      spawn("open", [url], { detached: true, stdio: "ignore", shell: false }).unref();
    } else {
      spawn("xdg-open", [url], { detached: true, stdio: "ignore", shell: false }).unref();
    }
  } catch {
    // non-fatal
  }
}

export { callControlApi, probeDaemonStatus, startDaemonProcess } from "./daemon-client.js";

export async function startUiServer(opts: {
  port?: number;
  openBrowser?: boolean;
  ldcaHome?: string;
  repoRoot?: string;
} = {}): Promise<{ port: number; url: string; close: () => Promise<void> }> {
  const port = opts.port ?? 4320;
  const { app } = createUiBffApp({
    ldcaHome: opts.ldcaHome,
    repoRoot: opts.repoRoot,
    expectedPort: port === 0 ? undefined : port,
  });

  return new Promise((resolve, reject) => {
    const server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port }, (info: AddressInfo) => {
      const url = `http://127.0.0.1:${info.port}`;
      if (opts.openBrowser !== false) {
        openBrowserBestEffort(url);
      }
      resolve({
        port: info.port,
        url,
        close: () =>
          new Promise<void>((res, rej) =>
            server.close((err) => (err ? rej(err) : res()))
          ),
      });
    });
    server.on("error", (err) => reject(err));
  });
}
