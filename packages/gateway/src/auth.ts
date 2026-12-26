import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { McpAuthStatus, McpServerConfig } from "@ldca/contracts";
import type { FactoryDatabase } from "./db.js";

export type TokenResult =
  | { ok: true; token: string; source: "cache" | "env" | "oauth"; expiresAt: string | null }
  | { ok: false; error: "auth_required" | "expired"; message: string; loginHint?: string };

interface OAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  expires_in?: number;
}

/**
 * Encrypted, persistent MCP auth session manager backed by SQLite (`auth_sessions`).
 * A single credential (manual login, env var seed, or OAuth grant) is stored once and
 * reused across all tasks and containers until it expires or is invalidated.
 */
export class AuthSessionManager {
  private readonly keyPath: string;
  private cachedKey: Buffer | null = null;

  constructor(
    private readonly db: FactoryDatabase,
    private readonly stateDir: string
  ) {
    this.keyPath = path.join(stateDir, ".master.key");
  }

  private sessionKey(mcpName: string): string {
    return `mcp:${mcpName}`;
  }

  private getKey(): Buffer {
    if (this.cachedKey) return this.cachedKey;
    const envSecret = process.env.LDCA_SECRET_KEY;
    if (envSecret && envSecret.trim()) {
      this.cachedKey = createHash("sha256").update(envSecret.trim()).digest();
      return this.cachedKey;
    }
    mkdirSync(this.stateDir, { recursive: true });
    if (existsSync(this.keyPath)) {
      const hex = readFileSync(this.keyPath, "utf8").trim();
      const buf = Buffer.from(hex, "hex");
      if (buf.length === 32) {
        this.cachedKey = buf;
        return buf;
      }
    }
    const generated = randomBytes(32);
    writeFileSync(this.keyPath, generated.toString("hex") + "\n", { mode: 0o600 });
    this.cachedKey = generated;
    return generated;
  }

  private encrypt(plaintext: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.getKey(), iv);
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
  }

  private decrypt(encoded: string): string {
    const [ivB64, tagB64, ctB64] = encoded.split(":");
    if (!ivB64 || !tagB64 || !ctB64) {
      throw new Error("Corrupted encrypted auth session record");
    }
    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.getKey(),
      Buffer.from(ivB64, "base64")
    );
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
      expiresInSec?: number;
      refreshToken?: string;
      tokenType?: string;
      metadata?: Record<string, unknown>;
      nowMs?: number;
    } = {}
  ): { expiresAt: string | null } {
    const nowMs = opts.nowMs ?? Date.now();
    const issuedAt = new Date(nowMs).toISOString();
    const expiresAt =
      opts.expiresInSec && opts.expiresInSec > 0
        ? new Date(nowMs + opts.expiresInSec * 1000).toISOString()
        : null;

    this.db.upsertAuthSession({
      sessionKey: this.sessionKey(mcpName),
      strategy,
      secretEnc: this.encrypt(token),
      refreshTokenEnc: opts.refreshToken ? this.encrypt(opts.refreshToken) : null,
      tokenType: opts.tokenType ?? null,
      metadataJson: opts.metadata ? JSON.stringify(opts.metadata) : null,
      issuedAt,
      expiresAt,
    });
    return { expiresAt };
  }

  clearToken(mcpName: string): boolean {
    return this.db.deleteAuthSession(this.sessionKey(mcpName));
  }

  getStatus(mcp: McpServerConfig, nowMs = Date.now()): McpAuthStatus {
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

    const stored = this.db.getAuthSession(this.sessionKey(mcp.name));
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

  getAllStatuses(mcps: McpServerConfig[], nowMs = Date.now()): McpAuthStatus[] {
    return mcps.map((m) => this.getStatus(m, nowMs));
  }

  private async exchangeOAuth(
    mcp: McpServerConfig,
    params: Record<string, string>,
    fallbackRefreshToken?: string,
    nowMs = Date.now()
  ): Promise<TokenResult | null> {
    if (!mcp.auth.tokenUrl) return null;
    const body = new URLSearchParams(params);
    const res = await fetch(mcp.auth.tokenUrl, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    if (!res.ok) return null;
    const json = (await res.json()) as OAuthTokenResponse;
    if (!json.access_token) return null;
    const expiresInSec =
      typeof json.expires_in === "number" && json.expires_in > 0
        ? json.expires_in
        : mcp.auth.ttlSec;
    const { expiresAt } = this.setToken(mcp.name, "oauth", json.access_token, {
      expiresInSec,
      refreshToken: json.refresh_token ?? fallbackRefreshToken,
      tokenType: json.token_type ?? "Bearer",
      nowMs,
    });
    return { ok: true, token: json.access_token, source: "oauth", expiresAt };
  }

  async getValidToken(mcp: McpServerConfig, nowMs = Date.now()): Promise<TokenResult | null> {
    if (mcp.auth.strategy === "none") return null;

    const stored = this.db.getAuthSession(this.sessionKey(mcp.name));
    let hadExpired = false;

    if (stored) {
      if (!this.isExpired(stored.expiresAt, mcp.auth.refreshSkewSec, nowMs)) {
        try {
          return {
            ok: true,
            token: this.decrypt(stored.secretEnc),
            source: "cache",
            expiresAt: stored.expiresAt,
          };
        } catch {
          this.clearToken(mcp.name);
        }
      } else {
        hadExpired = true;
        if (stored.refreshTokenEnc && mcp.auth.tokenUrl) {
          try {
            const refreshToken = this.decrypt(stored.refreshTokenEnc);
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
            const refreshed = await this.exchangeOAuth(mcp, params, refreshToken, nowMs);
            if (refreshed) return refreshed;
          } catch {
            // Fall through to env / client_credentials / auth_required
          }
        }
      }
    }

    if (mcp.auth.envVar) {
      const fromEnv = process.env[mcp.auth.envVar];
      if (fromEnv && fromEnv.trim()) {
        const token = fromEnv.trim();
        const { expiresAt } = this.setToken(mcp.name, mcp.auth.strategy, token, {
          expiresInSec: mcp.auth.ttlSec,
          nowMs,
          metadata: { source: "env", envVar: mcp.auth.envVar },
        });
        return { ok: true, token, source: "env", expiresAt };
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
        const params: Record<string, string> = {
          grant_type: "client_credentials",
          client_id: clientId,
          client_secret: clientSecret,
        };
        if (mcp.auth.scope) params.scope = mcp.auth.scope;
        const issued = await this.exchangeOAuth(mcp, params, undefined, nowMs);
        if (issued) return issued;
      }
    }

    const loginHint =
      mcp.auth.loginHint ?? `Run: pnpm ldca auth login ${mcp.name}`;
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
