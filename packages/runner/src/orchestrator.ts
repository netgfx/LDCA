import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { getAgentAdapter } from "@ldca/agents";
import { runVisualValidation, writeArtifactBundle } from "@ldca/artifacts";
import type { FactoryDatabase, StoredTask } from "@ldca/gateway";
import type {
  HostProbe,
  ResolvedFactoryConfig,
  RuntimeAdapter,
  TaskState,
  VerificationResult,
  VisualValidationResult,
} from "@ldca/contracts";
import type { StorageLayout } from "@ldca/storage";
import { resolveAgentProfile } from "@ldca/triggers";

export interface RunTaskOptions {
  task: StoredTask;
  db: FactoryDatabase;
  runtime: RuntimeAdapter;
  storage: StorageLayout;
  hostProbe: HostProbe;
  image: string;
  network: string;
  cacheVolume: string;
  gatewayPort: number;
  config?: ResolvedFactoryConfig;
}

/**
 * End-to-end execution loop for a single leased task:
 *   mint token -> run Podman agent -> run clean Podman verifier -> write output bundle -> revoke token
 */
export async function executeTask(opts: RunTaskOptions): Promise<{
  state: TaskState;
  bundleDir: string;
  verification: VerificationResult;
  visualVerification?: VisualValidationResult;
}> {
  const { task, db, runtime, storage, hostProbe } = opts;
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const taskToken = db.mintTaskToken(task.id);
  const gatewayUrl = `http://${hostProbe.gatewayHost}:${opts.gatewayPort}`;
  let logs = "";

  try {
    const profile = resolveAgentProfile(opts.config, task.envelope.agent);
    if (!profile.enabled) {
      throw new Error(`Agent profile "${profile.name}" is disabled in factory configuration`);
    }
    const adapter = getAgentAdapter(profile.adapter);
    const containerEnv = adapter.buildContainerEnv(task.envelope, profile);

    db.setTaskState(
      task.id,
      "running",
      `Launching ${opts.image} via ${hostProbe.runtimeBin} (profile=${profile.name}, adapter=${profile.adapter}${profile.model ? `, model=${profile.model}` : ""})`
    );
    const runResult = await runtime.runAgentContainer({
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

    const staged = db.listStagedArtifacts(task.id);
    const target = staged.find((a) => a.filename === task.envelope.verify.requiredFile);

    let verification: VerificationResult;
    if (runResult.exitCode !== 0 || !target) {
      verification = {
        passed: false,
        checks: [
          {
            name: "agent-produced-artifact",
            passed: false,
            detail:
              runResult.exitCode !== 0
                ? `Agent exited with code ${runResult.exitCode}`
                : `Required file ${task.envelope.verify.requiredFile} was not uploaded`,
          },
        ],
        rawLogs: "Skipped verifier container because agent failed or produced no required artifact.",
        durationMs: 0,
      };
    } else if (task.envelope.verify.kind === "none") {
      verification = { passed: true, checks: [], rawLogs: "Verification disabled.", durationMs: 0 };
    } else {
      db.setTaskState(task.id, "verifying", `Running clean verifier container (--network=none)`);
      verification = await runtime.runVerifierContainer({
        image: opts.image,
        task: task.envelope,
        artifactContent: Buffer.from(target.contentBase64, "base64").toString("utf8"),
      });
      db.appendEvent({
        ts: new Date().toISOString(),
        taskId: task.id,
        source: "verifier",
        kind: verification.passed ? "verify_pass" : "verify_fail",
        message: verification.passed
          ? `Verifier passed all ${verification.checks.length} checks`
          : `Verifier failed (${verification.checks.filter((c) => !c.passed).map((c) => c.name).join(", ")})`,
        data: { checks: verification.checks, durationMs: verification.durationMs },
      });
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
      await writeFile(htmlPath, Buffer.from(target.contentBase64, "base64"));

      visualVerification = await runVisualValidation({
        htmlFilePath: htmlPath,
        screenshotsDir: path.join(bundleDir, "screenshots"),
        serveRoot: tempStageDir,
        browserPath: opts.config?.visual.browserPath,
        desktopViewport: opts.config?.visual.desktopViewport,
        narrowViewport: opts.config?.visual.narrowViewport,
      });
      db.appendEvent({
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
      });
      logs += `\n=== VISUAL VALIDATION GATE (${visualVerification.durationMs}ms, passed=${visualVerification.passed}) ===\n`;
      logs += JSON.stringify(visualVerification.checks, null, 2) + "\n";
    }

    const overallPassed = verification.passed && (visualVerification ? visualVerification.passed : true);
    const finalState: TaskState = !overallPassed
      ? "failed"
      : task.envelope.approvalRequired
        ? "awaiting_review"
        : "completed";
    db.setTaskState(task.id, finalState, `Finished task in state "${finalState}"`);

    const finishedAt = new Date().toISOString();
    await writeArtifactBundle({
      bundleDir,
      task: task.envelope,
      state: finalState,
      image: opts.image,
      hostPlatform: `${hostProbe.os}/${hostProbe.arch}`,
      startedAt,
      finishedAt,
      durationMs: Date.now() - startedMs,
      exitCode: runResult.exitCode,
      rawLogs: logs,
      events: db.listEvents(task.id),
      stagedArtifacts: staged,
      verification,
      visualVerification,
    });

    return { state: finalState, bundleDir, verification, visualVerification };
  } finally {
    // Always revoke ephemeral token once container exits.
    db.revokeTaskTokens(task.id);
  }
}
