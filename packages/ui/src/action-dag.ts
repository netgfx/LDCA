export interface RunEventItem {
  ts: string;
  source: string;
  kind: string;
  message: string;
  data?: Record<string, unknown>;
}

export type DagLane = "upper" | "spine" | "lower";
export type DagNodeStatus = "done" | "active" | "warn" | "error" | "pending";

export interface DagNode {
  key: string;
  eventIndex: number | null; // null for synthetic live-status tail node
  event: RunEventItem | null;
  lane: DagLane;
  col: number;
  x: number;
  y: number;
  w: number;
  h: number;
  label: string;
  sublabel: string;
  deltaLabel: string;
  status: DagNodeStatus;
}

export interface DagEdge {
  id: string;
  from: string;
  to: string;
  status: DagNodeStatus;
  kind: "spine" | "branch" | "converge";
}

export interface ActionDagLayout {
  nodes: DagNode[];
  edges: DagEdge[];
  width: number;
  height: number;
  stats: {
    totalEvents: number;
    upperBranches: number;
    blockedOrFailed: number;
    elapsedSec: number;
  };
}

const NODE_H = 44;
const NODE_W = 164;
const COL_STEP = 192;
const PAD_X = 20;
const LANE_Y: Record<DagLane, number> = {
  upper: 24,
  spine: 106,
  lower: 188,
};

function shortText(raw: string, maxLen: number): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

export function deriveShortLabel(ev: RunEventItem): string {
  const msg = ev.message.trim();
  if (/^Enqueued task/i.test(msg)) return "Enqueued task";
  if (/^Lease claimed/i.test(msg)) return "Lease claimed";
  if (/^Launching\s+/i.test(msg)) return "Launch container";
  if (/fetched context/i.test(msg)) return "Fetch context";
  if (/Cloned repository/i.test(msg)) return "Clone repo bundle";
  if (/^Generating\s+/i.test(msg)) return shortText(msg, 22);
  if (/^Uploaded\s+/i.test(msg)) return shortText(msg, 22);
  if (/exited with code 0/i.test(msg)) return "Agent exited (0)";
  if (/exited with code (\d+)/i.test(msg)) {
    const m = msg.match(/exited with code (\d+)/i);
    return `Agent exited (${m?.[1] ?? "?"})`;
  }
  if (/^Verifier/i.test(msg)) return shortText(msg, 22);
  if (ev.kind === "egress_allow") return shortText(msg.replace(/^CONNECT\s+/i, "Allow "), 22);
  if (ev.kind === "egress_block") return shortText(msg.replace(/^CONNECT\s+/i, "Block "), 22);
  if (ev.kind === "mcp_call") return shortText(msg, 22);
  return shortText(msg, 21);
}

function classifyLane(ev: RunEventItem): DagLane {
  if (ev.kind === "egress_allow" || ev.kind === "mcp_call") return "upper";
  if (ev.kind === "egress_block" || ev.kind === "verify_fail") return "lower";
  if (ev.kind === "error") return "lower";
  return "spine";
}

function classifyStatus(ev: RunEventItem, isLast: boolean, runState: string): DagNodeStatus {
  if (ev.kind === "error" || ev.kind === "verify_fail") return "error";
  if (ev.kind === "egress_block") return "warn";
  if (ev.kind === "exit" && typeof ev.data?.exitCode === "number" && ev.data.exitCode !== 0) {
    return "error";
  }
  if (isLast && ["queued", "provisioning", "running", "verifying"].includes(runState)) {
    return "active";
  }
  return "done";
}

function formatDeltaMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  return sec < 10 ? `+${sec.toFixed(1)}s` : `+${Math.round(sec)}s`;
}

/**
 * Deterministic branching Action DAG layout for arbitrary LDCA event streams.
 * - Main lifecycle/agent/verifier actions flow horizontally across the center spine.
 * - Allowed egress and MCP calls branch upward and converge back at the next spine action.
 * - Blocked egress, verification failures, and errors branch downward and terminate visually.
 */
export function buildActionDagLayout(
  events: RunEventItem[],
  runState: string,
  visibleCount?: number
): ActionDagLayout {
  const limit =
    visibleCount === undefined
      ? events.length
      : Math.max(0, Math.min(events.length, Math.floor(visibleCount)));
  const sliced = events.slice(0, limit);

  const nodes: DagNode[] = [];
  const edges: DagEdge[] = [];
  const byKey = new Map<string, DagNode>();

  let nextCol = 0;
  let lastSpineKey: string | null = null;
  let lastSpineCol = -1;
  let upperColCursor = 0;
  let lowerColCursor = 0;
  let pendingUpperConvergeKeys: string[] = [];
  let upperBranches = 0;
  let blockedOrFailed = 0;
  let firstTsMs: number | null = null;
  let lastTsMs: number | null = null;

  sliced.forEach((ev, idx) => {
    const tsMs = Date.parse(ev.ts);
    const prevMs = lastTsMs;
    if (Number.isFinite(tsMs)) {
      if (firstTsMs === null) firstTsMs = tsMs;
      lastTsMs = tsMs;
    }
    const deltaLabel =
      idx === 0 || prevMs === null || !Number.isFinite(tsMs)
        ? "start"
        : formatDeltaMs(tsMs - prevMs);

    const lane = classifyLane(ev);
    const isLast = idx === sliced.length - 1;
    const status = classifyStatus(ev, isLast, runState);
    if (lane === "upper") upperBranches++;
    if (lane === "lower") blockedOrFailed++;

    let col: number;
    if (lane === "spine") {
      col = Math.max(nextCol, upperColCursor, lowerColCursor);
      nextCol = col + 1;
    } else if (lane === "upper") {
      col = Math.max(lastSpineCol + 1, upperColCursor);
      upperColCursor = col + 1;
    } else {
      col = Math.max(lastSpineCol + 1, lowerColCursor);
      lowerColCursor = col + 1;
    }

    const key = `ev-${idx}`;
    const node: DagNode = {
      key,
      eventIndex: idx,
      event: ev,
      lane,
      col,
      x: PAD_X + col * COL_STEP,
      y: LANE_Y[lane],
      w: NODE_W,
      h: NODE_H,
      label: deriveShortLabel(ev),
      sublabel: `${ev.source} · ${deltaLabel}`,
      deltaLabel,
      status,
    };
    nodes.push(node);
    byKey.set(key, node);

    if (lane === "spine") {
      if (lastSpineKey) {
        edges.push({
          id: `${lastSpineKey}->${key}`,
          from: lastSpineKey,
          to: key,
          status: status === "error" ? "error" : "done",
          kind: "spine",
        });
      }
      for (const upKey of pendingUpperConvergeKeys) {
        edges.push({
          id: `${upKey}->${key}`,
          from: upKey,
          to: key,
          status: status === "error" ? "warn" : "done",
          kind: "converge",
        });
      }
      pendingUpperConvergeKeys = [];
      lastSpineKey = key;
      lastSpineCol = col;
    } else if (lane === "upper") {
      if (lastSpineKey) {
        edges.push({
          id: `${lastSpineKey}->${key}`,
          from: lastSpineKey,
          to: key,
          status,
          kind: "branch",
        });
      }
      pendingUpperConvergeKeys.push(key);
    } else {
      if (lastSpineKey) {
        edges.push({
          id: `${lastSpineKey}->${key}`,
          from: lastSpineKey,
          to: key,
          status,
          kind: "branch",
        });
      }
    }
  });

  // Append a live tail indicator when inspecting the full event stream of an active or awaiting_review run.
  const showFull = visibleCount === undefined || visibleCount >= events.length;
  const tailLabel =
    runState === "queued"
      ? "Waiting in queue"
      : runState === "provisioning"
        ? "Provisioning…"
        : runState === "running"
          ? "Agent working…"
          : runState === "verifying"
            ? "Verifying…"
            : runState === "awaiting_review"
              ? "Awaiting review"
              : null;

  if (showFull && tailLabel) {
    const col = Math.max(nextCol, upperColCursor, lowerColCursor);
    const tailKey = "tail-live";
    const tailStatus: DagNodeStatus = runState === "awaiting_review" ? "warn" : "active";
    nodes.push({
      key: tailKey,
      eventIndex: null,
      event: null,
      lane: "spine",
      col,
      x: PAD_X + col * COL_STEP,
      y: LANE_Y.spine,
      w: NODE_W,
      h: NODE_H,
      label: tailLabel,
      sublabel: runState,
      deltaLabel: "live",
      status: tailStatus,
    });
    if (lastSpineKey) {
      edges.push({
        id: `${lastSpineKey}->${tailKey}`,
        from: lastSpineKey,
        to: tailKey,
        status: tailStatus,
        kind: "spine",
      });
    }
    for (const upKey of pendingUpperConvergeKeys) {
      edges.push({
        id: `${upKey}->${tailKey}`,
        from: upKey,
        to: tailKey,
        status: tailStatus,
        kind: "converge",
      });
    }
  }

  const maxCol = nodes.reduce((m, n) => Math.max(m, n.col), 0);
  const width = Math.max(640, PAD_X * 2 + maxCol * COL_STEP + NODE_W);
  const hasLower = nodes.some((n) => n.lane === "lower");
  const height = hasLower ? 256 : 186;
  const elapsedSec =
    firstTsMs !== null && lastTsMs !== null && lastTsMs >= firstTsMs
      ? (lastTsMs - firstTsMs) / 1000
      : 0;

  return {
    nodes,
    edges,
    width,
    height,
    stats: {
      totalEvents: sliced.length,
      upperBranches,
      blockedOrFailed,
      elapsedSec,
    },
  };
}
