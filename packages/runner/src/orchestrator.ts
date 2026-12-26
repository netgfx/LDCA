import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getAgentAdapter } from "@ldca/agents";
import { runVisualValidation, writeArtifactBundle, type StagedArtifact } from "@ldca/artifacts";
import {
  DEFAULT_WORKSPACE_ID,
  type BlobStore,
  type ContainerRunResult,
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
import { importRepoBundleResult, isGitRepository } from "./repo-bundle.js";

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
    extraEnv?: Record<string, string>;
    signal?: AbortSignal;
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
  isolatedRelay?: {
    relayImage: string;
    installId: string;
    repoDir?: string;
    subscriptionToken?: string;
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

  try {
    const profile = resolveAgentProfile(opts.config, task.envelope.agent);
    if (!profile.enabled) {
      throw new Error(`Agent profile "${profile.name}" is disabled in factory configuration`);
    }
    const adapter = getAgentAdapter(profile.adapter);
    const containerEnv = adapter.buildContainerEnv(task.envelope, profile);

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
            extraEnv: containerEnv,
            signal: opts.isolatedRelay.signal,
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

    // Safely import agent git bundle into refs/ldca/<taskId> without modifying the host branch.
    const resultBundle = staged.find((a) => a.filename === "result.bundle");
    if (
      runResult.exitCode === 0 &&
      resultBundle &&
      opts.isolatedRelay?.repoDir &&
      (await isGitRepository(opts.isolatedRelay.repoDir))
    ) {
      const tmpImportDir = await mkdtemp(path.join(os.tmpdir(), "ldca-import-"));
      try {
        const tmpBundle = path.join(tmpImportDir, "result.bundle");
        await writeFile(tmpBundle, resultBundle.content);
        const imported = await importRepoBundleResult({
          repoDir: opts.isolatedRelay.repoDir,
          resultBundlePath: tmpBundle,
          taskId: task.id,
        });
        await wsStore.appendEvent(
          {
            ts: new Date().toISOString(),
            taskId: task.id,
            source: "gateway",
            kind: "info",
            message: `Imported agent commit ${imported.commitSha.slice(0, 12)} into ${imported.refName}`,
            data: { refName: imported.refName, commitSha: imported.commitSha },
          },
          { attempt }
        );
      } catch (err) {
        await wsStore.appendEvent(
          {
            ts: new Date().toISOString(),
            taskId: task.id,
            source: "gateway",
            kind: "error",
            message: `Failed to import result.bundle: ${err instanceof Error ? err.message : String(err)}`,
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

    const bundleDir = storage.getOutputBundleDir(task.id, task.envelope.createdAt);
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
    await wsStore.revokeTokens(task.id);
  }
}
