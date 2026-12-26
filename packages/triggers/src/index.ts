import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  RawTriggerEventSchema,
  TaskEnvelopeSchema,
  TriggerRuleSchema,
  type FactoryDefaults,
  type RawTriggerEvent,
  type TriggerEvaluation,
  type TriggerRule,
} from "@ldca/contracts";
import { z } from "zod";

export {
  loadFactoryConfig,
  loadMcpEntries,
  loadResourceRefs,
  parseStructuredFile,
  resolveConfigPath,
  resolveAgentProfile,
  getAgentMcps,
  redactFactoryConfig,
} from "./config.js";

const RulesFileSchema = z.object({
  version: z.number().int().default(1),
  rules: z.array(TriggerRuleSchema).default([]),
});

export async function loadTriggerRules(filePath: string): Promise<TriggerRule[]> {
  const raw = await readFile(filePath, "utf8");
  const parsed = RulesFileSchema.parse(parseYaml(raw));
  return parsed.rules;
}

/** Read dot-notation fields safely (zero eval() or dynamic code execution). */
function getByPath(obj: Record<string, unknown>, dotPath: string): unknown {
  return dotPath.split(".").reduce<unknown>((acc, key) => {
    if (acc && typeof acc === "object" && key in (acc as Record<string, unknown>)) {
      return (acc as Record<string, unknown>)[key];
    }
    return undefined;
  }, obj);
}

/** Declarative rule matcher — mirrors what a zero-egress Dynamic Worker runs in cloud mode. */
function matchesCriteria(
  payload: Record<string, unknown>,
  match: Record<string, unknown>
): { ok: boolean; reason: string } {
  for (const [field, expected] of Object.entries(match)) {
    const actual = getByPath(payload, field);
    if (expected && typeof expected === "object" && !Array.isArray(expected)) {
      const cond = expected as Record<string, unknown>;
      if ("in" in cond && Array.isArray(cond.in) && !cond.in.includes(actual)) {
        return { ok: false, reason: `field "${field}" value ${JSON.stringify(actual)} not in ${JSON.stringify(cond.in)}` };
      }
      if ("contains" in cond && typeof cond.contains === "string") {
        const hay = Array.isArray(actual) ? actual.join(" ") : String(actual ?? "");
        if (!hay.toLowerCase().includes(cond.contains.toLowerCase())) {
          return { ok: false, reason: `field "${field}" does not contain "${cond.contains}"` };
        }
      }
    } else if (actual !== expected) {
      return { ok: false, reason: `field "${field}" expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}` };
    }
  }
  return { ok: true, reason: "matched" };
}

export interface DedupeStore {
  getLastSeenMs(dedupeKey: string): number | null;
  markSeen(dedupeKey: string, nowMs: number): void;
}

export class CriteriaEngine {
  constructor(
    private readonly rules: TriggerRule[],
    private readonly dedupeStore: DedupeStore,
    private readonly defaults?: FactoryDefaults
  ) {}

  evaluate(event: RawTriggerEvent, nowMs = Date.now()): TriggerEvaluation {
    const candidates = this.rules.filter((r) => r.enabled && r.source === event.source);
    if (candidates.length === 0) {
      return { matched: false, reason: `no enabled rule for source "${event.source}"` };
    }

    let lastFailure = "no criteria matched";
    for (const rule of candidates) {
      const res = matchesCriteria(event.payload, rule.match);
      if (!res.ok) {
        lastFailure = `rule "${rule.id}": ${res.reason}`;
        continue;
      }

      const dedupeRaw =
        (rule.dedupeField ? String(getByPath(event.payload, rule.dedupeField) ?? "") : "") ||
        event.dedupeSeed ||
        JSON.stringify(event.payload);
      const idempotencyKey = `${rule.id}:${createHash("sha256").update(dedupeRaw).digest("hex").slice(0, 16)}`;

      const lastSeen = this.dedupeStore.getLastSeenMs(idempotencyKey);
      if (lastSeen !== null && rule.cooldownMs > 0 && nowMs - lastSeen < rule.cooldownMs) {
        return {
          matched: false,
          ruleId: rule.id,
          reason: `cooldown active for ${idempotencyKey} (${Math.ceil((rule.cooldownMs - (nowMs - lastSeen)) / 1000)}s left)`,
        };
      }
      if (lastSeen !== null && rule.cooldownMs === 0) {
        return {
          matched: false,
          ruleId: rule.id,
          reason: `duplicate event ignored (${idempotencyKey})`,
        };
      }

      this.dedupeStore.markSeen(idempotencyKey, nowMs);

      const requestedAgent =
        typeof event.payload.agent === "string" && event.payload.agent.trim()
          ? event.payload.agent.trim()
          : undefined;
      const title =
        typeof event.payload.title === "string" && event.payload.title.trim()
          ? event.payload.title.trim()
          : `Task from ${event.source}`;
      const prompt =
        typeof event.payload.prompt === "string" && event.payload.prompt.trim()
          ? event.payload.prompt.trim()
          : `Handle event ${event.id}`;

      const payloadSandbox =
        event.payload.sandbox && typeof event.payload.sandbox === "object" && !Array.isArray(event.payload.sandbox)
          ? (event.payload.sandbox as Record<string, unknown>)
          : undefined;
      const payloadVerify =
        event.payload.verify && typeof event.payload.verify === "object" && !Array.isArray(event.payload.verify)
          ? (event.payload.verify as Record<string, unknown>)
          : undefined;

      const mergedSandbox = this.defaults?.sandbox
        ? { ...this.defaults.sandbox, ...(payloadSandbox ?? {}) }
        : payloadSandbox;
      const mergedVerify = this.defaults?.verify
        ? { ...this.defaults.verify, ...(payloadVerify ?? {}) }
        : payloadVerify;

      const envelope = TaskEnvelopeSchema.parse({
        id: `task_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`,
        idempotencyKey,
        title,
        prompt,
        trigger: { source: event.source, ruleId: rule.id },
        agent: requestedAgent ?? rule.defaultAgent ?? this.defaults?.agent ?? "demo-builder",
        authMode:
          event.payload.authMode === "oauth-mount" || event.payload.authMode === "gateway-proxy"
            ? event.payload.authMode
            : this.defaults?.authMode ?? "gateway-proxy",
        approvalRequired:
          typeof event.payload.approvalRequired === "boolean"
            ? event.payload.approvalRequired
            : rule.approvalRequired,
        priority: rule.priority,
        createdAt: new Date(nowMs).toISOString(),
        verify: mergedVerify ?? undefined,
        sandbox: mergedSandbox ?? undefined,
        metadata: { eventId: event.id },
      });

      return { matched: true, reason: `matched rule "${rule.id}"`, ruleId: rule.id, envelope };
    }

    return { matched: false, reason: lastFailure };
  }
}

/** Read task JSON/YAML files dropped in inbox/ as normalized RawTriggerEvents. */
export async function readInboxEvents(inboxDir: string): Promise<RawTriggerEvent[]> {
  let entries: string[];
  try {
    entries = await readdir(inboxDir);
  } catch {
    return [];
  }

  const events: RawTriggerEvent[] = [];
  for (const name of entries.sort()) {
    if (!/\.(task\.json|task\.yaml|task\.yml)$/i.test(name)) continue;
    const full = path.join(inboxDir, name);
    const content = await readFile(full, "utf8");
    const parsed = name.endsWith(".json")
      ? (JSON.parse(content) as Record<string, unknown>)
      : (parseYaml(content) as Record<string, unknown>);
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
  }
  return events;
}
