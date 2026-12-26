import { mkdir } from "node:fs/promises";
import path from "node:path";

export { LocalBlobStore } from "./blobs.js";

/**
 * Cross-platform storage layout helper.
 * - Uses Podman named volumes for hot caches (fast across Windows WSL2, macOS VirtioFS, Linux).
 * - Writes finished verified bundles to ./output/YYYY-MM-DD/<task-id>/.
 * - Maps cleanly to Cloudflare R2 prefixes in cloud mode.
 */
export class StorageLayout {
  constructor(
    readonly rootDir: string,
    readonly outputDirName = "output",
    readonly stateDirName = ".ldca",
    readonly inboxDirName = "inbox"
  ) {}

  get stateDir(): string {
    return path.resolve(this.rootDir, this.stateDirName);
  }

  get dbPath(): string {
    return path.join(this.stateDir, "factory.sqlite");
  }

  get blobsDir(): string {
    return path.join(this.stateDir, "blobs");
  }

  get inboxDir(): string {
    return path.resolve(this.rootDir, this.inboxDirName);
  }

  getOutputBundleDir(taskId: string, createdAtIso: string): string {
    const day = createdAtIso.slice(0, 10);
    return path.resolve(this.rootDir, this.outputDirName, day, taskId);
  }

  async ensureLocalDirs(): Promise<void> {
    await mkdir(this.stateDir, { recursive: true });
    await mkdir(this.blobsDir, { recursive: true });
    await mkdir(this.inboxDir, { recursive: true });
    await mkdir(path.resolve(this.rootDir, this.outputDirName), { recursive: true });
  }
}
