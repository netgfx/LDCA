import { useCallback, useEffect, useState } from "react";
import {
  Check,
  CheckCircle2,
  Copy,
  FileText,
  GitBranch,
  Image as ImageIcon,
  RefreshCw,
  Shield,
  Terminal,
  XCircle,
} from "lucide-react";
import {
  api,
  type RunDetailResponse,
  type TaskSummary,
  type WorkspaceSummary,
} from "../api";

interface RunsViewProps {
  workspaces: WorkspaceSummary[];
  initialTask?: { taskId: string; workspaceId?: string } | null;
}

function statusPillClass(state: string): string {
  switch (state) {
    case "completed":
      return "pill pill-ok";
    case "awaiting_review":
    case "queued":
      return "pill pill-warn";
    case "failed":
    case "dead_letter":
      return "pill pill-err";
    case "running":
    case "provisioning":
    case "verifying":
      return "pill pill-signal";
    default:
      return "pill pill-muted";
  }
}

export function RunsView({ workspaces, initialTask }: RunsViewProps) {
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [wsFilter, setWsFilter] = useState("");
  const [stateFilter, setStateFilter] = useState("");
  const [selected, setSelected] = useState<{ taskId: string; workspaceId?: string } | null>(
    initialTask ?? null
  );
  const [detail, setDetail] = useState<RunDetailResponse | null>(null);
  const [detailTab, setDetailTab] = useState<"events" | "preview" | "screenshots" | "diff" | "logs" | "manifest">("events");
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const loadTasks = useCallback(async () => {
    try {
      const res = await api.getTasks();
      setTasks(res.tasks);
      if (!selected && res.tasks.length > 0) {
        const first = res.tasks[0]!;
        setSelected({ taskId: first.id, workspaceId: first.workspaceId });
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [selected]);

  const loadDetail = useCallback(async (target: { taskId: string; workspaceId?: string }) => {
    try {
      const d = await api.getRunDetail(target.taskId, target.workspaceId);
      setDetail(d);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void loadTasks();
    const timer = window.setInterval(() => void loadTasks(), 4000);
    return () => window.clearInterval(timer);
  }, [loadTasks]);

  useEffect(() => {
    if (!selected) return;
    void loadDetail(selected);
    const timer = window.setInterval(() => void loadDetail(selected), 4000);
    return () => window.clearInterval(timer);
  }, [loadDetail, selected]);

  const filteredTasks = tasks.filter((t) => {
    if (wsFilter && t.workspaceId !== wsFilter && t.workspaceSlug !== wsFilter) return false;
    if (stateFilter && t.state !== stateFilter) return false;
    return true;
  });

  const handleAction = async (kind: "approve" | "cancel") => {
    if (!detail) return;
    setBusy(true);
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      if (kind === "approve") {
        await api.approveRun(detail.task.id, detail.workspace.id);
        setInfoMsg(`Approved task ${detail.task.id}.`);
      } else {
        await api.cancelRun(detail.task.id, detail.workspace.id);
        setInfoMsg(`Requested cancel/reject on task ${detail.task.id}.`);
      }
      await Promise.all([loadTasks(), loadDetail({ taskId: detail.task.id, workspaceId: detail.workspace.id })]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const copyCmd = async (key: string, cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopied(key);
      window.setTimeout(() => setCopied(null), 1500);
    } catch {
      setErrorMsg("Clipboard unavailable.");
    }
  };

  const canCancel = detail
    ? ["queued", "provisioning", "running", "verifying", "awaiting_review"].includes(detail.task.state)
    : false;
  const canApprove = detail?.task.state === "awaiting_review";

  return (
    <div className="space-y-4">
      {errorMsg && (
        <div className="border border-[#e2b0b3] bg-[#fdeeee] px-4 py-2 text-xs text-[#a4262c]">{errorMsg}</div>
      )}
      {infoMsg && (
        <div className="border border-[#b4dccb] bg-[#e8f5ef] px-4 py-2 text-xs text-[#166b4f]">{infoMsg}</div>
      )}

      <div className="grid gap-4 lg:grid-cols-12">
        {/* Left: Live Tasks List */}
        <section className="sheet lg:col-span-4 flex flex-col">
          <div className="border-b border-[#d0d9e2] px-4 py-3 space-y-2">
            <div className="flex items-center justify-between">
              <h2 className="m-0 text-sm font-semibold text-[#17212b]">Runs ({filteredTasks.length})</h2>
              <button type="button" className="btn px-2 py-1 text-[11px]" onClick={() => void loadTasks()}>
                <RefreshCw size={11} /> Refresh
              </button>
            </div>
            <div className="grid grid-cols-2 gap-1.5 text-xs">
              <select
                value={wsFilter}
                onChange={(e) => setWsFilter(e.target.value)}
                className="border border-[#9fb0c2] bg-white px-2 py-1 text-[11px]"
              >
                <option value="">All workspaces</option>
                {workspaces.map((w) => (
                  <option key={w.id} value={w.id}>{w.slug}</option>
                ))}
              </select>
              <select
                value={stateFilter}
                onChange={(e) => setStateFilter(e.target.value)}
                className="border border-[#9fb0c2] bg-white px-2 py-1 text-[11px]"
              >
                <option value="">All states</option>
                {["queued", "running", "verifying", "awaiting_review", "completed", "failed", "cancelled", "dead_letter"].map((st) => (
                  <option key={st} value={st}>{st}</option>
                ))}
              </select>
            </div>
          </div>

          <div className="max-h-[620px] overflow-y-auto divide-y divide-[#e4eaf0]">
            {filteredTasks.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-[#4e5e70]">No matching tasks.</div>
            ) : (
              filteredTasks.map((t) => {
                const isSelected = selected?.taskId === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setSelected({ taskId: t.id, workspaceId: t.workspaceId })}
                    className={`block w-full px-4 py-3 text-left cursor-pointer transition-colors ${
                      isSelected ? "bg-[#e9f2f9]" : "bg-white hover:bg-[#f6f8fa]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-xs font-semibold text-[#17212b]">
                        {t.envelope?.title ?? t.id}
                      </span>
                      <span className="pill pill-muted shrink-0">p{t.priority ?? t.envelope?.priority ?? 5}</span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      <span className={statusPillClass(t.state)}>{t.state}</span>
                      <span className="font-mono-tech text-[10px] text-[#4e5e70]">
                        {t.workspaceSlug ?? "default"}
                      </span>
                    </div>
                    <div className="font-mono-tech mt-1 text-[10px] text-[#4e5e70]">
                      {(t.envelope?.createdAt ?? t.updatedAt).replace("T", " ").slice(0, 19)}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </section>

        {/* Right: Run Detail */}
        <section className="sheet lg:col-span-8 p-4 space-y-4">
          {!detail ? (
            <div className="py-12 text-center text-xs text-[#4e5e70]">Select a task on the left to inspect events, artifacts, screenshots, and git diff.</div>
          ) : (
            <>
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#d0d9e2] pb-3">
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="m-0 text-base font-semibold text-[#17212b]">
                      {detail.task.envelope?.title ?? detail.task.id}
                    </h2>
                    <span className={statusPillClass(detail.task.state)}>{detail.task.state}</span>
                    <span className="pill pill-muted">p{detail.task.priority ?? 5}</span>
                  </div>
                  <div className="font-mono-tech text-[11px] text-[#4e5e70]">
                    {detail.task.id} · workspace: {detail.workspace.slug} · agent: {detail.task.envelope?.agent ?? "—"}
                  </div>
                </div>
                <div className="flex gap-2">
                  {canApprove && (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busy}
                      onClick={() => void handleAction("approve")}
                    >
                      <CheckCircle2 size={13} /> Approve
                    </button>
                  )}
                  {canCancel && (
                    <button
                      type="button"
                      className="btn btn-danger"
                      disabled={busy}
                      onClick={() => void handleAction("cancel")}
                    >
                      <XCircle size={13} /> {canApprove ? "Reject" : "Cancel"}
                    </button>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap gap-1 border-b border-[#d0d9e2] pb-2">
                {(
                  [
                    ["events", `Events (${detail.events.length})`, Terminal],
                    ["preview", "HTML Preview", Shield],
                    ["screenshots", `Screenshots (${detail.bundle?.screenshots.length ?? 0})`, ImageIcon],
                    ["diff", detail.gitDiff.available ? "Git Diff (refs/ldca)" : "Git Diff", GitBranch],
                    ["logs", "Logs", FileText],
                    ["manifest", "Manifest", FileText],
                  ] as const
                ).map(([id, label, Icon]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setDetailTab(id)}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium cursor-pointer border ${
                      detailTab === id
                        ? "border-[#0f5c99] bg-[#e9f2f9] text-[#0f5c99]"
                        : "border-transparent text-[#4e5e70] hover:bg-[#f6f8fa]"
                    }`}
                  >
                    <Icon size={12} /> {label}
                  </button>
                ))}
              </div>

              {detailTab === "events" && (
                <div className="max-h-[460px] overflow-y-auto space-y-1.5">
                  {detail.events.length === 0 ? (
                    <div className="text-xs text-[#4e5e70]">No events recorded yet.</div>
                  ) : (
                    detail.events.map((ev, i) => (
                      <div key={i} className="border border-[#e4eaf0] bg-[#f6f8fa] px-3 py-2 text-xs">
                        <div className="flex flex-wrap items-center gap-2 font-mono-tech text-[10px] text-[#4e5e70]">
                          <span>{ev.ts.replace("T", " ").slice(0, 19)}</span>
                          <span className="pill pill-muted">{ev.source}</span>
                          <span className="pill pill-signal">{ev.kind}</span>
                        </div>
                        <div className="mt-1 text-[#17212b]">{ev.message}</div>
                      </div>
                    ))
                  )}
                </div>
              )}

              {detailTab === "preview" && (
                <div className="space-y-2 text-xs">
                  {detail.bundle?.htmlPreviewFile ? (
                    <>
                      <div className="flex items-center gap-2 border border-[#b4dccb] bg-[#e8f5ef] px-3 py-1.5 text-[11px] text-[#166b4f]">
                        <Shield size={13} />
                        Sandboxed preview (<code className="font-mono-tech">sandbox=""</code> + strict CSP — scripts, forms, and UI origin access are blocked).
                      </div>
                      <iframe
                        title="Sandboxed Artifact Preview"
                        sandbox=""
                        src={`/api/runs/${encodeURIComponent(detail.task.id)}/artifact/${encodeURIComponent(detail.bundle.htmlPreviewFile)}?workspaceId=${encodeURIComponent(detail.workspace.id)}`}
                        className="h-[460px] w-full border border-[#9fb0c2] bg-white"
                      />
                    </>
                  ) : (
                    <div className="text-[#4e5e70]">No HTML artifact produced in output bundle yet.</div>
                  )}
                </div>
              )}

              {detailTab === "screenshots" && (
                <div className="grid gap-4 md:grid-cols-2">
                  {detail.bundle?.screenshots.length ? (
                    detail.bundle.screenshots.map((shot) => (
                      <div key={shot} className="border border-[#d0d9e2] bg-[#f6f8fa] p-2 space-y-1.5">
                        <div className="font-mono-tech text-[11px] text-[#4e5e70]">{shot}</div>
                        <img
                          src={`/api/runs/${encodeURIComponent(detail.task.id)}/screenshot/${encodeURIComponent(shot)}?workspaceId=${encodeURIComponent(detail.workspace.id)}`}
                          alt={shot}
                          className="w-full border border-[#d0d9e2] bg-white"
                        />
                      </div>
                    ))
                  ) : (
                    <div className="text-xs text-[#4e5e70]">No visual validation screenshots found for this run.</div>
                  )}
                </div>
              )}

              {detailTab === "diff" && (
                <div className="space-y-3 text-xs">
                  {detail.gitDiff.available && detail.gitDiff.refName ? (
                    <>
                      <div className="border border-[#b2d1ea] bg-[#e9f2f9] p-3 space-y-2">
                        <div className="font-mono-tech text-[11px] text-[#0f5c99]">
                          Isolated ref: <strong>{detail.gitDiff.refName}</strong> ({detail.gitDiff.commitSha?.slice(0, 12)}) — host working branch untouched.
                        </div>
                        <div className="flex flex-wrap gap-2">
                          {[
                            ["checkout", `git checkout -b ldca/${detail.task.id} ${detail.gitDiff.refName}`],
                            ["merge", `git merge --no-ff ${detail.gitDiff.refName}`],
                          ].map(([k, cmd]) => (
                            <div key={k} className="flex items-center gap-1 bg-white border border-[#b2d1ea] px-2 py-1">
                              <code className="font-mono-tech text-[10px] text-[#17212b]">{cmd}</code>
                              <button
                                type="button"
                                className="text-[#0f5c99] cursor-pointer"
                                onClick={() => void copyCmd(k!, cmd!)}
                                title="Copy command"
                              >
                                {copied === k ? <Check size={12} /> : <Copy size={12} />}
                              </button>
                            </div>
                          ))}
                        </div>
                      </div>
                      {detail.gitDiff.stat && (
                        <pre className="font-mono-tech overflow-x-auto border border-[#d0d9e2] bg-[#f6f8fa] p-3 text-[11px]">
                          {detail.gitDiff.stat}
                        </pre>
                      )}
                      <pre className="font-mono-tech max-h-[420px] overflow-auto border border-[#d0d9e2] bg-[#17212b] p-3 text-[11px] leading-relaxed text-[#e6edf3]">
                        {detail.gitDiff.diff || "(empty diff against HEAD)"}
                      </pre>
                    </>
                  ) : (
                    <div className="text-[#4e5e70]">
                      No <code className="font-mono-tech">refs/ldca/{detail.task.id}</code> commit imported in {detail.workspace.inputDir}.
                    </div>
                  )}
                </div>
              )}

              {detailTab === "logs" && (
                <pre className="font-mono-tech max-h-[460px] overflow-auto border border-[#d0d9e2] bg-[#17212b] p-3 text-[11px] leading-relaxed text-[#e6edf3]">
                  {detail.bundle?.logsText ?? "(no logs.txt bundle file found yet)"}
                </pre>
              )}

              {detailTab === "manifest" && (
                <pre className="font-mono-tech max-h-[460px] overflow-auto border border-[#d0d9e2] bg-[#f6f8fa] p-3 text-[11px] leading-relaxed text-[#17212b]">
                  {detail.bundle?.manifest
                    ? JSON.stringify(detail.bundle.manifest, null, 2)
                    : "(no manifest.json found yet)"}
                </pre>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
