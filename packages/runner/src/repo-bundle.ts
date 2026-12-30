import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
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

export interface WorktreeMaterializeResult {
  branchName: string;
  worktreeDir: string;
  commitSha: string;
  patchApplied: boolean;
  patchApplyError?: string;
}

const PROTECTED_BRANCH_NAMES = new Set(["main", "master", "develop", "dev", "HEAD"]);
const SAFE_BRANCH_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,80}$/;

export function sanitizeLocalBranchName(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!SAFE_BRANCH_RE.test(trimmed)) return null;
  if (
    trimmed.includes("..") ||
    trimmed.includes("//") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".") ||
    trimmed.endsWith(".lock") ||
    PROTECTED_BRANCH_NAMES.has(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

export async function isGitRepository(dir: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", dir, "rev-parse", "--is-inside-work-tree"],
      { timeout: 10_000, windowsHide: true }
    );
    return stdout.trim() === "true";
  } catch {
    return false;
  }
}

export async function getHeadCommit(repoDir: string, ref = "HEAD"): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", repoDir, "rev-parse", ref], {
    timeout: 10_000,
    windowsHide: true,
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
    { timeout: 60_000, windowsHide: true }
  );
  await execFileAsync("git", ["-C", params.repoDir, "bundle", "verify", params.destPath], {
    timeout: 30_000,
    windowsHide: true,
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
      { timeout: 60_000, windowsHide: true }
    );
    const commitSha = await getHeadCommit(params.repoDir, refName);
    return { refName, commitSha };
  } finally {
    await rm(emptyHooksDir, { recursive: true, force: true });
  }
}

async function localBranchExists(repoDir: string, branchName: string): Promise<boolean> {
  try {
    await execFileAsync(
      "git",
      ["-C", repoDir, "show-ref", "--verify", "--quiet", `refs/heads/${branchName}`],
      { timeout: 10_000, windowsHide: true }
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Materializes a real host `git worktree` + local `refs/heads/*` branch so changes
 * (committed and/or unstaged via `patchPath`) appear natively in `git branch`,
 * `git worktree list`, VS Code, and GitHub Desktop without modifying the user's
 * checked-out branch. Runs with hooks and fsmonitor disabled.
 */
export async function createTaskWorktree(params: {
  repoDir: string;
  worktreeDir: string;
  taskId: string;
  commitSha: string;
  preferredBranch?: string | null;
  patchPath?: string | null;
}): Promise<WorktreeMaterializeResult> {
  const safeTaskId = params.taskId.replace(/[^a-zA-Z0-9._-]/g, "-");
  if (!safeTaskId) {
    throw new Error(`Invalid taskId for worktree: ${params.taskId}`);
  }

  const candidatePreferred = sanitizeLocalBranchName(params.preferredBranch);
  let branchName = `ldca/${safeTaskId}`;
  if (candidatePreferred && !(await localBranchExists(params.repoDir, candidatePreferred))) {
    branchName = candidatePreferred;
  } else if (await localBranchExists(params.repoDir, branchName)) {
    branchName = `ldca/${safeTaskId}-${params.commitSha.slice(0, 6)}`;
  }

  const emptyHooksDir = await mkdtemp(path.join(os.tmpdir(), "ldca-empty-hooks-"));
  const gitBase = [
    "-c",
    `core.hooksPath=${emptyHooksDir}`,
    "-c",
    "core.fsmonitor=false",
  ];

  try {
    await mkdir(path.dirname(params.worktreeDir), { recursive: true });
    if (existsSync(params.worktreeDir)) {
      await execFileAsync(
        "git",
        [...gitBase, "-C", params.repoDir, "worktree", "remove", "--force", params.worktreeDir],
        { timeout: 20_000, windowsHide: true }
      ).catch(() => {});
      await rm(params.worktreeDir, { recursive: true, force: true }).catch(() => {});
    }

    await execFileAsync(
      "git",
      [...gitBase, "-C", params.repoDir, "worktree", "add", "-b", branchName, params.worktreeDir, params.commitSha],
      { timeout: 60_000, windowsHide: true }
    );

    let patchApplied = false;
    let patchApplyError: string | undefined;
    if (params.patchPath && existsSync(params.patchPath)) {
      try {
        await execFileAsync(
          "git",
          [...gitBase, "-C", params.worktreeDir, "apply", "--whitespace=nowarn", params.patchPath],
          { timeout: 30_000, windowsHide: true }
        );
        patchApplied = true;
      } catch (err) {
        patchApplyError = err instanceof Error ? err.message : String(err);
      }
    }

    return {
      branchName,
      worktreeDir: params.worktreeDir,
      commitSha: params.commitSha,
      patchApplied,
      ...(patchApplyError ? { patchApplyError } : {}),
    };
  } finally {
    await rm(emptyHooksDir, { recursive: true, force: true });
  }
}
