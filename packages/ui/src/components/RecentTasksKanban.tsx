import { useEffect, useMemo, useRef, useState } from "react";
import type { TaskSummary } from "../api";
import {
  detectColumnTransitions,
  groupTasksByKanbanColumn,
  isInFlightTaskState,
  KANBAN_COLUMNS,
  type KanbanColumnId,
} from "../kanban";

interface RecentTasksKanbanProps {
  tasks: TaskSummary[];
  statusPillClass: (status: string) => string;
  onSelectTask: (task: TaskSummary) => void;
}

function shortTaskTimestamp(task: TaskSummary): string {
  const raw = task.updatedAt || task.envelope?.createdAt || "";
  if (!raw) return "";
  return raw.replace("T", " ").slice(5, 19);
}

export function RecentTasksKanban({
  tasks,
  statusPillClass,
  onSelectTask,
}: RecentTasksKanbanProps) {
  const prevColumnsRef = useRef<Map<string, KanbanColumnId> | null>(null);
  const [movedIds, setMovedIds] = useState<Set<string>>(() => new Set());
  const clearTimersRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    if (prevColumnsRef.current === null) {
      prevColumnsRef.current = detectColumnTransitions(new Map(), tasks).next;
      return;
    }

    const { next, movedIds: newlyMoved } = detectColumnTransitions(prevColumnsRef.current, tasks);
    prevColumnsRef.current = next;

    if (newlyMoved.size > 0) {
      setMovedIds((prev) => {
        const merged = new Set(prev);
        for (const id of newlyMoved) merged.add(id);
        return merged;
      });
      for (const id of newlyMoved) {
        const existing = clearTimersRef.current.get(id);
        if (existing !== undefined) window.clearTimeout(existing);
        const timer = window.setTimeout(() => {
          clearTimersRef.current.delete(id);
          setMovedIds((prev) => {
            if (!prev.has(id)) return prev;
            const copy = new Set(prev);
            copy.delete(id);
            return copy;
          });
        }, 1600);
        clearTimersRef.current.set(id, timer);
      }
    }
  }, [tasks]);

  useEffect(() => {
    const timers = clearTimersRef.current;
    return () => {
      for (const t of timers.values()) window.clearTimeout(t);
      timers.clear();
    };
  }, []);

  const grouped = useMemo(() => groupTasksByKanbanColumn(tasks), [tasks]);

  return (
    <div className="overflow-x-auto p-3">
      <div className="grid min-w-[1180px] grid-cols-6 gap-2.5">
        {KANBAN_COLUMNS.map((col) => {
          const items = grouped[col.id];
          const isInProgressCol = col.id === "in_progress";
          const isWaitingCol = col.id === "waiting_for_response";
          return (
            <div
              key={col.id}
              data-kanban-column={col.id}
              className="flex min-w-0 flex-col border border-[#d0d9e2] bg-[#f6f8fa]"
              style={{ borderTopWidth: 2, borderTopColor: col.accentHex }}
            >
              <div className="flex items-center justify-between gap-2 border-b border-[#d0d9e2] bg-white px-2.5 py-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  {(isInProgressCol || isWaitingCol) && items.length > 0 && (
                    <span
                      className="kanban-live-dot shrink-0"
                      style={{ backgroundColor: col.accentHex }}
                      aria-hidden="true"
                    />
                  )}
                  <span className="truncate text-[11px] font-semibold uppercase tracking-wider text-[#17212b]">
                    {col.label}
                  </span>
                </div>
                <span className="font-mono-tech shrink-0 border border-[#d0d9e2] bg-[#f6f8fa] px-1.5 py-0.5 text-[10px] font-medium text-[#4e5e70]">
                  {items.length}
                </span>
              </div>

              <div className="max-h-[460px] space-y-2 overflow-y-auto p-2">
                {items.length === 0 ? (
                  <div className="border border-dashed border-[#d0d9e2] px-2 py-5 text-center text-[11px] text-[#4e5e70]">
                    {col.emptyText}
                  </div>
                ) : (
                  items.map((t) => {
                    const inFlight = isInFlightTaskState(t.state);
                    const waiting = t.state === "waiting_for_response";
                    const moved = movedIds.has(t.id);
                    return (
                      <button
                        key={t.id}
                        type="button"
                        onClick={() => onSelectTask(t)}
                        className={`block w-full border bg-white p-2.5 text-left transition-colors cursor-pointer hover:border-[#0f5c99] hover:bg-[#e9f2f9]/35 ${
                          moved
                            ? "kanban-card-moved border-[#0f5c99]"
                            : waiting
                              ? "border-[#b29be8]"
                              : inFlight
                                ? "border-[#b2d1ea]"
                                : "border-[#d0d9e2]"
                        }`}
                      >
                        <div className="flex items-start justify-between gap-1.5">
                          <div className="line-clamp-2 min-w-0 text-xs font-medium leading-snug text-[#17212b]">
                            {t.envelope?.title ?? t.id}
                          </div>
                          <span className="pill pill-muted shrink-0 px-1.5 py-0 text-[10px]">
                            p{t.priority ?? t.envelope?.priority ?? 5}
                          </span>
                        </div>

                        <div className="font-mono-tech mt-1 truncate text-[10px] text-[#4e5e70]">
                          {t.id}
                        </div>

                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          <span className={`${statusPillClass(t.state)} px-1.5 py-0 text-[10px]`}>
                            {(inFlight || waiting) && (
                              <span
                                className="kanban-live-dot"
                                style={{ backgroundColor: waiting ? "#4c2889" : "#0f5c99" }}
                                aria-hidden="true"
                              />
                            )}
                            {t.state}
                          </span>
                          {moved && (
                            <span className="font-mono-tech text-[9px] font-medium uppercase tracking-wider text-[#0f5c99]">
                              moved
                            </span>
                          )}
                        </div>

                        {waiting && t.openQuestion && (
                          <div className="mt-2 border border-[#cab9f4] bg-[#efeafd] px-2 py-1 text-[10px] leading-snug text-[#4c2889]">
                            <div className="line-clamp-2 font-medium">{t.openQuestion.question}</div>
                            <div className="font-mono-tech mt-0.5 text-[9px] opacity-80">
                              Click to answer
                              {t.openQuestion.channel !== "local" ? ` · ${t.openQuestion.channel}` : ""}
                            </div>
                          </div>
                        )}

                        <div className="font-mono-tech mt-2 flex items-center justify-between gap-1.5 border-t border-[#e4eaf0] pt-1.5 text-[10px] text-[#4e5e70]">
                          <span className="truncate text-[#17212b]">
                            {t.workspaceSlug ?? t.workspaceId ?? "default"}
                          </span>
                          <span className="shrink-0 truncate max-w-[92px]">
                            {t.envelope?.agent ?? "—"}
                          </span>
                        </div>

                        <div className="font-mono-tech mt-0.5 text-[10px] text-[#4e5e70]">
                          {shortTaskTimestamp(t)}
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
