import { createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
  RawTriggerEventSchema,
  type ResolvedWorkspaceConfig,
  type WorkspaceRecord,
} from "@ldca/contracts";
import type { FactoryDatabase } from "@ldca/gateway";
import { CriteriaEngine } from "@ldca/triggers";

const TASK_FILE_RE = /\.(task\.json|task\.yaml|task\.yml)$/i;
const TEMP_FILE_RE = /(\.tmp|\.part|\.swp|\.crdownload)$|^\.~/i;

interface FileStabilityState {
  size: number;
  mtimeMs: number;
  firstSeenMs: number;
  handledSha?: string;
}

export interface ScanResult {
  accepted: string[];
  ignored: string[];
  quarantined: Array<{ filename: string; error: string }>;
  pendingStability: string[];
}

/**
 * Stable multi-workspace inbox scanner with partial-write stability checks.
 * `fs.watch` is only a latency hint; periodic polling is the source of truth.
 * Enforces max 1 FS operation in flight per workspace so a stalled drive cannot block others.
 */
export class InboxScanner {
  private readonly stability = new Map<string, Map<string, FileStabilityState>>();
  private readonly inFlight = new Set<string>();

  constructor(private readonly stabilityMs = 500) {}

  private wsMap(workspaceId: string): Map<string, FileStabilityState> {
    let map = this.stability.get(workspaceId);
    if (!map) {
      map = new Map();
      this.stability.set(workspaceId, map);
    }
    return map;
  }

  async scanWorkspace(params: {
    db: FactoryDatabase;
    workspace: WorkspaceRecord;
    config: ResolvedWorkspaceConfig;
    nowMs?: number;
  }): Promise<ScanResult | null> {
    const { db, workspace, config } = params;
    const nowMs = params.nowMs ?? Date.now();
    if (this.inFlight.has(workspace.id)) return null;

    this.inFlight.add(workspace.id);
    const result: ScanResult = {
      accepted: [],
      ignored: [],
      quarantined: [],
      pendingStability: [],
    };

    try {
      let entries: string[];
      try {
        entries = await readdir(config.inboxDir);
      } catch {
        return result;
      }

      const map = this.wsMap(workspace.id);
      const present = new Set(entries);
      for (const known of map.keys()) {
        if (!present.has(known)) map.delete(known);
      }

      const wsStore = db.forWorkspace(workspace.id);
      const criteria = new CriteriaEngine(
        config.resolved.rules,
        { getLastSeenMs: () => null, markSeen: () => {} },
        config.resolved.defaults,
        config.resolved.labelPriorities
      );

      for (const name of entries.sort()) {
        if (TEMP_FILE_RE.test(name) || !TASK_FILE_RE.test(name)) continue;
        const full = path.join(config.inboxDir, name);
        let info;
        try {
          info = await stat(full);
          if (!info.isFile()) continue;
        } catch {
          continue;
        }

        const prev = map.get(name);
        if (!prev || prev.size !== info.size || prev.mtimeMs !== info.mtimeMs) {
          map.set(name, { size: info.size, mtimeMs: info.mtimeMs, firstSeenMs: nowMs });
          result.pendingStability.push(name);
          continue;
        }

        if (nowMs - prev.firstSeenMs < this.stabilityMs) {
          result.pendingStability.push(name);
          continue;
        }

        if (prev.handledSha) continue;

        let content: string;
        try {
          content = await readFile(full, "utf8");
        } catch {
          result.pendingStability.push(name);
          continue;
        }

        const sha = createHash("sha256").update(content).digest("hex");
        try {
          const parsed = name.toLowerCase().endsWith(".json")
            ? (JSON.parse(content) as Record<string, unknown>)
            : (parseYaml(content) as Record<string, unknown>);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("Inbox task file must parse to an object");
          }

          const ev = RawTriggerEventSchema.parse({
            id: `inbox_${sha.slice(0, 10)}`,
            source: "fs:inbox",
            receivedAt: new Date(nowMs).toISOString(),
            payload: { ...parsed, filename: name },
            dedupeSeed: `${name}:${sha}`,
          });

          const candidate = criteria.matchCandidate(ev, nowMs);
          if (!candidate.matched) {
            await wsStore.recordInboxFile({ relPath: name, sha256: sha, status: "ignored", error: candidate.reason });
            result.ignored.push(name);
          } else {
            const accepted = await wsStore.acceptEvent({
              dedupeKey: candidate.dedupeKey,
              cooldownMs: candidate.cooldownMs,
              nowMs,
              envelope: candidate.envelope,
              configHash: config.configHash,
            });
            if (accepted.accepted && accepted.task) {
              await wsStore.recordInboxFile({ relPath: name, sha256: sha, status: "accepted" });
              result.accepted.push(accepted.task.id);
            } else {
              await wsStore.recordInboxFile({ relPath: name, sha256: sha, status: "ignored", error: accepted.reason });
              result.ignored.push(name);
            }
          }
          map.set(name, { ...prev, handledSha: sha });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          await wsStore.recordInboxFile({ relPath: name, sha256: sha, status: "quarantined", error: msg });
          result.quarantined.push({ filename: name, error: msg });
          map.set(name, { ...prev, handledSha: sha });
        }
      }

      return result;
    } finally {
      this.inFlight.delete(workspace.id);
    }
  }
}

/**
 * Hint-only fs.watch wrapper (degrades gracefully on network shares / missing paths).
 * Debounces bursts into a single poll trigger.
 */
export function watchDirectoryHint(
  dir: string,
  onHint: () => void,
  debounceMs = 150
): () => void {
  let watcher: FSWatcher | null = null;
  let timer: NodeJS.Timeout | undefined;
  try {
    watcher = watch(dir, { persistent: false }, () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(onHint, debounceMs);
    });
    watcher.on("error", () => {
      // Polling remains source of truth.
    });
  } catch {
    // Directory may not exist yet or watch may be unsupported.
  }
  return () => {
    if (timer) clearTimeout(timer);
    watcher?.close();
  };
}
