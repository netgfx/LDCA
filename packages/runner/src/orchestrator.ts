import { createHash } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getAgentAdapter } from "@ldca/agents";
import { runVisualValidation, writeArtifactBundle, type StagedArtifact } from "@ldca/artifacts";
import {
  DEFAULT_WORKSPACE_ID,
  sanitizeArtifactRelPath,
  type BlobStore,
  type ContainerRunResult,
  type GitMode,
  type HostProbe,
  type ResolvedFactoryConfig,
  type RuntimeAdapter,
  type TaskEnvelope,
  type TaskState,
  type VerificationResult,
  type VisualValidationResult,
} from "@ldca/contracts";
import type { FactoryDatabase, StoredTask } from "@ldca/gateway";
import type { StorageLayout } from "@ldca/storage";
import { resolveAgentProfile } from "@ldca/triggers";
import {
  createTaskWorktree,
  getHeadCommit,
  importRepoBundleResult,
  isGitRepository,
} from "./repo-bundle.js";

export interface IsolatedRelayRuntime {
  runIsolatedAgentWithRelay(params: {
    task: TaskEnvelope;
    image: string;
    relayImage: string;
    hostNetwork: string;
    hostBrokerUrl: string;
    taskToken: string;
    hostProbe: HostProbe;
    installId: string;
    workspaceId: string;
    attempt: number;
    agentMode: string;
    subscriptionToken?: string;
    credentialEnv?: Record<string, string>;
    extraEnv?: Record<string, string>;
    signal?: AbortSignal;
    onStdoutChunk?: (chunk: string) => void;
    onStderrChunk?: (chunk: string) => void;
  }): Promise<ContainerRunResult>;
}

export interface RunTaskOptions {
  task: StoredTask;
  db: FactoryDatabase;
  blobStore: BlobStore;
  runtime: RuntimeAdapter & Partial<IsolatedRelayRuntime>;
  storage: StorageLayout;
  hostProbe: HostProbe;
  image: string;
  network: string;
  cacheVolume: string;
  gatewayPort: number;
  config?: ResolvedFactoryConfig;
  workspaceId?: string;
  workspaceSlug?: string;
  /** Optional custom folder for actual work (git worktree checkouts & deliverable files). */
  workOutputDir?: string;
  isolatedRelay?: {
    relayImage: string;
    installId: string;
    repoDir?: string;
    gitMode?: GitMode;
    subscriptionToken?: string;
    credentialEnv?: Record<string, string>;
    signal?: AbortSignal;
  };
  withVisualLock?: <T>(fn: () => Promise<T>) => Promise<T>;
}

/**
 * End-to-end fenced execution loop for a single leased task:
 *   mint attempt-scoped token -> fenced run -> seal artifacts -> load blobs -> verify hash-pinned bytes
 *   -> write output bundle -> fenced completion -> revoke token
 */
export async function executeTask(opts: RunTaskOptions): Promise<{
  state: TaskState;
  bundleDir: string;
  verification: VerificationResult;
  visualVerification?: VisualValidationResult;
}> {
  const { task, db, blobStore, runtime, storage, hostProbe } = opts;
  const workspaceId = opts.workspaceId ?? task.workspaceId ?? DEFAULT_WORKSPACE_ID;
  const wsStore = db.forWorkspace(workspaceId);
  const attempt = task.attempts || 1;
  const leaseEpoch = task.leaseEpoch;
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const taskToken = await wsStore.mintToken(task.id, {
    attempt,
    ttlMs: (task.envelope.sandbox.timeoutSec + 60) * 1000,
  });
  const gatewayUrl = `http://${hostProbe.gatewayHost}:${opts.gatewayPort}`;
  let logs = "";
  const bundleDir = storage.getOutputBundleDir(task.id, task.envelope.createdAt);
  const liveLogPath = path.join(bundleDir, "live.log");
  let liveStream: WriteStream | null = null;
  let liveBytes = 0;
  let liveLineBufOut = "";
  let liveLineBufErr = "";
  const MAX_LIVE_LOG_BYTES = 4 * 1024 * 1024;
  let liveWriterClosed = false;

  const writeLiveLine = (prefix: string, line: string) => {
    if (!liveStream || liveWriterClosed || liveBytes >= MAX_LIVE_LOG_BYTES) return;
    const text = `${prefix}${line}\n`;
    liveBytes += Buffer.byteLength(text, "utf8");
    try {
      liveStream.write(text);
    } catch {
      // ignore live-log write errors
    }
  };
  const makeChunkHandler = (isErr: boolean) => (chunk: string) => {
    if (!liveStream || liveWriterClosed) return;
    if (isErr) liveLineBufErr += chunk;
    else liveLineBufOut += chunk;
    const current = isErr ? liveLineBufErr : liveLineBufOut;
    const parts = current.split(/\r?\n/);
    const remainder = parts.pop() ?? "";
    if (isErr) liveLineBufErr = remainder;
    else liveLineBufOut = remainder;
    for (const line of parts) {
      writeLiveLine(isErr ? "[stderr] " : "", line);
    }
  };
  const closeLiveLog = async (removeFile: boolean) => {
    if (liveLineBufOut) {
      writeLiveLine("", liveLineBufOut);
      liveLineBufOut = "";
    }
    if (liveLineBufErr) {
      writeLiveLine("[stderr] ", liveLineBufErr);
      liveLineBufErr = "";
    }
    if (liveStream && !liveWriterClosed) {
      liveWriterClosed = true;
      const stream = liveStream;
      liveStream = null;
      await new Promise<void>((resolve) => {
        stream.end(() => resolve());
        stream.once("error", () => resolve());
      });
    }
    if (removeFile) {
      await rm(liveLogPath, { force: true }).catch(() => {});
    }
  };

  try {
    const profile = resolveAgentProfile(opts.config, task.envelope.agent);
    if (!profile.enabled) {
      throw new Error(`Agent profile "${profile.name}" is disabled in factory configuration`);
    }
    const adapter = getAgentAdapter(profile.adapter);
    const containerEnv = adapter.buildContainerEnv(task.envelope, profile);

    await mkdir(bundleDir, { recursive: true }).catch(() => {});
    try {
      liveStream = createWriteStream(liveLogPath, { flags: "w", encoding: "utf8" });
      liveStream.on("error", () => {
        liveWriterClosed = true;
      });
    } catch {
      liveStream = null;
    }

    const movedToRunning = await wsStore.transitionTask({
      taskId: task.id,
      leaseEpoch,
      allowedFrom: ["provisioning"],
      toState: "running",
      message: `Launching ${opts.image} via ${hostProbe.runtimeBin} (profile=${profile.name}, adapter=${profile.adapter}${profile.model ? `, model=${profile.model}` : ""})`,
    });
    if (!movedToRunning) {
      throw new Error(`Lost lease before starting task ${task.id} (epoch=${leaseEpoch})`);
    }

    const runResult =
      opts.isolatedRelay && typeof runtime.runIsolatedAgentWithRelay === "function"
        ? await runtime.runIsolatedAgentWithRelay({
            task: task.envelope,
            image: opts.image,
            relayImage: opts.isolatedRelay.relayImage,
            hostNetwork: opts.network,
            hostBrokerUrl: gatewayUrl,
            taskToken,
            hostProbe,
            installId: opts.isolatedRelay.installId,
            workspaceId,
            attempt,
            agentMode: containerEnv.LDCA_AGENT_MODE ?? profile.adapter,
            subscriptionToken: opts.isolatedRelay.subscriptionToken,
            credentialEnv: opts.isolatedRelay.credentialEnv,
            extraEnv: containerEnv,
            signal: opts.isolatedRelay.signal,
            onStdoutChunk: makeChunkHandler(false),
            onStderrChunk: makeChunkHandler(true),
          })
        : await runtime.runAgentContainer({
            task: task.envelope,
            image: opts.image,
            network: opts.network,
            cacheVolume: opts.cacheVolume,
            gatewayUrl,
            taskToken,
            hostProbe,
            env: containerEnv,
            onStdoutChunk: makeChunkHandler(false),
            onStderrChunk: makeChunkHandler(true),
          });

    logs += `=== AGENT CONTAINER (${runResult.durationMs}ms, exit ${runResult.exitCode}) ===\n`;
    if (runResult.stdout) logs += `${runResult.stdout}\n`;
    if (runResult.stderr) logs += `[stderr]\n${runResult.stderr}\n`;

    // Seal attempt artifacts immediately on exit so verified bytes === published bytes (B7).
    await wsStore.sealArtifacts(task.id, attempt);
    const records = await wsStore.listArtifacts(task.id, attempt);
    const staged: StagedArtifact[] = [];
    for (const rec of records) {
      const content = await blobStore.get(rec.blobKey);
      if (!content) {
        throw new Error(`Sealed artifact blob missing: ${rec.blobKey}`);
      }
      const actualSha = createHash("sha256").update(content).digest("hex");
      if (actualSha !== rec.sha256) {
        throw new Error(
          `Artifact integrity mismatch for ${rec.filename}: expected ${rec.sha256}, got ${actualSha}`
        );
      }
      staged.push({
        filename: rec.filename,
        contentType: rec.contentType,
        content,
        bytes: rec.bytes,
        sha256: rec.sha256,
      });
    }

    const target = staged.find((a) => a.filename === task.envelope.verify.requiredFile);

    // If the agent paused itself via POST /broker/questions (ldca-ask.mjs), keep the task
    // in waiting_for_response without running verification or overwriting state on container exit.
    const openQuestion = db.questions.getOpenQuestionForTask(workspaceId, task.id);
    if (openQuestion) {
      const pausedAt = new Date().toISOString();
      const pauseVerification: VerificationResult = {
        passed: false,
        checks: [
          {
            name: "awaiting-human-response",
            passed: false,
            detail: `Paused for human input (question ${openQuestion.id} via ${openQuestion.channel})`,
          },
        ],
        rawLogs: "Skipped verifier because agent paused with an open question.",
        durationMs: 0,
      };
      await writeArtifactBundle({
        bundleDir,
        task: task.envelope,
        state: "waiting_for_response",
        image: opts.image,
        hostPlatform: `${hostProbe.os}/${hostProbe.arch}`,
        startedAt,
        finishedAt: pausedAt,
        durationMs: Date.now() - startedMs,
        exitCode: runResult.exitCode,
        rawLogs: logs,
        events: await wsStore.listEvents(task.id),
        stagedArtifacts: staged,
        verification: pauseVerification,
      });
      await closeLiveLog(true);
      await wsStore.transitionTask({
        taskId: task.id,
        leaseEpoch,
        allowedFrom: ["provisioning", "running", "verifying"],
        toState: "waiting_for_response",
        message: "Paused awaiting human response",
      });
      return { state: "waiting_for_response", bundleDir, verification: pauseVerification };
    }

    // Safely import agent git bundle into refs/ldca/<taskId> without modifying the host branch.
    // In default `gitMode: "worktree"`, also materialize a normal local branch + `git worktree`
    // (including uncommitted/untracked patch.diff) so changes show up in VS Code / GitHub Desktop / `git branch`.
    const resultBundle = staged.find((a) => a.filename === "result.bundle");
    const patchArtifact = staged.find((a) => a.filename === "patch.diff" && a.bytes > 0);
    const uncommittedManifestArtifact = staged.find((a) => a.filename === "uncommitted-manifest.json");
    const gitMode: GitMode = opts.isolatedRelay?.gitMode ?? "worktree";
    let createdWorktree = false;
    if (
      runResult.exitCode === 0 &&
      opts.isolatedRelay?.repoDir &&
      (resultBundle || patchArtifact) &&
      (await isGitRepository(opts.isolatedRelay.repoDir))
    ) {
      const tmpImportDir = await mkdtemp(path.join(os.tmpdir(), "ldca-import-"));
      try {
        const hostHead = await getHeadCommit(opts.isolatedRelay.repoDir, "HEAD").catch(() => null);
        let importedCommitSha = hostHead;

        if (resultBundle) {
          const tmpBundle = path.join(tmpImportDir, "result.bundle");
          await writeFile(tmpBundle, resultBundle.content);
          const imported = await importRepoBundleResult({
            repoDir: opts.isolatedRelay.repoDir,
            resultBundlePath: tmpBundle,
            taskId: task.id,
          });
          importedCommitSha = imported.commitSha;
          await wsStore.appendEvent(
            {
              ts: new Date().toISOString(),
              taskId: task.id,
              source: "gateway",
              kind: "info",
              message: `Imported agent commit ${imported.commitSha.slice(0, 12)} into ${imported.refName}`,
              data: { refName: imported.refName, commitSha: imported.commitSha, gitMode },
            },
            { attempt }
          );
        }

        const hasCommittedChanges =
          Boolean(importedCommitSha) && Boolean(hostHead) && importedCommitSha !== hostHead;
        const hasPatchChanges = Boolean(patchArtifact);

        if (gitMode === "worktree" && importedCommitSha && (hasCommittedChanges || hasPatchChanges)) {
          let preferredBranch: string | null = null;
          if (uncommittedManifestArtifact) {
            try {
              const parsed = JSON.parse(
                Buffer.from(uncommittedManifestArtifact.content).toString("utf8")
              ) as { containerBranch?: unknown };
              if (typeof parsed.containerBranch === "string") {
                preferredBranch = parsed.containerBranch;
              }
            } catch {
              preferredBranch = null;
            }
          }

          let tmpPatchPath: string | null = null;
          if (patchArtifact) {
            tmpPatchPath = path.join(tmpImportDir, "patch.diff");
            await writeFile(tmpPatchPath, patchArtifact.content);
          }

          const safeTaskId = task.id.replace(/[^a-zA-Z0-9._-]/g, "-");
          const id6 = workspaceId.replace(/^ws_/, "").slice(-6).toLowerCase();
          const worktreeBase = opts.workOutputDir
            ? path.resolve(opts.workOutputDir, `${opts.workspaceSlug ?? "workspace"}--${id6}`)
            : path.resolve(bundleDir, "..", "..");
          const worktreeDir = path.join(worktreeBase, "worktrees", safeTaskId);
          const wt = await createTaskWorktree({
            repoDir: opts.isolatedRelay.repoDir,
            worktreeDir,
            taskId: task.id,
            commitSha: importedCommitSha,
            preferredBranch,
            patchPath: tmpPatchPath,
          });
          createdWorktree = true;
          await wsStore.appendEvent(
            {
              ts: new Date().toISOString(),
              taskId: task.id,
              source: "gateway",
              kind: "info",
              message: wt.patchApplyError
                ? `Created worktree on branch ${wt.branchName} (${wt.worktreeDir}), but patch apply failed: ${wt.patchApplyError}`
                : `Created worktree on branch ${wt.branchName} at ${wt.worktreeDir}${wt.patchApplied ? " (patch applied unstaged)" : ""}`,
              data: {
                gitMode: "worktree",
                branchName: wt.branchName,
                worktreeDir: wt.worktreeDir,
                commitSha: wt.commitSha,
                patchApplied: wt.patchApplied,
                ...(wt.patchApplyError ? { patchApplyError: wt.patchApplyError } : {}),
              },
            },
            { attempt }
          );
        }
      } catch (err) {
        await wsStore.appendEvent(
          {
            ts: new Date().toISOString(),
            taskId: task.id,
            source: "gateway",
            kind: "error",
            message: `Failed to import git result: ${err instanceof Error ? err.message : String(err)}`,
          },
          { attempt }
        );
      } finally {
        await rm(tmpImportDir, { recursive: true, force: true });
      }
    }

    let verification: VerificationResult;
    if (runResult.exitCode !== 0) {
      verification = {
        passed: false,
        checks: [
          {
            name: "agent-exit-zero",
            passed: false,
            detail: `Agent exited with code ${runResult.exitCode}`,
          },
        ],
        rawLogs: "Skipped verifier container because agent exited non-zero.",
        durationMs: 0,
      };
    } else if (task.envelope.verify.kind === "none") {
      verification = { passed: true, checks: [], rawLogs: "Verification disabled.", durationMs: 0 };
    } else if (!target) {
      verification = {
        passed: false,
        checks: [
          {
            name: "agent-produced-artifact",
            passed: false,
            detail: `Required file ${task.envelope.verify.requiredFile} was not uploaded`,
          },
        ],
        rawLogs: "Skipped verifier container because required artifact was missing.",
        durationMs: 0,
      };
    } else {
      await wsStore.transitionTask({
        taskId: task.id,
        leaseEpoch,
        allowedFrom: ["running"],
        toState: "verifying",
        message: "Running clean verifier container (--network=none)",
      });
      verification = await runtime.runVerifierContainer({
        image: opts.image,
        task: task.envelope,
        artifactContent: Buffer.from(target.content).toString("utf8"),
      });
      await wsStore.appendEvent(
        {
          ts: new Date().toISOString(),
          taskId: task.id,
          source: "verifier",
          kind: verification.passed ? "verify_pass" : "verify_fail",
          message: verification.passed
            ? `Verifier passed all ${verification.checks.length} checks`
            : `Verifier failed (${verification.checks.filter((c) => !c.passed).map((c) => c.name).join(", ")})`,
          data: { checks: verification.checks, durationMs: verification.durationMs },
        },
        { attempt }
      );
    }

    logs += `\n=== VERIFIER CONTAINER (${verification.durationMs}ms, passed=${verification.passed}) ===\n`;
    logs += `${verification.rawLogs}\n`;

    let visualVerification: VisualValidationResult | undefined;

    const visualEnabled =
      (opts.config?.visual.enabled ?? true) && task.envelope.verify.visual !== false;
    if (
      verification.passed &&
      target &&
      task.envelope.verify.kind === "html-artifact" &&
      visualEnabled
    ) {
      const tempStageDir = path.join(bundleDir, "artifacts");
      await mkdir(tempStageDir, { recursive: true });
      const htmlPath = path.join(tempStageDir, target.filename);
      await writeFile(htmlPath, target.content);

      const runVisual = () =>
        runVisualValidation({
          htmlFilePath: htmlPath,
          screenshotsDir: path.join(bundleDir, "screenshots"),
          serveRoot: tempStageDir,
          browserPath: opts.config?.visual.browserPath,
          desktopViewport: opts.config?.visual.desktopViewport,
          narrowViewport: opts.config?.visual.narrowViewport,
        });
      visualVerification = opts.withVisualLock
        ? await opts.withVisualLock(runVisual)
        : await runVisual();
      await wsStore.appendEvent(
        {
          ts: new Date().toISOString(),
          taskId: task.id,
          source: "verifier",
          kind: visualVerification.passed ? "verify_pass" : "verify_fail",
          message: visualVerification.passed
            ? `Visual gate passed all ${visualVerification.checks.length} checks (${visualVerification.screenshots.length} screenshots)`
            : `Visual gate failed (${visualVerification.checks.filter((c) => !c.passed).map((c) => c.name).join(", ")})`,
          data: {
            stage: "visual",
            checks: visualVerification.checks,
            screenshots: visualVerification.screenshots,
            durationMs: visualVerification.durationMs,
          },
        },
        { attempt }
      );
      logs += `\n=== VISUAL VALIDATION GATE (${visualVerification.durationMs}ms, passed=${visualVerification.passed}) ===\n`;
      logs += JSON.stringify(visualVerification.checks, null, 2) + "\n";
    }

    const overallPassed =
      verification.passed && (visualVerification ? visualVerification.passed : true);
    const desiredState: TaskState = !overallPassed
      ? "failed"
      : task.envelope.approvalRequired
        ? "awaiting_review"
        : "completed";

    const currentBeforePublish = await wsStore.getTask(task.id);
    const cancelledDuringRun =
      currentBeforePublish?.state === "cancelled" ||
      currentBeforePublish?.cancelRequestedMs !== null;

    // Write bundle BEFORE fenced terminal state transition (B14).
    const finishedAt = new Date().toISOString();
    await writeArtifactBundle({
      bundleDir,
      task: task.envelope,
      state: cancelledDuringRun ? "cancelled" : desiredState,
      image: opts.image,
      hostPlatform: `${hostProbe.os}/${hostProbe.arch}`,
      startedAt,
      finishedAt,
      durationMs: Date.now() - startedMs,
      exitCode: runResult.exitCode,
      rawLogs: logs,
      events: await wsStore.listEvents(task.id),
      stagedArtifacts: staged,
      verification,
      visualVerification,
    });
    await closeLiveLog(true);

    // If a custom Work Output folder is configured and no git worktree already holds the files
    // (e.g. plain non-git folder or isolated-ref mode), export deliverables there separately from logs.
    if (opts.workOutputDir && !createdWorktree && runResult.exitCode === 0) {
      const id6 = workspaceId.replace(/^ws_/, "").slice(-6).toLowerCase();
      const day = task.envelope.createdAt.slice(0, 10);
      const safeTaskId = task.id.replace(/[^a-zA-Z0-9._-]/g, "-");
      const workDir = path.resolve(
        opts.workOutputDir,
        `${opts.workspaceSlug ?? "workspace"}--${id6}`,
        day,
        safeTaskId
      );
      const deliverables = staged.filter(
        (a) =>
          a.filename.startsWith("uncommitted/") ||
          (task.envelope.verify.requiredFile && a.filename === task.envelope.verify.requiredFile)
      );
      if (deliverables.length > 0) {
        for (const item of deliverables) {
          const relRaw = item.filename.startsWith("uncommitted/")
            ? item.filename.slice("uncommitted/".length)
            : item.filename;
          try {
            const safeRel = sanitizeArtifactRelPath(relRaw);
            const dest = path.resolve(workDir, safeRel);
            const check = path.relative(workDir, dest);
            if (!check || check.startsWith("..") || path.isAbsolute(check)) continue;
            await mkdir(path.dirname(dest), { recursive: true });
            await writeFile(dest, item.content);
          } catch {
            // skip invalid deliverable path
          }
        }
        await wsStore.appendEvent(
          {
            ts: new Date().toISOString(),
            taskId: task.id,
            source: "gateway",
            kind: "info",
            message: `Exported ${deliverables.length} work deliverable(s) to ${workDir}`,
            data: { workOutputDir: workDir, count: deliverables.length },
          },
          { attempt }
        );
      }
    }

    if (cancelledDuringRun) {
      await wsStore.transitionTask({
        taskId: task.id,
        leaseEpoch,
        allowedFrom: ["provisioning", "running", "verifying"],
        toState: "cancelled",
        message: "Cancelled before completion",
      });
      return { state: "cancelled", bundleDir, verification, visualVerification };
    }

    const transitioned = await wsStore.transitionTask({
      taskId: task.id,
      leaseEpoch,
      allowedFrom: ["provisioning", "running", "verifying"],
      toState: desiredState,
      requireNotCancelled: true,
      message: `Finished task in state "${desiredState}"`,
    });
    if (!transitioned) {
      const latest = await wsStore.getTask(task.id);
      if (latest && latest.cancelRequestedMs !== null) {
        await wsStore.transitionTask({
          taskId: task.id,
          leaseEpoch,
          allowedFrom: ["provisioning", "running", "verifying"],
          toState: "cancelled",
          message: "Cancelled before completion",
        });
        return { state: "cancelled", bundleDir, verification, visualVerification };
      }
      throw new Error(`Fenced transition failed for task ${task.id} (epoch=${leaseEpoch})`);
    }

    return { state: desiredState, bundleDir, verification, visualVerification };
  } catch (err) {
    const latest = await wsStore.getTask(task.id);
    if (latest && latest.leaseEpoch === leaseEpoch) {
      if (latest.cancelRequestedMs !== null) {
        await wsStore.transitionTask({
          taskId: task.id,
          leaseEpoch,
          allowedFrom: ["provisioning", "running", "verifying"],
          toState: "cancelled",
          message: "Cancelled during execution",
        });
      } else {
        await wsStore.transitionTask({
          taskId: task.id,
          leaseEpoch,
          allowedFrom: ["provisioning", "running", "verifying"],
          toState: "failed",
          message: `Task failed with error: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
    throw err;
  } finally {
    await closeLiveLog(false);
    await wsStore.revokeTokens(task.id);
  }
}
