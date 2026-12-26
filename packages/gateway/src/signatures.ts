/**
 * Pure Web Crypto webhook signature verification and streaming body limit reader.
 * ZERO Node built-in imports — runs identically on Node.js 22+ and Cloudflare Workers.
 */

export type HookVerifierKind = "github" | "gitlab" | "slack" | "generic";

export class PayloadTooLargeError extends Error {
  constructor(readonly limitBytes: number) {
    super(`Webhook body exceeds limit of ${limitBytes} bytes`);
    this.name = "PayloadTooLargeError";
  }
}

const MAX_REPLAY_SKEW_SEC = 300;

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function constantTimeEqualStr(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  if (ab.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < ab.length; i++) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

export async function hmacSha256Hex(secret: string, data: Uint8Array): Promise<string> {
  const enc = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await globalThis.crypto.subtle.sign("HMAC", key, new Uint8Array(data));
  return bytesToHex(new Uint8Array(sig));
}

export async function sha256BytesHex(data: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new Uint8Array(data));
  return bytesToHex(new Uint8Array(digest));
}

/** Stream request body bytes while enforcing maxBytes strictly (prevents unbounded buffering). */
export async function readBodyWithLimit(req: Request, maxBytes: number): Promise<Uint8Array> {
  const declaredLen = req.headers.get("content-length");
  if (declaredLen !== null) {
    const num = Number(declaredLen);
    if (Number.isFinite(num) && num > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
  }
  if (!req.body) return new Uint8Array(0);

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new PayloadTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

export interface VerifyHookResult {
  ok: boolean;
  reason?: string;
  deliveryId?: string;
}

export async function verifyHookSignature(params: {
  verifier: HookVerifierKind;
  secret: string;
  rawBody: Uint8Array;
  headers: Headers;
  nowMs?: number;
}): Promise<VerifyHookResult> {
  const { verifier, secret, rawBody, headers } = params;
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const enc = new TextEncoder();

  if (!secret) {
    return { ok: false, reason: "Hook secret not configured" };
  }

  if (verifier === "github") {
    const sig = headers.get("x-hub-signature-256") ?? "";
    const deliveryId = headers.get("x-github-delivery")?.trim() || undefined;
    if (!sig.startsWith("sha256=")) {
      return { ok: false, reason: "Missing X-Hub-Signature-256 header" };
    }
    const expected = `sha256=${await hmacSha256Hex(secret, rawBody)}`;
    return constantTimeEqualStr(sig.toLowerCase(), expected.toLowerCase())
      ? { ok: true, deliveryId }
      : { ok: false, reason: "Invalid GitHub HMAC signature" };
  }

  if (verifier === "gitlab") {
    const token = headers.get("x-gitlab-token") ?? "";
    const deliveryId =
      headers.get("x-gitlab-event-uuid")?.trim() ||
      headers.get("x-request-id")?.trim() ||
      undefined;
    if (!token) {
      return { ok: false, reason: "Missing X-Gitlab-Token header" };
    }
    return constantTimeEqualStr(token, secret)
      ? { ok: true, deliveryId }
      : { ok: false, reason: "Invalid GitLab webhook token" };
  }

  if (verifier === "slack") {
    const sig = headers.get("x-slack-signature") ?? "";
    const tsRaw = headers.get("x-slack-request-timestamp") ?? "";
    const ts = Number(tsRaw);
    if (!sig.startsWith("v0=") || !Number.isFinite(ts)) {
      return { ok: false, reason: "Missing Slack signature or timestamp" };
    }
    if (Math.abs(nowSec - ts) > MAX_REPLAY_SKEW_SEC) {
      return { ok: false, reason: "Slack timestamp outside replay window" };
    }
    const base = concatBytes(enc.encode(`v0:${tsRaw}:`), rawBody);
    const expected = `v0=${await hmacSha256Hex(secret, base)}`;
    return constantTimeEqualStr(sig.toLowerCase(), expected.toLowerCase())
      ? { ok: true, deliveryId: headers.get("x-slack-request-id")?.trim() || undefined }
      : { ok: false, reason: "Invalid Slack HMAC signature" };
  }

  // generic
  const sig = headers.get("x-ldca-signature") ?? "";
  const tsRaw = headers.get("x-ldca-timestamp");
  const deliveryId = headers.get("x-ldca-delivery")?.trim() || undefined;
  if (!sig.startsWith("sha256=")) {
    return { ok: false, reason: "Missing X-LDCA-Signature header" };
  }
  let signedBytes = rawBody;
  if (tsRaw !== null) {
    const ts = Number(tsRaw);
    if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > MAX_REPLAY_SKEW_SEC) {
      return { ok: false, reason: "Timestamp outside replay window" };
    }
    signedBytes = concatBytes(enc.encode(`${tsRaw}.`), rawBody);
  }
  const expected = `sha256=${await hmacSha256Hex(secret, signedBytes)}`;
  return constantTimeEqualStr(sig.toLowerCase(), expected.toLowerCase())
    ? { ok: true, deliveryId }
    : { ok: false, reason: "Invalid generic HMAC signature" };
}
