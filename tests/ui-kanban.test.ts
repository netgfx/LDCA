import assert from "node:assert/strict";
import test from "node:test";
import { TASK_STATES } from "../packages/contracts/src/index.js";
import type { TaskSummary } from "../packages/ui/src/api.js";
import {
  detectColumnTransitions,
  getTaskKanbanColumn,
  groupTasksByKanbanColumn,
  hasActiveTasks,
  KANBAN_COLUMNS,
} from "../packages/ui/src/kanban.js";

function makeTask(
  id: string,
  state: string,
  opts: { priority?: number; createdAt?: string; updatedAt?: string } = {}
): TaskSummary {
  const createdAt = opts.createdAt ?? "2026-12-30T10:00:00.000Z";
  return {
    id,
    workspaceId: "ws_1",
    workspaceSlug: "demo-app",
    state,
    priority: opts.priority ?? 5,
    updatedAt: opts.updatedAt ?? createdAt,
    envelope: {
      title: `Task ${id}`,
      agent: "claude-code",
      priority: opts.priority ?? 5,
      createdAt,
    },
  };
}

test("every canonical TASK_STATE maps to a valid Kanban column", () => {
  const validIds = new Set(KANBAN_COLUMNS.map((c) => c.id));
  const covered = new Set<string>();
  for (const col of KANBAN_COLUMNS) {
    for (const st of col.states) {
      assert.equal(getTaskKanbanColumn(st), col.id);
      covered.add(st);
    }
  }
  for (const state of TASK_STATES) {
    assert.ok(covered.has(state), `State "${state}" is missing from KANBAN_COLUMNS`);
    assert.ok(validIds.has(getTaskKanbanColumn(state)));
  }
});

test("groupTasksByKanbanColumn orders each column appropriately", () => {
  const grouped = groupTasksByKanbanColumn([
    makeTask("q_low", "queued", { priority: 7, createdAt: "2026-12-30T09:00:00Z" }),
    makeTask("q_high_new", "queued", { priority: 1, createdAt: "2026-12-30T10:00:00Z" }),
    makeTask("q_high_old", "received", { priority: 1, createdAt: "2026-12-30T08:00:00Z" }),
    makeTask("ip_prov", "provisioning", { priority: 0 }),
    makeTask("ip_run", "running", { priority: 5 }),
    makeTask("ip_ver", "verifying", { priority: 9 }),
    makeTask("done_old", "completed", { updatedAt: "2026-12-30T08:00:00Z" }),
    makeTask("done_new", "completed", { updatedAt: "2026-12-30T11:00:00Z" }),
    makeTask("stop_fail", "failed", { updatedAt: "2026-12-30T10:30:00Z" }),
    makeTask("stop_cancel", "cancelled", { updatedAt: "2026-12-30T11:15:00Z" }),
    makeTask("wait_old", "waiting_for_response", { updatedAt: "2026-12-30T09:00:00Z" }),
    makeTask("wait_new", "waiting_for_response", { updatedAt: "2026-12-30T11:30:00Z" }),
    makeTask("rev_1", "awaiting_review", { updatedAt: "2026-12-30T09:45:00Z" }),
  ]);

  assert.deepEqual(
    grouped.pending.map((t) => t.id),
    ["q_high_old", "q_high_new", "q_low"]
  );
  assert.deepEqual(
    grouped.in_progress.map((t) => t.id),
    ["ip_ver", "ip_run", "ip_prov"]
  );
  assert.deepEqual(
    grouped.waiting_for_response.map((t) => t.id),
    ["wait_new", "wait_old"]
  );
  assert.deepEqual(
    grouped.awaiting_review.map((t) => t.id),
    ["rev_1"]
  );
  assert.deepEqual(
    grouped.completed.map((t) => t.id),
    ["done_new", "done_old"]
  );
  assert.deepEqual(
    grouped.stopped.map((t) => t.id),
    ["stop_cancel", "stop_fail"]
  );
});

test("hasActiveTasks and detectColumnTransitions track live movement accurately", () => {
  assert.equal(hasActiveTasks([makeTask("t1", "completed"), makeTask("t2", "awaiting_review")]), false);
  assert.equal(hasActiveTasks([makeTask("t1", "completed"), makeTask("t2", "failed")]), false);
  assert.equal(hasActiveTasks([makeTask("t1", "queued")]), true);
  assert.equal(hasActiveTasks([makeTask("t1", "running")]), true);
  assert.equal(hasActiveTasks([makeTask("t1", "verifying")]), true);

  // Initial load produces no moved highlights
  const snap1 = detectColumnTransitions(new Map(), [
    makeTask("t1", "queued"),
    makeTask("t2", "provisioning"),
  ]);
  assert.equal(snap1.movedIds.size, 0);

  // Intra-column transition (provisioning -> running) does not flag as moved across columns;
  // cross-column transition (queued -> running) DOES flag.
  const snap2 = detectColumnTransitions(snap1.next, [
    makeTask("t1", "running"),
    makeTask("t2", "running"),
    makeTask("t3", "queued"),
  ]);
  assert.deepEqual([...snap2.movedIds], ["t1"]);

  // Running -> completed flags t1
  const snap3 = detectColumnTransitions(snap2.next, [
    makeTask("t1", "completed"),
    makeTask("t2", "failed"),
    makeTask("t3", "queued"),
  ]);
  assert.deepEqual([...snap3.movedIds].sort(), ["t1", "t2"]);
});
