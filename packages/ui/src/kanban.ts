import type { TaskSummary } from "./api.js";

export type KanbanColumnId =
  | "pending"
  | "in_progress"
  | "waiting_for_response"
  | "awaiting_review"
  | "completed"
  | "stopped";

export interface KanbanColumnDef {
  id: KanbanColumnId;
  label: string;
  states: readonly string[];
  accentHex: string;
  pillClass: string;
  emptyText: string;
}

export const KANBAN_COLUMNS: readonly KanbanColumnDef[] = [
  {
    id: "pending",
    label: "Pending",
    states: ["received", "queued"],
    accentHex: "#8f5300",
    pillClass: "pill pill-warn",
    emptyText: "No queued tasks",
  },
  {
    id: "in_progress",
    label: "In Progress",
    states: ["provisioning", "running", "verifying"],
    accentHex: "#0f5c99",
    pillClass: "pill pill-signal",
    emptyText: "Nothing running",
  },
  {
    id: "waiting_for_response",
    label: "Waiting for Response",
    states: ["waiting_for_response"],
    accentHex: "#4c2889",
    pillClass: "pill pill-think",
    emptyText: "No open questions",
  },
  {
    id: "awaiting_review",
    label: "Awaiting Review",
    states: ["awaiting_review"],
    accentHex: "#c45112",
    pillClass: "pill pill-warn",
    emptyText: "None awaiting review",
  },
  {
    id: "completed",
    label: "Completed",
    states: ["completed"],
    accentHex: "#166b4f",
    pillClass: "pill pill-ok",
    emptyText: "No completed runs",
  },
  {
    id: "stopped",
    label: "Failed / Stopped",
    states: ["failed", "dead_letter", "cancelled", "ignored"],
    accentHex: "#a4262c",
    pillClass: "pill pill-err",
    emptyText: "No failures or stops",
  },
];

const STATE_TO_COLUMN: Record<string, KanbanColumnId> = {
  received: "pending",
  queued: "pending",
  provisioning: "in_progress",
  running: "in_progress",
  verifying: "in_progress",
  waiting_for_response: "waiting_for_response",
  awaiting_review: "awaiting_review",
  completed: "completed",
  failed: "stopped",
  dead_letter: "stopped",
  cancelled: "stopped",
  ignored: "stopped",
};

const ACTIVE_STATES = new Set(["received", "queued", "provisioning", "running", "verifying"]);
const IN_FLIGHT_STATES = new Set(["provisioning", "running", "verifying"]);
const IN_PROGRESS_STAGE_ORDER: Record<string, number> = {
  verifying: 0,
  running: 1,
  provisioning: 2,
};

export function getTaskKanbanColumn(state: string): KanbanColumnId {
  return STATE_TO_COLUMN[state] ?? "pending";
}

export function isActiveTaskState(state: string): boolean {
  return ACTIVE_STATES.has(state);
}

export function isInFlightTaskState(state: string): boolean {
  return IN_FLIGHT_STATES.has(state);
}

export function hasActiveTasks(tasks: readonly TaskSummary[]): boolean {
  return tasks.some((t) => ACTIVE_STATES.has(t.state));
}

function taskPriority(task: TaskSummary): number {
  return task.priority ?? task.envelope?.priority ?? 5;
}

function taskUpdatedTs(task: TaskSummary): string {
  return task.updatedAt || task.envelope?.createdAt || "";
}

function taskCreatedTs(task: TaskSummary): string {
  return task.envelope?.createdAt || task.updatedAt || "";
}

export function groupTasksByKanbanColumn(
  tasks: readonly TaskSummary[]
): Record<KanbanColumnId, TaskSummary[]> {
  const groups: Record<KanbanColumnId, TaskSummary[]> = {
    pending: [],
    in_progress: [],
    waiting_for_response: [],
    awaiting_review: [],
    completed: [],
    stopped: [],
  };

  for (const task of tasks) {
    groups[getTaskKanbanColumn(task.state)].push(task);
  }

  // Pending: highest priority first, then oldest created first (next up at top).
  groups.pending.sort((a, b) => {
    const pDiff = taskPriority(a) - taskPriority(b);
    if (pDiff !== 0) return pDiff;
    return taskCreatedTs(a).localeCompare(taskCreatedTs(b));
  });

  // In Progress: furthest stage first, then highest priority, then most recently updated.
  groups.in_progress.sort((a, b) => {
    const sDiff =
      (IN_PROGRESS_STAGE_ORDER[a.state] ?? 9) - (IN_PROGRESS_STAGE_ORDER[b.state] ?? 9);
    if (sDiff !== 0) return sDiff;
    const pDiff = taskPriority(a) - taskPriority(b);
    if (pDiff !== 0) return pDiff;
    return taskUpdatedTs(b).localeCompare(taskUpdatedTs(a));
  });

  // Terminal / waiting / review columns: newest transition first so arriving tasks sit at the top.
  for (const colId of ["waiting_for_response", "awaiting_review", "completed", "stopped"] as const) {
    groups[colId].sort((a, b) => taskUpdatedTs(b).localeCompare(taskUpdatedTs(a)));
  }

  return groups;
}

export function detectColumnTransitions(
  prev: ReadonlyMap<string, KanbanColumnId>,
  tasks: readonly TaskSummary[]
): { next: Map<string, KanbanColumnId>; movedIds: Set<string> } {
  const next = new Map<string, KanbanColumnId>();
  const movedIds = new Set<string>();

  for (const task of tasks) {
    const col = getTaskKanbanColumn(task.state);
    next.set(task.id, col);
    const prevCol = prev.get(task.id);
    if (prevCol !== undefined && prevCol !== col) {
      movedIds.add(task.id);
    }
  }

  return { next, movedIds };
}
