import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  SHARED_AUTH_SCOPE,
  type KeyProvider,
  type McpAuthStatus,
  type McpServerConfig,
  type SecretProvider,
} from "@ldca/contracts";
import type { FactoryDatabase } from "./db.js";

export type TokenResult =
  | {
      ok: true;
      token: string;
      source: "cache" | "env" | "oauth";
      expiresAt: string | null;
      version: number;
    }
  | { ok: false; error: "auth_required" | "expired"; message: string; loginHint?: string };

interface OAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
}

/** Load or generate the host control-plane bearer token stored at <stateDir>/control.token. */
export function loadOrCreateControlToken(stateDir: string): string {
  const tokenPath = path.join(stateDir, "control.token");
  mkdirSync(stateDir, { recursive: true });
  if (existsSync(tokenPath)) {
    const existing = readFileSync(tokenPath, "utf8").trim();
    if (existing.length >= 32) return existing;
  }
  const generated = randomBytes(32).toString("hex");
  writeFileSync(tokenPath, generated + "\n", { mode: 0o600 });
  return generated;
}

export class EnvSecretProvider implements SecretProvider {
  async get(name: string): Promise<string | undefined> {
    const v = process.env[name];
    return v && v.trim() ? v.trim() : undefined;
  }
}

export class LocalKeyProvider implements KeyProvider {
  private readonly keyPath: string;
  private cached: Buffer | null = null;

  constructor(private readonly stateDir: string) {
    this.keyPath = path.join(stateDir, ".master.key");
  }

  getMasterKeySync(): Buffer {
    if (this.cached) return this.cached;
    const envSecret = process.env.LDCA_SECRET_KEY;
    if (envSecret && envSecret.trim()) {
      this.cached = createHash("sha256").update(envSecret.trim()).digest();
      return this.cached;
    }
    mkdirSync(this.stateDir, { recursive: true });
    if (existsSync(this.keyPath)) {
      const hex = readFileSync(this.keyPath, "utf8").trim();
      const buf = Buffer.from(hex, "hex");
      if (buf.length === 32) {
        this.cached = buf;
        return buf;
      }
    }
    const generated = randomBytes(32);
    writeFileSync(this.keyPath, generated.toString("hex") + "\n", { mode: 0o600 });
    this.cached = generated;
    return generated;
  }

  async getMasterKey(): Promise<Uint8Array> {
    return new Uint8Array(this.getMasterKeySync());
  }
}

export function computeMcpBindingHash(mcp: Pick<McpServerConfig, "url" | "auth">): string {
  const material = `${mcp.url ?? ""}|${mcp.auth.tokenUrl ?? ""}`;
  return createHash("sha256").update(material).digest("hex").slice(0, 24);
}

/**
 * Strictly resolve which auth scope owns an MCP credential.
 * NEVER falls back from workspace scope to shared scope: shared credentials require
 * both an explicit workspace `{ use: name }` ref AND a row in `auth_grants`.
 */
export async function resolveAuthScopeForMcp(params: {
  mcpName: string;
  workspaceId: string;
  sharedMcpRefs: string[];
  hasGrant: (name: string, workspaceId: string) => Promise<boolean>;
}): Promise<string> {
  if (params.sharedMcpRefs.includes(params.mcpName)) {
    const granted = await params.hasGrant(params.mcpName, params.workspaceId);
    if (granted) return SHARED_AUTH_SCOPE;
  }
  return params.workspaceId;
}

/**
 * Encrypted, persistent MCP auth session manager backed by SQLite (`auth_sessions`).
 * Keyed by `(scope, name)` so different workspaces defining the same MCP name never collide.
 * Uses AES-256-GCM with AAD `(scope, name, binding_hash)`, single-flight OAuth refresh,
 * and version compare-and-invalidate on upstream 401.
 */
export class AuthSessionManager {
  private readonly keyProvider: LocalKeyProvider;
  private readonly inFlightRefresh = new Map<string, Promise<TokenResult | null>>();

  constructor(
    private readonly db: FactoryDatabase,
    stateDir: string,
    private readonly defaultScope: string = SHARED_AUTH_SCOPE
  ) {
    this.keyProvider = new LocalKeyProvider(stateDir);
  }

  private resolveScope(scope?: string): string {
    return scope ?? this.defaultScope;
  }

  private aad(scope: string, name: string, bindingHash: string): Buffer {
    return Buffer.from(`${scope}|${name}|${bindingHash}`, "utf8");
  }

  private encrypt(plaintext: string, aad: Buffer): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.keyProvider.getMasterKeySync(), iv);
    cipher.setAAD(aad);
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
  }

  private decrypt(encoded: string, aad: Buffer): string {
    const [ivB64, tagB64, ctB64] = encoded.split(":");
    if (!ivB64 || !tagB64 || !ctB64) {
      throw new Error("Corrupted encrypted auth session record");
    }
    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.keyProvider.getMasterKeySync(),
      Buffer.from(ivB64, "base64")
    );
    decipher.setAAD(aad);
    decipher.setAuthTag(Buffer.from(tagB64, "base64"));
    const pt = Buffer.concat([
      decipher.update(Buffer.from(ctB64, "base64")),
      decipher.final(),
    ]);
    return pt.toString("utf8");
  }

  private isExpired(expiresAt: string | null, skewSec: number, nowMs = Date.now()): boolean {
    if (!expiresAt) return false;
    const expMs = Date.parse(expiresAt);
    if (Number.isNaN(expMs)) return true;
    return nowMs + skewSec * 1000 >= expMs;
  }

  setToken(
    mcpName: string,
    strategy: "api-key" | "bearer" | "oauth",
    token: string,
    opts: {
      scope?: string;
      bindingHash?: string;
      expiresInSec?: number;
      refreshToken?: string;
      tokenType?: string;
      metadata?: Record<string, unknown>;
      nowMs?: number;
    } = {}
  ): { expiresAt: string | null; version: number } {
    const scope = this.resolveScope(opts.scope);
    const bindingHash = opts.bindingHash ?? "";
    const aad = this.aad(scope, mcpName, bindingHash);
    const nowMs = opts.nowMs ?? Date.now();
    const issuedAt = new Date(nowMs).toISOString();
    const expiresAt =
      opts.expiresInSec && opts.expiresInSec > 0
        ? new Date(nowMs + opts.expiresInSec * 1000).toISOString()
        : null;

    const version = this.db.upsertAuthSession({
      scope,
      name: mcpName,
      strategy,
      bindingHash,
      secretEnc: this.encrypt(token, aad),
      refreshTokenEnc: opts.refreshToken ? this.encrypt(opts.refreshToken, aad) : null,
      tokenType: opts.tokenType ?? null,
      metadataJson: opts.metadata ? JSON.stringify(opts.metadata) : null,
      issuedAt,
      expiresAt,
    });
    return { expiresAt, version };
  }

  /** Compare-and-invalidate so a stale 401 never wipes a newly refreshed token (B9). */
  invalidateIfVersion(mcpName: string, expectedVersion: number, scope?: string): boolean {
    return this.db.compareAndDeleteAuthSession(this.resolveScope(scope), mcpName, expectedVersion);
  }

  clearToken(mcpName: string, scope?: string): boolean {
    return this.db.deleteAuthSession(this.resolveScope(scope), mcpName);
  }

  getStatus(mcp: McpServerConfig, nowMs = Date.now(), scope?: string): McpAuthStatus {
    const resolvedScope = this.resolveScope(scope);
    const base = {
      name: mcp.name,
      mode: mcp.mode,
      transport: mcp.transport,
      strategy: mcp.auth.strategy,
      ...(mcp.auth.loginHint ? { loginHint: mcp.auth.loginHint } : {}),
    };

    if (mcp.auth.strategy === "none") {
      return { ...base, status: "none", expiresAt: null };
    }

    const stored = this.db.getAuthSession(resolvedScope, mcp.name);
    if (stored) {
      if (!this.isExpired(stored.expiresAt, mcp.auth.refreshSkewSec, nowMs)) {
        return { ...base, status: "valid", expiresAt: stored.expiresAt, source: "cache" };
      }
      if (mcp.auth.envVar && process.env[mcp.auth.envVar]) {
        return { ...base, status: "valid", expiresAt: null, source: "env" };
      }
      return { ...base, status: "expired", expiresAt: stored.expiresAt, source: "cache" };
    }

    if (mcp.auth.envVar && process.env[mcp.auth.envVar]) {
      return { ...base, status: "valid", expiresAt: null, source: "env" };
    }

    if (
      mcp.auth.strategy === "oauth" &&
      mcp.auth.tokenUrl &&
      mcp.auth.clientIdEnv &&
      mcp.auth.clientSecretEnv &&
      process.env[mcp.auth.clientIdEnv] &&
      process.env[mcp.auth.clientSecretEnv]
    ) {
      return { ...base, status: "missing", expiresAt: null, source: "oauth" };
    }

    return { ...base, status: "missing", expiresAt: null };
  }

  getAllStatuses(mcps: McpServerConfig[], nowMs = Date.now(), scope?: string): McpAuthStatus[] {
    return mcps.map((m) => this.getStatus(m, nowMs, scope));
  }

  private async exchangeOAuth(
    mcp: McpServerConfig,
    params: Record<string, string>,
    scope: string,
    bindingHash: string,
    fallbackRefreshToken?: string,
    nowMs = Date.now()
  ): Promise<TokenResult | null> {
    if (!mcp.auth.tokenUrl) return null;
    const body = new URLSearchParams(params);
    const res = await fetch(mcp.auth.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as OAuthTokenResponse;
    if (!json.access_token) return null;
    const expiresInSec =
      typeof json.expires_in === "number" && json.expires_in > 0
        ? json.expires_in
        : mcp.auth.ttlSec;
    const { expiresAt, version } = this.setToken(mcp.name, "oauth", json.access_token, {
      scope,
      bindingHash,
      expiresInSec,
      refreshToken: json.refresh_token ?? fallbackRefreshToken,
      tokenType: json.token_type ?? "Bearer",
      nowMs,
    });
    return { ok: true, token: json.access_token, source: "oauth", expiresAt, version };
  }

  private runSingleFlight(
    key: string,
    fn: () => Promise<TokenResult | null>
  ): Promise<TokenResult | null> {
    const existing = this.inFlightRefresh.get(key);
    if (existing) return existing;
    const promise = fn().finally(() => {
      this.inFlightRefresh.delete(key);
    });
    this.inFlightRefresh.set(key, promise);
    return promise;
  }

  async getValidToken(
    mcp: McpServerConfig,
    nowMs = Date.now(),
    scope?: string
  ): Promise<TokenResult | null> {
    if (mcp.auth.strategy === "none") return null;

    const resolvedScope = this.resolveScope(scope);
    const expectedBinding = computeMcpBindingHash(mcp);
    const stored = this.db.getAuthSession(resolvedScope, mcp.name);
    let hadExpired = false;

    if (stored) {
      if (stored.bindingHash && stored.bindingHash !== expectedBinding) {
        return {
          ok: false,
          error: "auth_required",
          message: `MCP "${mcp.name}" endpoint/tokenUrl changed since last login; re-authentication required.`,
          loginHint: mcp.auth.loginHint ?? `Run: pnpm ldca auth login ${mcp.name}`,
        };
      }
      const aad = this.aad(resolvedScope, mcp.name, stored.bindingHash);

      if (!this.isExpired(stored.expiresAt, mcp.auth.refreshSkewSec, nowMs)) {
        try {
          return {
            ok: true,
            token: this.decrypt(stored.secretEnc, aad),
            source: "cache",
            expiresAt: stored.expiresAt,
            version: stored.version,
          };
        } catch {
          // Never delete a stored credential on decrypt error (e.g. missing LDCA_SECRET_KEY) (B9).
          return {
            ok: false,
            error: "auth_required",
            message: `Failed to decrypt cached auth session for MCP "${mcp.name}" (check LDCA_SECRET_KEY / .master.key).`,
            loginHint:
              mcp.auth.loginHint ?? `Verify LDCA_SECRET_KEY or re-run: pnpm ldca auth login ${mcp.name}`,
          };
        }
      } else {
        hadExpired = true;
        if (stored.refreshTokenEnc && mcp.auth.tokenUrl) {
          const flightKey = `${resolvedScope}:${mcp.name}`;
          const refreshed = await this.runSingleFlight(flightKey, async () => {
            try {
              const refreshToken = this.decrypt(stored.refreshTokenEnc!, aad);
              const params: Record<string, string> = {
                grant_type: "refresh_token",
                refresh_token: refreshToken,
              };
              const clientId = mcp.auth.clientIdEnv ? process.env[mcp.auth.clientIdEnv] : undefined;
              const clientSecret = mcp.auth.clientSecretEnv
                ? process.env[mcp.auth.clientSecretEnv]
                : undefined;
              if (clientId) params.client_id = clientId;
              if (clientSecret) params.client_secret = clientSecret;
              return await this.exchangeOAuth(
                mcp,
                params,
                resolvedScope,
                stored.bindingHash || expectedBinding,
                refreshToken,
                nowMs
              );
            } catch {
              return null;
            }
          });
          if (refreshed) return refreshed;
        }
      }
    }

    if (mcp.auth.envVar) {
      const fromEnv = process.env[mcp.auth.envVar];
      if (fromEnv && fromEnv.trim()) {
        const token = fromEnv.trim();
        const { expiresAt, version } = this.setToken(mcp.name, mcp.auth.strategy, token, {
          scope: resolvedScope,
          bindingHash: expectedBinding,
          expiresInSec: mcp.auth.ttlSec,
          nowMs,
          metadata: { source: "env", envVar: mcp.auth.envVar },
        });
        return { ok: true, token, source: "env", expiresAt, version };
      }
    }

    if (
      mcp.auth.strategy === "oauth" &&
      mcp.auth.tokenUrl &&
      mcp.auth.clientIdEnv &&
      mcp.auth.clientSecretEnv
    ) {
      const clientId = process.env[mcp.auth.clientIdEnv];
      const clientSecret = process.env[mcp.auth.clientSecretEnv];
      if (clientId && clientSecret) {
        const issued = await this.runSingleFlight(`${resolvedScope}:${mcp.name}:cc`, async () => {
          const params: Record<string, string> = {
            grant_type: "client_credentials",
            client_id: clientId,
            client_secret: clientSecret,
          };
          if (mcp.auth.scope) params.scope = mcp.auth.scope;
          return this.exchangeOAuth(mcp, params, resolvedScope, expectedBinding, undefined, nowMs);
        });
        if (issued) return issued;
      }
    }

    const loginHint = mcp.auth.loginHint ?? `Run: pnpm ldca auth login ${mcp.name}`;
    return {
      ok: false,
      error: hadExpired ? "expired" : "auth_required",
      message: hadExpired
        ? `Cached auth session for MCP "${mcp.name}" has expired.`
        : `Auth required for MCP "${mcp.name}" (strategy=${mcp.auth.strategy}).`,
      loginHint,
    };
  }

  buildAuthHeader(mcp: McpServerConfig, token: string): { name: string; value: string } {
    if (mcp.auth.strategy === "api-key") {
      const name = mcp.auth.headerName ?? "x-api-key";
      const value = mcp.auth.scheme ? `${mcp.auth.scheme} ${token}` : token;
      return { name, value };
    }
    const name = mcp.auth.headerName ?? "Authorization";
    const scheme = mcp.auth.scheme ?? "Bearer";
    return { name, value: `${scheme} ${token}` };
  }
}
