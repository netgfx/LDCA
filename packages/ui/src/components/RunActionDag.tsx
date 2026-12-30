import { useEffect, useMemo, useRef, useState } from "react";
import { Activity, Pause, Play, RotateCcw } from "lucide-react";
import {
  buildActionDagLayout,
  type DagNodeStatus,
  type RunEventItem,
} from "../action-dag";
import type { AgentActivityFeed, AgentActivityItem } from "../agent-activity";

interface RunActionDagProps {
  events: RunEventItem[];
  runState: string;
  liveActivity?: AgentActivityFeed | null;
}

type ActivityFilter = "all" | "thinking" | "actions" | "results" | "errors";

function activityPillStyle(item: AgentActivityItem): string {
  if (item.isError || item.kind === "error") return "pill pill-err";
  switch (item.kind) {
    case "thinking":
      return "pill bg-[#efeafd] text-[#4c2889] border-[#c8b6f2]";
    case "assistant":
      return "pill pill-signal";
    case "tool_use":
      return "pill bg-[#edf4fb] text-[#0f5c99] border-[#b2d1ea]";
    case "tool_result":
      return "pill pill-ok";
    case "result":
      return "pill pill-ok";
    case "init":
      return "pill pill-muted";
    default:
      return "pill pill-muted";
  }
}

function matchesFilter(item: AgentActivityItem, filter: ActivityFilter): boolean {
  if (filter === "all") return true;
  if (filter === "thinking") return item.kind === "thinking" || item.kind === "assistant";
  if (filter === "actions") return item.kind === "tool_use";
  if (filter === "results") return item.kind === "tool_result" || item.kind === "result";
  if (filter === "errors") return item.kind === "error" || Boolean(item.isError);
  return true;
}

function statusStroke(st: DagNodeStatus): string {
  switch (st) {
    case "done":
      return "#166b4f";
    case "active":
      return "#0f5c99";
    case "warn":
      return "#8f5300";
    case "error":
      return "#a4262c";
    default:
      return "#9fb0c2";
  }
}

function statusFill(st: DagNodeStatus): string {
  switch (st) {
    case "done":
      return "#f6fcf9";
    case "active":
      return "#e9f2f9";
    case "warn":
      return "#fdf5e4";
    case "error":
      return "#fdeeee";
    default:
      return "#ffffff";
  }
}

export function RunActionDag({ events, runState, liveActivity }: RunActionDagProps) {
  const [replayCount, setReplayCount] = useState<number | null>(null);
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const [showLivePanel, setShowLivePanel] = useState<boolean>(false);
  const [activityFilter, setActivityFilter] = useState<ActivityFilter>("all");
  const [autoFollow, setAutoFollow] = useState<boolean>(true);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const activityScrollRef = useRef<HTMLDivElement | null>(null);
  const userToggledRef = useRef<boolean>(false);

  // Stop replay if the user switches to a different run (event list shrinks/resets).
  useEffect(() => {
    if (replayCount !== null && replayCount > events.length) {
      setReplayCount(null);
    }
  }, [events.length, replayCount]);

  // Reset manual selection only when the first event changes (new run selected).
  const firstEventKey = `${events[0]?.ts ?? ""}|${events[0]?.message ?? ""}`;
  useEffect(() => {
    userToggledRef.current = false;
    setSelectedIndex(null);
    setShowLivePanel(["provisioning", "running", "verifying"].includes(runState));
  }, [firstEventKey]);

  // Auto-open the live activity panel when a task transitions into running (unless user picked a node).
  useEffect(() => {
    if (!userToggledRef.current && runState === "running") {
      setShowLivePanel(true);
    }
  }, [runState]);

  useEffect(() => {
    if (replayCount === null) return;
    if (replayCount >= events.length) {
      setReplayCount(null);
      return;
    }
    const timer = window.setTimeout(() => {
      setReplayCount((c) => (c === null ? null : Math.min(events.length, c + 1)));
      setSelectedIndex(replayCount);
      setShowLivePanel(false);
    }, 550);
    return () => window.clearTimeout(timer);
  }, [events.length, replayCount]);

  const layout = useMemo(
    () => buildActionDagLayout(events, runState, replayCount ?? undefined),
    [events, runState, replayCount]
  );

  const hasTailNode = layout.nodes.some((n) => n.eventIndex === null);
  // Default selection to the latest real event when not viewing the live activity panel.
  const activeEventIdx = showLivePanel
    ? null
    : selectedIndex !== null && selectedIndex < events.length
      ? selectedIndex
      : events.length > 0
        ? events.length - 1
        : null;
  const selectedNode =
    activeEventIdx !== null
      ? layout.nodes.find((n) => n.eventIndex === activeEventIdx) ?? null
      : null;
  const selectedEvent = activeEventIdx !== null ? events[activeEventIdx] ?? null : null;

  const activityItems = liveActivity?.items ?? [];
  const filteredActivity = useMemo(
    () => activityItems.filter((item) => matchesFilter(item, activityFilter)),
    [activityItems, activityFilter]
  );

  // Keep the latest live/replayed node scrolled into view horizontally.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (replayCount !== null || ["queued", "provisioning", "running", "verifying"].includes(runState)) {
      el.scrollTo({ left: el.scrollWidth, behavior: "smooth" });
    }
  }, [layout.width, replayCount, runState]);

  // Keep the live activity stream pinned to the bottom when auto-follow is enabled.
  useEffect(() => {
    if (!showLivePanel || !autoFollow) return;
    const el = activityScrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [filteredActivity.length, liveActivity?.bytes, showLivePanel, autoFollow]);

  const byKey = useMemo(
    () => new Map(layout.nodes.map((n) => [n.key, n])),
    [layout.nodes]
  );

  if (events.length === 0) {
    return (
      <div className="border border-[#d0d9e2] bg-[#f6f8fa] px-4 py-8 text-center text-xs text-[#4e5e70]">
        No action events recorded yet for this run.
      </div>
    );
  }

  return (
    <div className="space-y-3 text-xs">
      {/* Compact toolbar & legend */}
      <div className="flex flex-wrap items-center justify-between gap-2 border border-[#d0d9e2] bg-[#f6f8fa] px-3 py-2">
        <div className="flex flex-wrap items-center gap-3 font-mono-tech text-[11px] text-[#4e5e70]">
          <span>
            <strong className="text-[#17212b]">{layout.stats.totalEvents}</strong>/{events.length} actions
          </span>
          {layout.stats.upperBranches > 0 && (
            <span>
              <strong className="text-[#0f5c99]">{layout.stats.upperBranches}</strong> egress/MCP
            </span>
          )}
          {layout.stats.blockedOrFailed > 0 && (
            <span>
              <strong className="text-[#a4262c]">{layout.stats.blockedOrFailed}</strong> blocked/error
            </span>
          )}
          <span>
            elapsed <strong className="text-[#17212b]">{layout.stats.elapsedSec.toFixed(1)}s</strong>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <div className="hidden sm:flex items-center gap-2.5 text-[11px] text-[#4e5e70]">
            <span className="inline-flex items-center gap-1">
              <span className="inline-block h-2 w-2 rounded-full bg-[#166b4f]" /> done
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="inline-block h-2 w-2 rounded-full bg-[#0f5c99]" /> active
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="inline-block h-2 w-2 rounded-full bg-[#8f5300]" /> blocked/wait
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="inline-block h-2 w-2 rounded-full bg-[#a4262c]" /> error
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            {(hasTailNode || activityItems.length > 0) && (
              <button
                type="button"
                className={`btn px-2 py-1 text-[11px] ${showLivePanel ? "btn-primary" : ""}`}
                onClick={() => {
                  userToggledRef.current = true;
                  setShowLivePanel((v) => !v);
                }}
                title="Show live thinking, assistant notes, tool calls, and results underneath"
              >
                <Activity size={11} /> Agent Activity{activityItems.length > 0 ? ` (${liveActivity?.totalItems ?? activityItems.length})` : ""}
              </button>
            )}
            {replayCount !== null ? (
              <button
                type="button"
                className="btn px-2 py-1 text-[11px]"
                onClick={() => setReplayCount(null)}
              >
                <Pause size={11} /> Pause
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-primary px-2 py-1 text-[11px]"
                onClick={() => {
                  setReplayCount(1);
                  setSelectedIndex(0);
                }}
              >
                <Play size={11} /> Replay
              </button>
            )}
            {replayCount !== null && (
              <button
                type="button"
                className="btn px-2 py-1 text-[11px]"
                onClick={() => {
                  setReplayCount(null);
                  setSelectedIndex(events.length - 1);
                }}
              >
                <RotateCcw size={11} /> Show All
              </button>
            )}
          </div>
        </div>
      </div>

      {/* DAG Canvas */}
      <div
        ref={scrollRef}
        className="dag-grid-bg overflow-x-auto border border-[#d0d9e2] bg-white p-3"
      >
        <svg
          width={layout.width}
          height={layout.height}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          className="block h-auto min-w-[600px]"
          role="img"
          aria-label="Action DAG execution graph"
        >
          {/* Subtle lane guide labels */}
          {layout.nodes.some((n) => n.lane === "upper") && (
            <text x={8} y={16} fontSize={12} fill="#4e5e70" fontFamily="var(--font-mono)">
              egress / mcp
            </text>
          )}
          {layout.nodes.some((n) => n.lane === "lower") && (
            <text x={8} y={layout.height - 6} fontSize={12} fill="#8f5300" fontFamily="var(--font-mono)">
              blocked / errors
            </text>
          )}

          {/* Smooth cubic Bezier edges */}
          {layout.edges.map((edge) => {
            const from = byKey.get(edge.from);
            const to = byKey.get(edge.to);
            if (!from || !to) return null;
            const x1 = from.x + from.w;
            const y1 = from.y + from.h / 2;
            const x2 = to.x;
            const y2 = to.y + to.h / 2;
            const midX = (x1 + x2) / 2;
            const d =
              from.lane === to.lane
                ? `M ${x1} ${y1} L ${x2} ${y2}`
                : `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`;
            const stroke = statusStroke(edge.status);
            const isActive = edge.status === "active";
            return (
              <path
                key={edge.id}
                d={d}
                fill="none"
                stroke={stroke}
                strokeWidth={isActive ? 2.4 : 1.8}
                className={isActive ? "dag-edge-active" : undefined}
              />
            );
          })}

          {/* Pill action nodes */}
          {layout.nodes.map((node) => {
            const stroke = statusStroke(node.status);
            const fill = statusFill(node.status);
            const isTail = node.eventIndex === null;
            const isSelected = isTail
              ? showLivePanel
              : !showLivePanel && node.eventIndex === activeEventIdx;
            return (
              <g
                key={node.key}
                transform={`translate(${node.x}, ${node.y})`}
                className="cursor-pointer focus:outline-none"
                tabIndex={0}
                role="button"
                aria-label={isTail ? `${node.label} — click to open live agent activity` : `${node.label} (${node.sublabel})`}
                onClick={() => {
                  userToggledRef.current = true;
                  if (isTail) {
                    setShowLivePanel(true);
                  } else {
                    setShowLivePanel(false);
                    setSelectedIndex(node.eventIndex);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    userToggledRef.current = true;
                    if (isTail) {
                      setShowLivePanel(true);
                    } else {
                      setShowLivePanel(false);
                      setSelectedIndex(node.eventIndex);
                    }
                  }
                }}
              >
                <rect
                  x={0}
                  y={0}
                  width={node.w}
                  height={node.h}
                  rx={22}
                  fill={fill}
                  stroke={isSelected ? "#17212b" : stroke}
                  strokeWidth={isSelected ? 2.4 : node.status === "active" ? 2 : 1.4}
                  strokeDasharray={node.eventIndex === null ? "4 3" : undefined}
                />
                {node.status === "active" && (
                  <circle cx={17} cy={node.h / 2} r={5} fill={stroke} className="dag-pulse-ring" />
                )}
                <circle cx={17} cy={node.h / 2} r={4.5} fill={stroke} />
                <text
                  x={30}
                  y={19}
                  fontSize={12}
                  fontWeight={600}
                  fill="#17212b"
                  fontFamily="var(--font-sans)"
                >
                  {node.label}
                </text>
                <text
                  x={30}
                  y={35}
                  fontSize={12}
                  fill="#4e5e70"
                  fontFamily="var(--font-mono)"
                >
                  {node.sublabel}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      {/* Live Agent Activity Panel (when clicking "Agent working…" tail node or Agent Activity button) */}
      {showLivePanel && (
        <div className="border border-[#b2d1ea] bg-[#f4f8fc] p-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#d0d9e2] pb-2">
            <div className="flex flex-wrap items-center gap-2 font-mono-tech text-[11px]">
              <span
                className={`inline-block h-2 w-2 rounded-full ${
                  liveActivity?.isLive || ["provisioning", "running", "verifying"].includes(runState)
                    ? "bg-[#0f5c99] animate-pulse"
                    : "bg-[#166b4f]"
                }`}
              />
              <span className="font-semibold text-[#17212b]">
                {liveActivity?.isLive
                  ? "Live Agent Activity"
                  : liveActivity?.source === "logs.txt"
                    ? "Recorded Agent Activity"
                    : "Live Agent Activity"}
              </span>
              {liveActivity?.source && (
                <span className="pill pill-muted">{liveActivity.source}</span>
              )}
              <span className="text-[#4e5e70]">
                {filteredActivity.length}
                {liveActivity && liveActivity.totalItems > activityItems.length
                  ? ` of ${liveActivity.totalItems} (last ${activityItems.length})`
                  : ""}{" "}
                items
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  ["all", "All"],
                  ["thinking", "Thinking"],
                  ["actions", "Tools"],
                  ["results", "Results"],
                  ["errors", "Errors"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setActivityFilter(id)}
                  className={`px-2 py-0.5 text-[10px] font-medium border cursor-pointer ${
                    activityFilter === id
                      ? "border-[#0f5c99] bg-[#e9f2f9] text-[#0f5c99]"
                      : "border-[#cfd8e3] bg-white text-[#4e5e70] hover:bg-[#f6f8fa]"
                  }`}
                >
                  {label}
                </button>
              ))}
              <label className="ml-1 inline-flex items-center gap-1 text-[10px] text-[#4e5e70] cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoFollow}
                  onChange={(e) => setAutoFollow(e.target.checked)}
                />
                Auto-scroll
              </label>
            </div>
          </div>

          <div
            ref={activityScrollRef}
            className="max-h-[380px] overflow-y-auto space-y-1.5 pr-1"
          >
            {filteredActivity.length === 0 ? (
              <div className="border border-[#d0d9e2] bg-white px-3 py-6 text-center text-[11px] text-[#4e5e70]">
                {activityItems.length === 0
                  ? ["queued", "provisioning", "running", "verifying"].includes(runState)
                    ? "Waiting for agent stdout / thinking output… (auto-refreshes every 2s)"
                    : "No parsed agent activity found in live.log or logs.txt for this run."
                  : "No items match the selected filter."}
              </div>
            ) : (
              filteredActivity.map((item) => (
                <div
                  key={item.id}
                  className={`border bg-white px-2.5 py-2 text-[11px] ${
                    item.isError || item.kind === "error"
                      ? "border-[#e2b0b3]"
                      : item.kind === "result"
                        ? "border-[#b4dccb]"
                        : "border-[#d0d9e2]"
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className={activityPillStyle(item)}>{item.label}</span>
                    {item.ts && (
                      <span className="font-mono-tech text-[10px] text-[#6d7c8d]">
                        {item.ts.replace("T", " ").slice(11, 19)}
                      </span>
                    )}
                    <span className="text-[#17212b] break-words min-w-0 flex-1">
                      {item.summary}
                    </span>
                  </div>
                  {item.detail && (
                    <details className="mt-1.5">
                      <summary className="cursor-pointer text-[10px] text-[#0f5c99] hover:underline select-none">
                        Show details
                      </summary>
                      <pre className="font-mono-tech mt-1 m-0 max-h-48 overflow-auto whitespace-pre-wrap break-words border border-[#d0d9e2] bg-[#17212b] p-2 text-[10px] leading-relaxed text-[#e6edf3]">
                        {item.detail}
                      </pre>
                    </details>
                  )}
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* Selected Action Inspector */}
      {!showLivePanel && selectedEvent && (
        <div className="border border-[#d0d9e2] bg-[#f6f8fa] p-3 space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#e4eaf0] pb-1.5">
            <div className="flex flex-wrap items-center gap-2 font-mono-tech text-[11px]">
              <span className="font-semibold text-[#17212b]">
                Action #{(activeEventIdx ?? 0) + 1}
              </span>
              <span className="pill pill-muted">{selectedEvent.source}</span>
              <span className="pill pill-signal">{selectedEvent.kind}</span>
              <span className="text-[#4e5e70]">
                {selectedEvent.ts.replace("T", " ").slice(0, 19)}
              </span>
              {selectedNode && (
                <span className="text-[#4e5e70]">({selectedNode.deltaLabel})</span>
              )}
            </div>
            <span className="text-[11px] text-[#4e5e70]">Click any node above to inspect</span>
          </div>
          <div className="text-[#17212b] leading-relaxed">{selectedEvent.message}</div>
          {selectedEvent.data && Object.keys(selectedEvent.data).length > 0 && (
            <pre className="font-mono-tech m-0 max-h-40 overflow-auto border border-[#d0d9e2] bg-[#17212b] p-2.5 text-[11px] text-[#e6edf3]">
              {JSON.stringify(selectedEvent.data, null, 2)}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
