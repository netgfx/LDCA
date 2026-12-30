import type { StoredTaskRecord, TaskEnvelope, WorkspaceRecord } from "@ldca/contracts";
import type { FactoryDatabase } from "@ldca/gateway";

export interface ClaimedWork {
  workspace: WorkspaceRecord;
  task: StoredTaskRecord;
}

export interface RecoveryReport {
  requeued: string[];
  deadLettered: string[];
}

/**
 * Two-step Weighted Fair Queueing (WFQ) scheduler + lease crash recovery.
 * - Step 1 picks the active workspace under max_concurrent with lowest `vtime`.
 * - Step 2 claims that workspace's best task by aged priority (0 highest, 9 lowest).
 * - When an idle workspace wakes, `vtime` clamps to `virtualClock` so it cannot burst-monopolize.
 */
export class WfqScheduler {
  private virtualClock = 0;

  constructor(private readonly db: FactoryDatabase) {
    const row = this.db.raw
      .prepare("SELECT MAX(vtime) AS max_v FROM workspaces")
      .get() as { max_v: number | null } | undefined;
    this.virtualClock = row?.max_v ?? 0;
  }

  claimNextFairTask(
    workerId: string,
    opts: {
      nowMs?: number;
      leaseDurationMs?: number;
      availableMemoryMb?: number;
    } = {}
  ): ClaimedWork | null {
    const nowMs = opts.nowMs ?? Date.now();
    const leaseMs = opts.leaseDurationMs ?? 60_000;
    const nowIso = new Date(nowMs).toISOString();

    this.db.raw.exec("BEGIN IMMEDIATE;");
    try {
      const candidates = this.db.raw
        .prepare(
          `SELECT w.*,
             (SELECT COUNT(*) FROM tasks t
              WHERE t.workspace_id = w.id
                AND t.state IN ('provisioning', 'running', 'verifying')) AS active_count
           FROM workspaces w
           WHERE w.status = 'active'
             AND (SELECT COUNT(*) FROM tasks t
                  WHERE t.workspace_id = w.id
                    AND t.state IN ('provisioning', 'running', 'verifying')) < w.max_concurrent
             AND EXISTS (SELECT 1 FROM tasks t
                         WHERE t.workspace_id = w.id
                           AND t.state = 'queued'
                           AND t.not_before_ms <= ?
                           AND t.cancel_requested_ms IS NULL)
           ORDER BY w.vtime ASC, w.id ASC`
        )
        .all(nowMs) as Array<Record<string, unknown>>;

      for (const wsRow of candidates) {
        const wsId = String(wsRow.id);
        const taskRow = this.db.raw
          .prepare(
            `SELECT * FROM tasks
             WHERE workspace_id = ? AND state = 'queued'
               AND not_before_ms <= ? AND cancel_requested_ms IS NULL
             ORDER BY priority - ((? - queued_ms) / 300000.0), queued_ms ASC, id ASC
             LIMIT 1`
          )
          .get(wsId, nowMs, nowMs) as Record<string, unknown> | undefined;
        if (!taskRow) continue;

        const env = JSON.parse(String(taskRow.envelope_json)) as TaskEnvelope;
        if (
          opts.availableMemoryMb !== undefined &&
          env.sandbox.memoryMb > opts.availableMemoryMb
        ) {
          continue;
        }

        const activeCount = Number(wsRow.active_count);
        const rawVtime = Number(wsRow.vtime);
        const weight = Math.max(1, Number(wsRow.weight));
        const baseVtime =
          activeCount === 0 ? Math.max(rawVtime, this.virtualClock) : rawVtime;
        this.virtualClock = baseVtime;
        const nextVtime = baseVtime + 1 / weight;

        this.db.raw
          .prepare("UPDATE workspaces SET vtime = ? WHERE id = ?")
          .run(nextVtime, wsId);

        const claimed = this.db.raw
          .prepare(
            `UPDATE tasks
             SET state = 'provisioning',
                 lease_owner = ?,
                 lease_epoch = lease_epoch + 1,
                 lease_expires_ms = ?,
                 attempts = attempts + 1,
                 updated_at = ?
             WHERE id = ? AND state = 'queued'
             RETURNING *`
          )
          .get(workerId, nowMs + leaseMs, nowIso, String(taskRow.id)) as
          | Record<string, unknown>
          | undefined;

        if (!claimed) continue;

        this.db.forWorkspace(wsId).appendEventSync(
          {
            ts: nowIso,
            taskId: String(claimed.id),
            source: "gateway",
            kind: "state",
            message: `Lease claimed by ${workerId} (epoch=${claimed.lease_epoch}, attempt=${claimed.attempts})`,
            data: {
              state: "provisioning",
              leaseEpoch: Number(claimed.lease_epoch),
              attempt: Number(claimed.attempts),
              vtime: nextVtime,
            },
          },
          { attempt: Number(claimed.attempts) }
        );

        this.db.raw.exec("COMMIT;");
        const workspace: WorkspaceRecord = {
          id: wsId,
          slug: String(wsRow.slug),
          inputDir: String(wsRow.input_dir),
          inputKey: String(wsRow.input_key),
          outputDir: String(wsRow.output_dir),
          workOutputDir: wsRow.work_output_dir ? String(wsRow.work_output_dir) : null,
          configPath: String(wsRow.config_path),
          activeConfigHash: wsRow.active_config_hash ? String(wsRow.active_config_hash) : null,
          approvedCapsJson: String(wsRow.approved_caps_json),
          status: String(wsRow.status) as WorkspaceRecord["status"],
          statusDetail: wsRow.status_detail ? String(wsRow.status_detail) : null,
          maxConcurrent: Number(wsRow.max_concurrent),
          weight,
          vtime: nextVtime,
        };
        const task: StoredTaskRecord = {
          id: String(claimed.id),
          workspaceId: wsId,
          configHash: String(claimed.config_hash),
          idempotencyKey: String(claimed.idempotency_key),
          state: String(claimed.state) as StoredTaskRecord["state"],
          envelope: JSON.parse(String(claimed.envelope_json)) as TaskEnvelope,
          priority: Number(claimed.priority),
          queuedMs: Number(claimed.queued_ms),
          notBeforeMs: Number(claimed.not_before_ms),
          attempts: Number(claimed.attempts),
          maxAttempts: Number(claimed.max_attempts),
          leaseOwner: claimed.lease_owner ? String(claimed.lease_owner) : null,
          leaseEpoch: Number(claimed.lease_epoch),
          leaseExpiresMs: claimed.lease_expires_ms !== null ? Number(claimed.lease_expires_ms) : null,
          cancelRequestedMs:
            claimed.cancel_requested_ms !== null ? Number(claimed.cancel_requested_ms) : null,
          failureClass: claimed.failure_class ? String(claimed.failure_class) : null,
          updatedAt: String(claimed.updated_at),
        };
        return { workspace, task };
      }

      this.db.raw.exec("COMMIT;");
      return null;
    } catch (err) {
      this.db.raw.exec("ROLLBACK;");
      throw err;
    }
  }

  /**
   * Recover orphaned expired leases while skipping runs currently owned by this process
   * (protects live runs across laptop sleep/wake).
   * Interrupted tasks that logged any `mcp_call` event are dead-lettered instead of retried.
   */
  recoverExpiredLeases(params: {
    nowMs?: number;
    ownedTaskIds?: Set<string>;
    requeueDelayMs?: number;
  }): RecoveryReport {
    const nowMs = params.nowMs ?? Date.now();
    const delayMs = params.requeueDelayMs ?? 5_000;
    const owned = params.ownedTaskIds ?? new Set<string>();
    const nowIso = new Date(nowMs).toISOString();
    const report: RecoveryReport = { requeued: [], deadLettered: [] };

    const expired = this.db.raw
      .prepare(
        `SELECT id, workspace_id, attempts, max_attempts, lease_epoch
         FROM tasks
         WHERE state IN ('provisioning', 'running', 'verifying')
           AND lease_expires_ms IS NOT NULL
           AND lease_expires_ms < ?`
      )
      .all(nowMs) as Array<{
      id: string;
      workspace_id: string;
      attempts: number;
      max_attempts: number;
      lease_epoch: number;
    }>;

    for (const row of expired) {
      if (owned.has(row.id)) continue;
      const hadSideEffects = Boolean(
        this.db.raw
          .prepare("SELECT 1 AS ok FROM events WHERE task_id = ? AND kind = 'mcp_call' LIMIT 1")
          .get(row.id)
      );
      const wsStore = this.db.forWorkspace(row.workspace_id);

      if (hadSideEffects) {
        wsStore.transitionTaskSync({
          taskId: row.id,
          leaseEpoch: row.lease_epoch,
          allowedFrom: ["provisioning", "running", "verifying"],
          toState: "dead_letter",
          failureClass: "interrupted_with_side_effects",
          message: "Expired lease dead-lettered (task had recorded MCP side effects)",
        });
        report.deadLettered.push(row.id);
      } else if (row.attempts < row.max_attempts) {
        wsStore.transitionTaskSync({
          taskId: row.id,
          leaseEpoch: row.lease_epoch,
          allowedFrom: ["provisioning", "running", "verifying"],
          toState: "queued",
          notBeforeMs: nowMs + delayMs,
          failureClass: "lease_expired",
          message: `Expired lease recovered and requeued (${nowIso})`,
        });
        report.requeued.push(row.id);
      } else {
        wsStore.transitionTaskSync({
          taskId: row.id,
          leaseEpoch: row.lease_epoch,
          allowedFrom: ["provisioning", "running", "verifying"],
          toState: "dead_letter",
          failureClass: "max_attempts_exceeded",
          message: "Expired lease dead-lettered (max attempts reached)",
        });
        report.deadLettered.push(row.id);
      }
    }

    return report;
  }

  /** Requeue a task interrupted by a runtime/Podman outage without consuming an attempt. */
  requeueWithoutAttemptPenalty(params: {
    workspaceId: string;
    taskId: string;
    leaseEpoch: number;
    delayMs: number;
    nowMs?: number;
    reason: string;
  }): boolean {
    const nowMs = params.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const res = this.db.raw
      .prepare(
        `UPDATE tasks
         SET state = 'queued',
             attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
             lease_owner = NULL,
             lease_expires_ms = NULL,
             not_before_ms = ?,
             failure_class = 'runtime_unavailable',
             updated_at = ?
         WHERE workspace_id = ? AND id = ? AND lease_epoch = ?
           AND state IN ('provisioning', 'running', 'verifying')`
      )
      .run(nowMs + params.delayMs, nowIso, params.workspaceId, params.taskId, params.leaseEpoch);
    if (Number(res.changes) === 0) return false;
    this.db.forWorkspace(params.workspaceId).appendEventSync({
      ts: nowIso,
      taskId: params.taskId,
      source: "runtime",
      kind: "info",
      message: `Runtime unavailable; requeued without consuming attempt: ${params.reason}`,
      data: { retryAtMs: nowMs + params.delayMs },
    });
    return true;
  }
}
