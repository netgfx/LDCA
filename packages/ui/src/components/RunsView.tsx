import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  CheckCircle2,
  Copy,
  FileText,
  GitBranch,
  Image as ImageIcon,
  MessageCircleQuestion,
  Network,
  RefreshCw,
  RotateCcw,
  Send,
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
import { diagnoseLdcaIssue, extractDiagnosticTextFromLogs } from "../diagnostics";
import { DiagnosticCards } from "./DiagnosticCards";
import { RunActionDag } from "./RunActionDag";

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
    case "waiting_for_response":
      return "pill pill-think";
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
  const [detailTab, setDetailTab] = useState<"dag" | "events" | "summary" | "preview" | "screenshots" | "diff" | "logs" | "manifest">("dag");
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [viewingFile, setViewingFile] = useState<{ path: string; text: string } | null>(null);
  const [restartOpen, setRestartOpen] = useState(false);
  const [restartAgents, setRestartAgents] = useState<string[]>([]);
  const [restartAgent, setRestartAgent] = useState("");
  const [restartPriority, setRestartPriority] = useState<number>(5);
  const [restartApproval, setRestartApproval] = useState(false);
  const [restartUseLatest, setRestartUseLatest] = useState(true);
  const [answerDraft, setAnswerDraft] = useState("");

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

  const isActiveRun = detail
    ? ["queued", "provisioning", "running", "verifying"].includes(detail.task.state)
    : false;

  useEffect(() => {
    setViewingFile(null);
    setRestartOpen(false);
    if (!selected) return;
    void loadDetail(selected);
  }, [loadDetail, selected]);

  useEffect(() => {
    if (!selected) return;
    const intervalMs = isActiveRun ? 2000 : 4000;
    const timer = window.setInterval(() => void loadDetail(selected), intervalMs);
    return () => window.clearInterval(timer);
  }, [isActiveRun, loadDetail, selected]);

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

  const openArtifactFile = async (relPath: string) => {
    if (!detail) return;
    setErrorMsg(null);
    try {
      const url = `/api/runs/${encodeURIComponent(detail.task.id)}/artifact-file?path=${encodeURIComponent(relPath)}&workspaceId=${encodeURIComponent(detail.workspace.id)}`;
      const res = await fetch(url, { credentials: "same-origin" });
      if (!res.ok) throw new Error(`Failed to load ${relPath} (${res.status})`);
      const text = await res.text();
      setViewingFile({
        path: relPath,
        text: text.length > 200_000 ? text.slice(0, 200_000) + "\n\n[truncated in inline viewer — use Download for full file]" : text,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const openRestartPanel = async () => {
    if (!detail) return;
    if (restartOpen) {
      setRestartOpen(false);
      return;
    }
    const origAgent = detail.task.envelope?.agent ?? "";
    setRestartAgent(origAgent);
    setRestartAgents(origAgent ? [origAgent] : []);
    setRestartPriority(detail.task.priority ?? detail.task.envelope?.priority ?? 5);
    setRestartApproval(Boolean(detail.task.envelope?.approvalRequired));
    setRestartUseLatest(true);
    setRestartOpen(true);
    try {
      const ctx = await api.getLaunchContext(detail.workspace.id);
      if (ctx.agents.length > 0) {
        setRestartAgents(ctx.agents);
        if (!origAgent || !ctx.agents.includes(origAgent)) {
          setRestartAgent(origAgent || ctx.agents[0]!);
        }
      }
    } catch {
      // Keep original agent option visible if workspace config cannot be loaded.
    }
  };

  const handleRestart = async () => {
    if (!detail) return;
    setBusy(true);
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const res = await api.restartRun(detail.task.id, detail.workspace.id, {
        agent: restartAgent || undefined,
        priority: restartPriority,
        approvalRequired: restartApproval,
        useLatestConfig: restartUseLatest,
      });
      setRestartOpen(false);
      const offlineNote =
        res.daemonRunning === false
          ? " (daemon offline — start daemon to execute)"
          : "";
      setInfoMsg(
        `Restarted ${detail.task.id} as ${res.task.id} (agent: ${res.task.envelope?.agent ?? restartAgent})${offlineNote}.`
      );
      await loadTasks();
      setSelected({ taskId: res.task.id, workspaceId: detail.workspace.id });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const canCancel = detail
    ? ["queued", "provisioning", "running", "verifying", "waiting_for_response", "awaiting_review"].includes(detail.task.state)
    : false;
  const canApprove = detail?.task.state === "awaiting_review";
  const openQuestion =
    detail?.questions?.find((q) => q.status === "open") ?? null;
  const answeredQuestions =
    detail?.questions?.filter((q) => q.status === "answered") ?? [];

  const handleAnswerSubmit = async (answerText: string) => {
    if (!detail || !openQuestion) return;
    const trimmed = answerText.trim();
    if (!trimmed) {
      setErrorMsg("Enter an answer or pick an option first.");
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      await api.answerRun(detail.task.id, detail.workspace.id, {
        questionId: openQuestion.id,
        answer: trimmed,
        answeredBy: "operator",
      });
      setAnswerDraft("");
      setInfoMsg(`Answer submitted — task ${detail.task.id} requeued to resume.`);
      await Promise.all([loadTasks(), loadDetail({ taskId: detail.task.id, workspaceId: detail.workspace.id })]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  const restartedFromTaskId =
    typeof detail?.task.envelope?.metadata?.restartedFromTaskId === "string"
      ? detail.task.envelope.metadata.restartedFromTaskId
      : null;

  const diagnostics = useMemo(() => {
    if (!detail) return [];
    const isFailed = ["failed", "dead_letter"].includes(detail.task.state);
    const errorEvents = detail.events
      .filter((e) => e.kind === "error" || e.kind === "verify_fail")
      .map((e) => e.message);
    if (!isFailed && errorEvents.length === 0) return [];
    const logText = isFailed ? extractDiagnosticTextFromLogs(detail.bundle?.logsText ?? "") : "";
    const combined = [logText, ...errorEvents].filter(Boolean).join("\n");
    if (!combined.trim()) return [];
    return diagnoseLdcaIssue(combined, {
      workspaceSlug: detail.workspace.slug,
      agent: detail.task.envelope?.agent,
    });
  }, [detail]);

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
                {["queued", "running", "verifying", "waiting_for_response", "awaiting_review", "completed", "failed", "cancelled", "dead_letter"].map((st) => (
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
                    {restartedFromTaskId && (
                      <>
                        {" · "}
                        <button
                          type="button"
                          className="text-[#0f5c99] hover:underline cursor-pointer"
                          onClick={() =>
                            setSelected({
                              taskId: restartedFromTaskId,
                              workspaceId: detail.workspace.id,
                            })
                          }
                        >
                          restarted from {restartedFromTaskId}
                        </button>
                      </>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="btn"
                    disabled={busy}
                    onClick={() => void openRestartPanel()}
                    title="Re-run this task end-to-end as a new immutable run (optionally switching agent/harness)"
                  >
                    <RotateCcw size={13} /> Restart
                  </button>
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

              {restartOpen && (
                <div className="border border-[#b2d1ea] bg-[#f4f8fc] p-3 text-xs space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-[#17212b]">
                      Restart task as a new immutable run
                    </span>
                    <button
                      type="button"
                      className="btn px-2 py-0.5 text-[10px]"
                      onClick={() => setRestartOpen(false)}
                    >
                      Close
                    </button>
                  </div>
                  <div className="grid gap-2.5 sm:grid-cols-2">
                    <label className="block space-y-1">
                      <span className="text-[11px] text-[#4e5e70]">Agent / Harness</span>
                      <select
                        value={restartAgent}
                        onChange={(e) => setRestartAgent(e.target.value)}
                        className="w-full border border-[#9fb0c2] bg-white px-2 py-1 text-xs"
                      >
                        {Array.from(
                          new Set([
                            ...(restartAgent ? [restartAgent] : []),
                            ...restartAgents,
                          ])
                        ).map((ag) => (
                          <option key={ag} value={ag}>
                            {ag}
                            {ag === detail.task.envelope?.agent ? " (original)" : ""}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] text-[#4e5e70]">Priority (0 highest – 9 lowest)</span>
                      <input
                        type="number"
                        min={0}
                        max={9}
                        value={restartPriority}
                        onChange={(e) =>
                          setRestartPriority(Math.min(9, Math.max(0, Number(e.target.value) || 0)))
                        }
                        className="w-full border border-[#9fb0c2] bg-white px-2 py-1 text-xs"
                      />
                    </label>
                  </div>
                  <div className="flex flex-wrap items-center gap-4 text-[11px] text-[#17212b]">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={restartUseLatest}
                        onChange={(e) => setRestartUseLatest(e.target.checked)}
                      />
                      Use latest workspace config (picks up fixes)
                    </label>
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={restartApproval}
                        onChange={(e) => setRestartApproval(e.target.checked)}
                      />
                      Approval required
                    </label>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <span className="text-[10px] text-[#4e5e70]">
                      Original run <code className="font-mono-tech">{detail.task.id}</code> stays untouched for side-by-side comparison.
                    </span>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busy || !restartAgent}
                      onClick={() => void handleRestart()}
                    >
                      <RotateCcw size={12} /> Run Restart
                    </button>
                  </div>
                </div>
              )}

              {openQuestion && (
                <div className="border border-[#cab9f4] bg-[#efeafd] p-4 text-xs space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 font-semibold text-[#4c2889]">
                      <MessageCircleQuestion size={15} />
                      Agent Question — Waiting for Response
                    </div>
                    <span className="font-mono-tech text-[11px] text-[#4c2889]">
                      {openQuestion.channel === "local"
                        ? openQuestion.deliveryStatus === "sent"
                          ? "desktop notification sent"
                          : "local UI"
                        : openQuestion.deliveryStatus === "sent"
                          ? `replied on ${openQuestion.channel}${openQuestion.mention ? ` (${openQuestion.mention})` : ""}`
                          : `${openQuestion.channel} reply failed — answer here`}
                    </span>
                  </div>

                  <div className="border border-[#d8ccf8] bg-white p-3 space-y-1.5">
                    <div className="text-sm font-medium text-[#17212b] whitespace-pre-wrap">
                      {openQuestion.question}
                    </div>
                    {openQuestion.context && (
                      <div className="font-mono-tech text-[11px] text-[#4e5e70] whitespace-pre-wrap">
                        {openQuestion.context}
                      </div>
                    )}
                    {openQuestion.externalRef?.commentUrl && (
                      <div className="text-[11px]">
                        <a
                          href={openQuestion.externalRef.commentUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="text-[#0f5c99] underline"
                        >
                          View comment on {openQuestion.externalRef.provider} →
                        </a>
                      </div>
                    )}
                  </div>

                  {openQuestion.deliveryStatus === "failed" && openQuestion.deliveryError && (
                    <div className="flex flex-wrap items-center justify-between gap-2 border border-[#e4c992] bg-[#fdf5e4] px-3 py-2 text-[11px] text-[#8f5300]">
                      <span>{openQuestion.deliveryError}</span>
                      <button
                        type="button"
                        className="btn px-2 py-0.5 text-[11px]"
                        onClick={() => void copyCmd("q-reply", openQuestion.question)}
                      >
                        <Copy size={11} /> {copied === "q-reply" ? "Copied!" : "Copy Question"}
                      </button>
                    </div>
                  )}

                  {openQuestion.options.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="text-[11px] font-semibold text-[#4c2889]">Suggested options (click to fill, or send directly):</div>
                      <div className="flex flex-wrap gap-1.5">
                        {openQuestion.options.map((opt, idx) => (
                          <button
                            key={`${openQuestion.id}-opt-${idx}`}
                            type="button"
                            disabled={busy}
                            className="btn border-[#b29be8] bg-white px-2.5 py-1 text-xs text-[#17212b] hover:bg-[#e5dbfb]"
                            onClick={() => setAnswerDraft(opt)}
                          >
                            <span className="font-mono-tech text-[#4c2889]">{idx + 1}.</span> {opt}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="flex flex-wrap gap-2">
                    <textarea
                      rows={2}
                      value={answerDraft}
                      onChange={(e) => setAnswerDraft(e.target.value)}
                      placeholder="Type your answer so the agent can continue..."
                      className="min-w-[260px] flex-1 border border-[#b29be8] bg-white px-2.5 py-1.5 text-xs text-[#17212b]"
                    />
                    <button
                      type="button"
                      className="btn btn-primary self-end"
                      disabled={busy || !answerDraft.trim()}
                      onClick={() => void handleAnswerSubmit(answerDraft)}
                    >
                      <Send size={12} /> Send Answer &amp; Continue
                    </button>
                  </div>
                </div>
              )}

              {answeredQuestions.length > 0 && (
                <div className="border border-[#d0d9e2] bg-[#f6f8fa] px-3 py-2 text-xs space-y-2">
                  <div className="font-semibold text-[#17212b]">
                    Answered Questions ({answeredQuestions.length})
                  </div>
                  {answeredQuestions.map((q) => (
                    <div key={q.id} className="border border-[#d0d9e2] bg-white px-3 py-2 space-y-1">
                      <div className="font-medium text-[#17212b]">{q.question}</div>
                      <div className="text-[#166b4f]">
                        <strong>Answer:</strong> {q.answer}{" "}
                        <span className="font-mono-tech text-[10px] text-[#4e5e70]">
                          ({q.answeredBy ?? "operator"} via {q.answerSource ?? "ui"})
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {diagnostics.length > 0 && <DiagnosticCards items={diagnostics} />}

              <div className="flex flex-wrap gap-1 border-b border-[#d0d9e2] pb-2">
                {(
                  [
                    ["dag", "Action DAG", Network],
                    ["events", `Events (${detail.events.length})`, Terminal],
                    ["summary", "Summary", FileText],
                    ["preview", "HTML Preview", Shield],
                    ["screenshots", `Screenshots (${detail.bundle?.screenshots.length ?? 0})`, ImageIcon],
                    ["diff", detail.gitDiff.worktreeDir ? "Git Diff (worktree)" : detail.gitDiff.available ? "Git Diff (refs/ldca)" : "Git Diff", GitBranch],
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

              {detailTab === "dag" && (
                <RunActionDag
                  events={detail.events}
                  runState={detail.task.state}
                  liveActivity={detail.bundle?.liveActivity ?? null}
                />
              )}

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

              {detailTab === "summary" && (
                <div className="space-y-3 text-xs">
                  {detail.bundle?.agentResult && (
                    <div
                      className={`border p-3 space-y-2 ${
                        detail.bundle.agentResult.isError
                          ? "border-[#e2b0b3] bg-[#fdeeee]"
                          : "border-[#b4dccb] bg-[#e8f5ef]"
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold text-[#17212b]">
                          {detail.bundle.agentResult.isError ? "Agent Error Output" : "Agent Final Output"}
                        </span>
                        <div className="flex flex-wrap items-center gap-1.5 font-mono-tech text-[10px] text-[#4e5e70]">
                          {detail.bundle.agentResult.model && (
                            <span className="pill pill-muted">{detail.bundle.agentResult.model}</span>
                          )}
                          {detail.bundle.agentResult.numTurns !== null && (
                            <span className="pill pill-muted">{detail.bundle.agentResult.numTurns} turns</span>
                          )}
                          {detail.bundle.agentResult.durationMs !== null && (
                            <span className="pill pill-muted">
                              {(detail.bundle.agentResult.durationMs / 1000).toFixed(1)}s
                            </span>
                          )}
                          {detail.bundle.agentResult.totalCostUsd !== null && (
                            <span className="pill pill-muted">
                              ${detail.bundle.agentResult.totalCostUsd.toFixed(2)} list eq.
                            </span>
                          )}
                        </div>
                      </div>
                      <pre className="whitespace-pre-wrap break-words bg-white border border-[#d0d9e2] p-3 text-xs leading-relaxed text-[#17212b]">
                        {detail.bundle.agentResult.text}
                      </pre>
                    </div>
                  )}

                  {detail.bundle?.uncommittedManifest ? (
                    <div className="border border-[#b4dccb] bg-[#e8f5ef] px-3 py-2.5 text-xs text-[#17212b] space-y-2">
                      <div className="font-semibold text-[#166b4f]">
                        Exported uncommitted / untracked file(s) ({detail.bundle.uncommittedManifest.files.length})
                      </div>
                      <div className="text-[11px] text-[#4e5e70]">
                        Saved locally in{" "}
                        <code className="font-mono-tech break-all">
                          {detail.bundle.dir}/artifacts/{detail.bundle.uncommittedManifest.exportedPrefix}
                        </code>{" "}
                        without modifying your repo branch or <code className="font-mono-tech">HEAD</code>.
                      </div>
                      {detail.bundle.uncommittedManifest.patchFile && (
                        <div className="flex flex-wrap items-center gap-1.5 bg-white border border-[#b4dccb] px-2 py-1">
                          <code className="font-mono-tech text-[10px] text-[#17212b] break-all">
                            git apply "{detail.bundle.dir}/artifacts/{detail.bundle.uncommittedManifest.patchFile}"
                          </code>
                          <button
                            type="button"
                            className="text-[#166b4f] cursor-pointer shrink-0"
                            onClick={() =>
                              void copyCmd(
                                "apply-patch",
                                `git apply "${detail.bundle!.dir}/artifacts/${detail.bundle!.uncommittedManifest!.patchFile}"`
                              )
                            }
                            title="Copy git apply command"
                          >
                            {copied === "apply-patch" ? <Check size={12} /> : <Copy size={12} />}
                          </button>
                        </div>
                      )}
                      {detail.bundle.uncommittedManifest.files.length > 0 && (
                        <div className="space-y-1">
                          {detail.bundle.uncommittedManifest.files.map((f) => {
                            const dlUrl = `/api/runs/${encodeURIComponent(detail.task.id)}/artifact-file?path=${encodeURIComponent(f.exportedAs)}&workspaceId=${encodeURIComponent(detail.workspace.id)}&download=1`;
                            return (
                              <div
                                key={f.path}
                                className="flex flex-wrap items-center justify-between gap-2 bg-white border border-[#d0d9e2] px-2 py-1"
                              >
                                <div className="flex items-center gap-2 min-w-0">
                                  <span className="pill pill-muted shrink-0">{f.status}</span>
                                  <code className="font-mono-tech text-[11px] truncate">{f.path}</code>
                                  <span className="font-mono-tech text-[10px] text-[#4e5e70] shrink-0">
                                    {(f.bytes / 1024).toFixed(1)} KiB
                                  </span>
                                </div>
                                <div className="flex items-center gap-2 shrink-0 text-[11px]">
                                  <button
                                    type="button"
                                    className="text-[#0f5c99] hover:underline cursor-pointer"
                                    onClick={() => void openArtifactFile(f.exportedAs)}
                                  >
                                    View
                                  </button>
                                  <a
                                    href={dlUrl}
                                    className="text-[#0f5c99] hover:underline"
                                  >
                                    Download
                                  </a>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                      {detail.bundle.uncommittedManifest.skipped.length > 0 && (
                        <div className="border-t border-[#b4dccb] pt-1.5 text-[11px] text-[#6d4f10] space-y-0.5">
                          <div className="font-semibold">
                            Skipped ({detail.bundle.uncommittedManifest.skipped.length}):
                          </div>
                          <ul className="m-0 list-disc pl-5 font-mono-tech text-[10px]">
                            {detail.bundle.uncommittedManifest.skipped.map((s) => (
                              <li key={s.path}>
                                {s.path} — {s.reason}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}
                    </div>
                  ) : (
                    detail.bundle?.agentResult &&
                    detail.bundle.agentResult.untrackedFiles.length > 0 && (
                      <div className="border border-[#e5c991] bg-[#fcf6e8] px-3 py-2 text-xs text-[#6d4f10] space-y-1">
                        <div className="font-semibold">
                          Uncommitted / untracked file(s) detected at container exit (older image)
                        </div>
                        <div>
                          These files were not committed to <code className="font-mono-tech">HEAD</code>, so{" "}
                          <code className="font-mono-tech">result.bundle</code> /{" "}
                          <code className="font-mono-tech">refs/ldca/{detail.task.id}</code> does not contain them.
                          Rebuild with <code className="font-mono-tech">pnpm build-images -- --agents</code> so future runs export them to{" "}
                          <code className="font-mono-tech">artifacts/uncommitted/</code> automatically:
                        </div>
                        <ul className="m-0 list-disc pl-5 font-mono-tech text-[11px]">
                          {detail.bundle.agentResult.untrackedFiles.map((f) => (
                            <li key={f}>{f}</li>
                          ))}
                        </ul>
                      </div>
                    )
                  )}

                  {detail.bundle && detail.bundle.artifacts.length > 0 && (
                    <div className="border border-[#d0d9e2] bg-white p-3 space-y-1.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold text-[#17212b]">
                          Output Folder Artifacts ({detail.bundle.artifacts.length})
                        </span>
                        <code className="font-mono-tech text-[10px] text-[#4e5e70] break-all">
                          {detail.bundle.dir}/artifacts
                        </code>
                      </div>
                      <div className="divide-y divide-[#e4eaf0] max-h-[200px] overflow-y-auto">
                        {detail.bundle.artifacts.map((relPath) => {
                          const dlUrl = `/api/runs/${encodeURIComponent(detail.task.id)}/artifact-file?path=${encodeURIComponent(relPath)}&workspaceId=${encodeURIComponent(detail.workspace.id)}&download=1`;
                          const viewable = /\.(md|txt|json|diff|patch|ts|tsx|js|jsx|mjs|cjs|css|html?|yaml|yml|toml|sql|sh|py|rs|go|csv)$/i.test(relPath);
                          return (
                            <div key={relPath} className="flex items-center justify-between gap-2 py-1 text-[11px]">
                              <code className="font-mono-tech truncate text-[#17212b]">{relPath}</code>
                              <div className="flex items-center gap-2 shrink-0">
                                {viewable && (
                                  <button
                                    type="button"
                                    className="text-[#0f5c99] hover:underline cursor-pointer"
                                    onClick={() => void openArtifactFile(relPath)}
                                  >
                                    View
                                  </button>
                                )}
                                <a href={dlUrl} className="text-[#0f5c99] hover:underline">
                                  Download
                                </a>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {viewingFile && (
                    <div className="border border-[#0f5c99] bg-[#f6f8fa] p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <code className="font-mono-tech text-[11px] font-semibold text-[#0f5c99]">
                          {viewingFile.path}
                        </code>
                        <button
                          type="button"
                          className="btn px-2 py-0.5 text-[10px]"
                          onClick={() => setViewingFile(null)}
                        >
                          Close
                        </button>
                      </div>
                      <pre className="font-mono-tech whitespace-pre-wrap break-words max-h-[420px] overflow-auto border border-[#d0d9e2] bg-white p-3 text-[11px] leading-relaxed text-[#17212b]">
                        {viewingFile.text}
                      </pre>
                    </div>
                  )}

                  {detail.bundle?.summaryText ? (
                    <pre className="font-mono-tech whitespace-pre-wrap break-words max-h-[420px] overflow-auto border border-[#d0d9e2] bg-[#f6f8fa] p-3 text-[11px] leading-relaxed text-[#17212b]">
                      {detail.bundle.summaryText}
                    </pre>
                  ) : !detail.bundle?.agentResult ? (
                    <div className="text-[#4e5e70]">(no summary.md or final agent output found yet)</div>
                  ) : null}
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
                  {detail.gitDiff.worktreeDir && detail.gitDiff.branchName && (
                    <div className="border border-[#b4dccb] bg-[#e8f5ef] p-3 space-y-2">
                      <div className="font-semibold text-[#166b4f]">
                        Normal Git Worktree active — visible in VS Code, GitHub Desktop &amp;{" "}
                        <code className="font-mono-tech">git branch</code>
                      </div>
                      <div className="font-mono-tech text-[11px] text-[#17212b] space-y-0.5 break-all">
                        <div>
                          Branch: <strong>{detail.gitDiff.branchName}</strong>
                          {detail.gitDiff.patchApplied ? " (unstaged patch applied inside worktree)" : ""}
                        </div>
                        <div>Worktree: {detail.gitDiff.worktreeDir}</div>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {[
                          ["wt-merge", `git merge --no-ff ${detail.gitDiff.branchName}`],
                          ["wt-remove", `git worktree remove "${detail.gitDiff.worktreeDir}"`],
                          ["wt-list", "git worktree list"],
                        ].map(([k, cmd]) => (
                          <div key={k} className="flex items-center gap-1 bg-white border border-[#b4dccb] px-2 py-1">
                            <code className="font-mono-tech text-[10px] text-[#17212b]">{cmd}</code>
                            <button
                              type="button"
                              className="text-[#166b4f] cursor-pointer"
                              onClick={() => void copyCmd(k!, cmd!)}
                              title="Copy command"
                            >
                              {copied === k ? <Check size={12} /> : <Copy size={12} />}
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {detail.gitDiff.available && detail.gitDiff.refName ? (
                    <>
                      <div className="border border-[#b2d1ea] bg-[#e9f2f9] p-3 space-y-2">
                        <div className="font-mono-tech text-[11px] text-[#0f5c99]">
                          Isolated ref: <strong>{detail.gitDiff.refName}</strong> ({detail.gitDiff.commitSha?.slice(0, 12)}) — host checked-out branch untouched.
                        </div>
                        {!detail.gitDiff.worktreeDir && (
                          <div className="text-[11px] text-[#4e5e70]">
                            Custom refs under <code className="font-mono-tech">refs/ldca/*</code> are hidden by default in{" "}
                            <code className="font-mono-tech">git branch</code>, VS Code, and GitHub Desktop. Use the commands below to inspect or turn this ref into a normal branch
                            {detail.gitDiff.gitMode === "isolated-ref" ? (
                              <> (switch <strong>Git Output Mode</strong> to <code className="font-mono-tech">worktree</code> in <strong>Settings</strong> to do this automatically for future runs).</>
                            ) : (
                              "."
                            )}
                          </div>
                        )}
                        <div className="flex flex-wrap gap-2">
                          {[
                            ["list-refs", "git for-each-ref refs/ldca/"],
                            ["show-ref", `git show ${detail.gitDiff.refName}`],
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
                        {detail.gitDiff.diff || "(empty committed diff against HEAD — check worktree or Summary tab for unstaged changes)"}
                      </pre>
                    </>
                  ) : (
                    <div className="space-y-2 text-[#4e5e70]">
                      <div>
                        No <code className="font-mono-tech">refs/ldca/{detail.task.id}</code> commit imported in {detail.workspace.inputDir}.
                      </div>
                      <div className="text-[11px]">
                        Mode: <code className="font-mono-tech">{detail.gitDiff.gitMode ?? "worktree"}</code>. Change this default in <strong>Settings → Git Output Mode</strong>.
                      </div>
                    </div>
                  )}
                </div>
              )}

              {detailTab === "logs" && (
                <div className="space-y-2 text-xs">
                  {detail.bundle?.agentResult && (
                    <div
                      className={`border p-3 space-y-1.5 ${
                        detail.bundle.agentResult.isError
                          ? "border-[#e2b0b3] bg-[#fdeeee]"
                          : "border-[#b4dccb] bg-[#e8f5ef]"
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold text-[#17212b]">
                          {detail.bundle.agentResult.isError ? "Agent Error Output" : "Agent Final Output"} (parsed from stream-json)
                        </span>
                        <span className="font-mono-tech text-[10px] text-[#4e5e70]">
                          {detail.bundle.agentResult.numTurns !== null ? `${detail.bundle.agentResult.numTurns} turns` : ""}
                        </span>
                      </div>
                      <pre className="whitespace-pre-wrap break-words bg-white border border-[#d0d9e2] p-2.5 text-[11px] leading-relaxed text-[#17212b] max-h-[220px] overflow-auto">
                        {detail.bundle.agentResult.text}
                      </pre>
                    </div>
                  )}
                  {detail.bundle?.logsTruncated && (
                    <div className="border border-[#e5c991] bg-[#fcf6e8] px-3 py-1.5 text-[11px] text-[#6d4f10]">
                      Showing head + tail of{" "}
                      <code className="font-mono-tech">logs.txt</code> (
                      {((detail.bundle.logsTotalBytes ?? 0) / 1024).toFixed(0)} KiB total) so the final agent output and stderr remain visible.
                    </div>
                  )}
                  <pre className="font-mono-tech max-h-[460px] overflow-auto border border-[#d0d9e2] bg-[#17212b] p-3 text-[11px] leading-relaxed text-[#e6edf3]">
                    {detail.bundle?.logsText ?? "(no logs.txt bundle file found yet)"}
                  </pre>
                </div>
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
