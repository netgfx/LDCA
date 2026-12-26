import { execFile } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface RepoBundleResult {
  commitSha: string;
  bundlePath: string;
  bytes: number;
}

export interface ImportBundleResult {
  refName: string;
  commitSha: string;
}

export async function isGitRepository(dir: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", dir, "rev-parse", "--is-inside-work-tree"],
      { timeout: 10_000 }
    );
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

export async function getHeadCommit(repoDir: string, ref = "HEAD"): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", repoDir, "rev-parse", ref], {
    timeout: 10_000,
  });
  return stdout.trim();
}

/**
 * Create a self-contained git bundle at a pinned commit.
 * Never bind-mounts the host `.git` directory into a container; untracked files,
 * `.ldca-inbox/`, and `.ldca-output/` are excluded automatically.
 */
export async function createRepoBundle(params: {
  repoDir: string;
  destPath: string;
  ref?: string;
}): Promise<RepoBundleResult> {
  const ref = params.ref ?? "HEAD";
  const commitSha = await getHeadCommit(params.repoDir, ref);
  await execFileAsync(
    "git",
    ["-C", params.repoDir, "bundle", "create", params.destPath, ref],
    { timeout: 60_000 }
  );
  await execFileAsync("git", ["-C", params.repoDir, "bundle", "verify", params.destPath], {
    timeout: 30_000,
  });
  const info = await stat(params.destPath);
  return { commitSha, bundlePath: params.destPath, bytes: info.size };
}

/**
 * Safely import an agent-produced git bundle into an isolated ref `refs/ldca/<taskId>`.
 * Disables git hooks (`core.hooksPath=<emptyDir>`) and `core.fsmonitor=false`,
 * and NEVER modifies the user's checked-out branch or working tree.
 */
export async function importRepoBundleResult(params: {
  repoDir: string;
  resultBundlePath: string;
  taskId: string;
  sourceRef?: string;
}): Promise<ImportBundleResult> {
  const safeTaskId = params.taskId.replace(/[^a-zA-Z0-9._-]/g, "-");
  if (!safeTaskId) {
    throw new Error(`Invalid taskId for git ref: ${params.taskId}`);
  }
  const refName = `refs/ldca/${safeTaskId}`;
  const srcRef = params.sourceRef ?? "HEAD";
  const emptyHooksDir = await mkdtemp(path.join(os.tmpdir(), "ldca-empty-hooks-"));

  try {
    await execFileAsync(
      "git",
      [
        "-c",
        `core.hooksPath=${emptyHooksDir}`,
        "-c",
        "core.fsmonitor=false",
        "-C",
        params.repoDir,
        "fetch",
        "--no-tags",
        "--no-recurse-submodules",
        params.resultBundlePath,
        `${srcRef}:${refName}`,
      ],
      { timeout: 60_000 }
    );
    const commitSha = await getHeadCommit(params.repoDir, refName);
    return { refName, commitSha };
  } finally {
    await rm(emptyHooksDir, { recursive: true, force: true });
  }
}
