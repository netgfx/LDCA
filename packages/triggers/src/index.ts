import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import {
  RawTriggerEventSchema,
  TriggerRuleSchema,
  type FactoryDefaults,
  type RawTriggerEvent,
  type TriggerEvaluation,
  type TriggerRule,
} from "@ldca/contracts";
import { z } from "zod";
import {
  buildEnvelopeForRule,
  extractEventLabels,
  getAgentMcps,
  getByPath,
  matchesCriteria,
  matchTriggerRules,
  redactFactoryConfig,
  renderPromptTemplate,
  resolveAgentProfile,
  resolveEventPriority,
  sha256Hex,
} from "./core.js";

export {
  loadFactoryConfig,
  loadMcpEntries,
  loadResourceRefs,
  parseStructuredFile,
  resolveConfigPath,
} from "./config.js";

export {
  assertSafeRelativePath,
  discoverWorkspaceConfig,
  getLdcaHome,
  isCapabilitySubset,
  isForbiddenWorkspaceEnvKey,
  loadAndResolveWorkspaceConfig,
  loadDaemonConfig,
  resolveContainedPath,
  type LoadedDaemonConfig,
} from "./workspace-config.js";

export { parseYaml, stringifyYaml };

export {
  buildEnvelopeForRule,
  extractEventLabels,
  getAgentMcps,
  getByPath,
  matchesCriteria,
  matchTriggerRules,
  redactFactoryConfig,
  renderPromptTemplate,
  resolveAgentProfile,
  resolveEventPriority,
  sha256Hex,
};

const RulesFileSchema = z.object({
  version: z.number().int().default(1),
  rules: z.array(TriggerRuleSchema).default([]),
});

export async function loadTriggerRules(filePath: string): Promise<TriggerRule[]> {
  const raw = await readFile(filePath, "utf8");
  const parsed = RulesFileSchema.parse(parseYaml(raw));
  return parsed.rules;
}

export interface DedupeStore {
  getLastSeenMs(dedupeKey: string): number | null;
  markSeen(dedupeKey: string, nowMs: number): void;
}

export class CriteriaEngine {
  constructor(
    private readonly rules: TriggerRule[],
    private readonly dedupeStore: DedupeStore,
    private readonly defaults?: FactoryDefaults,
    private readonly workspaceLabelPriorities?: Record<string, number>,
    private readonly daemonLabelPriorities?: Record<string, number>
  ) {}

  /** Pure candidate builder (zero dedupe mutation) for transactional WorkspaceStore.acceptEvent(). */
  matchCandidate(event: RawTriggerEvent, nowMs = Date.now()) {
    const matched = matchTriggerRules({ rules: this.rules, event });
    if (!matched.ok) return { matched: false as const, reason: matched.reason };
    const dedupeKey = `${matched.rule.id}:${createHash("sha256").update(matched.dedupeRaw).digest("hex").slice(0, 16)}`;
    const envelope = buildEnvelopeForRule({
      event,
      rule: matched.rule,
      dedupeKey,
      nowMs,
      defaults: this.defaults,
      workspaceLabelPriorities: this.workspaceLabelPriorities,
      daemonLabelPriorities: this.daemonLabelPriorities,
    });
    return {
      matched: true as const,
      rule: matched.rule,
      dedupeKey,
      cooldownMs: matched.rule.cooldownMs,
      envelope,
    };
  }

  evaluate(event: RawTriggerEvent, nowMs = Date.now()): TriggerEvaluation {
    const matched = matchTriggerRules({ rules: this.rules, event });
    if (!matched.ok) {
      return { matched: false, reason: matched.reason };
    }
    const { rule, dedupeRaw } = matched;
    const dedupeKey = `${rule.id}:${createHash("sha256").update(dedupeRaw).digest("hex").slice(0, 16)}`;

    const lastSeen = this.dedupeStore.getLastSeenMs(dedupeKey);
    if (lastSeen !== null && rule.cooldownMs > 0 && nowMs - lastSeen < rule.cooldownMs) {
      return {
        matched: false,
        ruleId: rule.id,
        reason: `cooldown active for ${dedupeKey} (${Math.ceil((rule.cooldownMs - (nowMs - lastSeen)) / 1000)}s left)`,
      };
    }
    if (lastSeen !== null && rule.cooldownMs === 0) {
      return {
        matched: false,
        ruleId: rule.id,
        reason: `duplicate event ignored (${dedupeKey})`,
      };
    }

    const envelope = buildEnvelopeForRule({
      event,
      rule,
      dedupeKey,
      nowMs,
      defaults: this.defaults,
      workspaceLabelPriorities: this.workspaceLabelPriorities,
      daemonLabelPriorities: this.daemonLabelPriorities,
    });

    // Mark seen only AFTER envelope validation succeeds (B4).
    this.dedupeStore.markSeen(dedupeKey, nowMs);

    return { matched: true, reason: `matched rule "${rule.id}"`, ruleId: rule.id, envelope };
  }
}

export interface QuarantinedInboxFile {
  filename: string;
  error: string;
}

/** Read task JSON/YAML files dropped in inbox/ as normalized RawTriggerEvents. Malformed files are quarantined without aborting siblings (B11). */
export async function readInboxEvents(
  inboxDir: string,
  opts?: { onQuarantine?: (file: QuarantinedInboxFile) => void }
): Promise<RawTriggerEvent[]> {
  let entries: string[];
  try {
    entries = await readdir(inboxDir);
  } catch {
    return [];
  }

  const events: RawTriggerEvent[] = [];
  for (const name of entries.sort()) {
    if (!/\.(task\.json|task\.yaml|task\.yml)$/i.test(name)) continue;
    try {
      const full = path.join(inboxDir, name);
      const content = await readFile(full, "utf8");
      const parsed = name.toLowerCase().endsWith(".json")
        ? (JSON.parse(content) as Record<string, unknown>)
        : (parseYaml(content) as Record<string, unknown>);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Inbox task file must parse to an object");
      }
      const sha = createHash("sha256").update(content).digest("hex");
      events.push(
        RawTriggerEventSchema.parse({
          id: `inbox_${sha.slice(0, 10)}`,
          source: "fs:inbox",
          receivedAt: new Date().toISOString(),
          payload: { ...parsed, filename: name },
          dedupeSeed: `${name}:${sha}`,
        })
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      opts?.onQuarantine?.({ filename: name, error: detail });
    }
  }
  return events;
}
