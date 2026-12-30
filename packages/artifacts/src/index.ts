import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  RunManifestSchema,
  sanitizeArtifactFilename,
  sanitizeArtifactRelPath,
  type AgentEvent,
  type RunManifest,
  type TaskEnvelope,
  type TaskState,
  type VerificationResult,
  type VisualValidationResult,
} from "@ldca/contracts";

export { runVisualValidation, detectBrowserExecutable } from "./visual.js";

export interface StagedArtifact {
  filename: string;
  contentType: string;
  content: Uint8Array;
  bytes: number;
  sha256: string;
}

/**
 * Writes the immutable per-run artifact bundle:
 *   output/YYYY-MM-DD/<task-id>/
 *     manifest.json
 *     events.jsonl
 *     logs.txt
 *     summary.md
 *     artifacts/<produced files>
 */
export async function writeArtifactBundle(params: {
  bundleDir: string;
  task: TaskEnvelope;
  state: TaskState;
  image: string;
  hostPlatform: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  exitCode: number;
  rawLogs: string;
  events: AgentEvent[];
  stagedArtifacts: StagedArtifact[];
  verification: VerificationResult;
  visualVerification?: VisualValidationResult;
}): Promise<RunManifest> {
  const artifactsSubdir = path.join(params.bundleDir, "artifacts");
  await mkdir(artifactsSubdir, { recursive: true });

  const artifactEntries: RunManifest["artifacts"] = [];
  const artBaseResolved = path.resolve(artifactsSubdir);
  for (const item of params.stagedArtifacts) {
    const safeName = item.filename.includes("/")
      ? sanitizeArtifactRelPath(item.filename)
      : sanitizeArtifactFilename(item.filename);
    const dest = path.resolve(artBaseResolved, safeName);
    const rel = path.relative(artBaseResolved, dest);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Artifact path escaped bundle directory: ${item.filename}`);
    }
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, item.content);
    artifactEntries.push({
      filename: safeName,
      bytes: item.bytes,
      sha256: item.sha256,
      contentType: item.contentType,
    });
  }

  const allowed = params.events.filter((e) => e.kind === "egress_allow").length;
  const blocked = params.events.filter((e) => e.kind === "egress_block").length;
  const checksPassed = params.verification.checks.filter((c) => c.passed).length;

  const visualChecksPassed = params.visualVerification
    ? params.visualVerification.checks.filter((c) => c.passed).length
    : 0;
  const overallPassed =
    params.verification.passed &&
    (params.visualVerification ? params.visualVerification.passed : true);

  const manifest = RunManifestSchema.parse({
    taskId: params.task.id,
    title: params.task.title,
    state: params.state,
    agent: params.task.agent,
    runtime: params.task.sandbox.runtime,
    image: params.image,
    hostPlatform: params.hostPlatform,
    trigger: params.task.trigger,
    startedAt: params.startedAt,
    finishedAt: params.finishedAt,
    durationMs: params.durationMs,
    exitCode: params.exitCode,
    egress: { allowed, blocked },
    artifacts: artifactEntries,
    verification: {
      passed: overallPassed,
      checksPassed,
      checksTotal: params.verification.checks.length,
      ...(params.visualVerification
        ? {
            visual: {
              passed: params.visualVerification.passed,
              engine: params.visualVerification.engine,
              checksPassed: visualChecksPassed,
              checksTotal: params.visualVerification.checks.length,
              screenshots: params.visualVerification.screenshots,
            },
          }
        : {}),
    },
  });

  await writeFile(
    path.join(params.bundleDir, "manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
    "utf8"
  );

  await writeFile(
    path.join(params.bundleDir, "events.jsonl"),
    params.events.map((e) => JSON.stringify(e)).join("\n") + "\n",
    "utf8"
  );

  await writeFile(path.join(params.bundleDir, "logs.txt"), params.rawLogs, "utf8");

  const summaryLines = [
    `# Run Summary: ${params.task.title}`,
    "",
    `- **Task ID:** \`${params.task.id}\``,
    `- **Final State:** \`${params.state}\``,
    `- **Agent:** \`${params.task.agent}\``,
    `- **Runtime:** \`${params.task.sandbox.runtime}\` (\`${params.image}\`)`,
    `- **Trigger:** \`${params.task.trigger.source}\` (rule \`${params.task.trigger.ruleId}\`)`,
    `- **Duration:** ${params.durationMs} ms`,
    `- **Egress checks:** ${allowed} allowed, ${blocked} blocked`,
    `- **Verification:** ${params.verification.passed ? "PASS" : "FAIL"} (${checksPassed}/${params.verification.checks.length} checks)`,
    "",
    "## Verification Checks",
    ...params.verification.checks.map(
      (c) => `- [${c.passed ? "x" : " "}] **${c.name}** — ${c.detail}`
    ),
    ...(params.visualVerification
      ? [
          "",
          `## Visual Validation Gate (${params.visualVerification.passed ? "PASS" : "FAIL"} — ${visualChecksPassed}/${params.visualVerification.checks.length} via \`${params.visualVerification.engine}\`)`,
          ...params.visualVerification.checks.map(
            (c) => `- [${c.passed ? "x" : " "}] **${c.name}** — ${c.detail}`
          ),
          "",
          ...params.visualVerification.screenshots.map((s) => `- Screenshot: \`screenshots/${s}\``),
        ]
      : []),
    "",
    "## Produced Artifacts",
    ...artifactEntries.map(
      (a) => `- \`artifacts/${a.filename}\` (${a.bytes} bytes, sha256 \`${a.sha256.slice(0, 12)}...\`)`
    ),
    "",
  ];
  await writeFile(path.join(params.bundleDir, "summary.md"), summaryLines.join("\n"), "utf8");

  return manifest;
}
