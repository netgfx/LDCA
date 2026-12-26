import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BlobPutResult, BlobStore } from "@ldca/contracts";

const SAFE_SEGMENT = /^[a-zA-Z0-9._-]+$/;

/**
 * Local filesystem BlobStore (maps cleanly to Cloudflare R2 prefixes in cloud mode).
 * Stores bytes at `<blobsRoot>/<workspaceId>/<sha256>` with no cross-workspace deduplication.
 */
export class LocalBlobStore implements BlobStore {
  private readonly root: string;

  constructor(blobsRoot: string) {
    this.root = path.resolve(blobsRoot);
  }

  private assertSafeSegment(value: string, label: string): void {
    if (!value || value === "." || value === ".." || !SAFE_SEGMENT.test(value)) {
      throw new Error(`Invalid ${label} for blob storage: ${value}`);
    }
  }

  private resolveKeyPath(blobKey: string): string {
    const parts = blobKey.split("/");
    if (parts.length !== 2) {
      throw new Error(`Invalid blob key format: ${blobKey}`);
    }
    const [workspaceId, sha] = parts as [string, string];
    this.assertSafeSegment(workspaceId, "workspaceId");
    if (!/^[a-f0-9]{64}$/.test(sha)) {
      throw new Error(`Invalid blob hash segment: ${sha}`);
    }
    const resolved = path.resolve(this.root, workspaceId, sha);
    const rel = path.relative(this.root, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Blob key escapes blobs root: ${blobKey}`);
    }
    return resolved;
  }

  async put(workspaceId: string, content: Uint8Array): Promise<BlobPutResult> {
    this.assertSafeSegment(workspaceId, "workspaceId");
    const buf = Buffer.from(content);
    const sha256 = createHash("sha256").update(buf).digest("hex");
    const blobKey = `${workspaceId}/${sha256}`;
    const target = this.resolveKeyPath(blobKey);
    const dir = path.dirname(target);
    await mkdir(dir, { recursive: true });

    if (!existsSync(target)) {
      const tmp = path.join(dir, `.tmp-${randomUUID()}`);
      await writeFile(tmp, buf);
      try {
        await rename(tmp, target);
      } catch (err) {
        await unlink(tmp).catch(() => {});
        // Concurrent identical write inside the same workspace is safe.
        if (!existsSync(target)) throw err;
      }
    }

    return { blobKey, bytes: buf.byteLength, sha256 };
  }

  async get(blobKey: string): Promise<Uint8Array | null> {
    const target = this.resolveKeyPath(blobKey);
    try {
      return new Uint8Array(await readFile(target));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async has(blobKey: string): Promise<boolean> {
    return existsSync(this.resolveKeyPath(blobKey));
  }

  async delete(blobKey: string): Promise<boolean> {
    const target = this.resolveKeyPath(blobKey);
    try {
      await unlink(target);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
  }
}
