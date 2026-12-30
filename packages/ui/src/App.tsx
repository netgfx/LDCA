import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Columns3,
  FolderSearch,
  List,
  MessageCircleQuestion,
  Pause,
  Play,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Square,
  Terminal,
  Trash2,
} from "lucide-react";
import {
  api,
  initSession,
  type DaemonInfo,
  type RuntimeProbeInfo,
  type TaskSummary,
  type TrustDiffResponse,
  type WorkspaceSummary,
} from "./api";
import { FolderPickerModal } from "./components/FolderPickerModal";
import { LaunchView } from "./components/LaunchView";
import { MemoryView } from "./components/MemoryView";
import { RecentTasksKanban } from "./components/RecentTasksKanban";
import { RunsView } from "./components/RunsView";
import { SettingsView } from "./components/SettingsView";
import { WizardView } from "./components/WizardView";
import { DiagnosticCards } from "./components/DiagnosticCards";
import { diagnoseLdcaIssue } from "./diagnostics";
import { hasActiveTasks } from "./kanban";

type NavTab = "dashboard" | "wizard" | "launch" | "runs" | "memory" | "settings";
type TasksViewMode = "list" | "kanban";

const TASKS_VIEW_STORAGE_KEY = "ldca.dashboard.tasksView";

function readInitialTasksView(): TasksViewMode {
  try {
    return window.localStorage.getItem(TASKS_VIEW_STORAGE_KEY) === "kanban" ? "kanban" : "list";
  } catch {
    return "list";
  }
}

function shortId(id: string): string {
  const raw = id.replace(/^ws_/, "");
  return raw.length > 8 ? `ws_…${raw.slice(-6)}` : id;
}

function statusPillClass(status: string): string {
  switch (status) {
    case "active":
    case "completed":
    case "closed":
      return "pill pill-ok";
    case "paused":
    case "pending_trust":
    case "awaiting_review":
    case "queued":
      return "pill pill-warn";
    case "unavailable":
    case "config_error":
    case "failed":
    case "dead_letter":
    case "open":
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

export function App() {
  const [tab, setTab] = useState<NavTab>("dashboard");
  const [ldcaHome, setLdcaHome] = useState<string>("");
  const [daemon, setDaemon] = useState<DaemonInfo | null>(null);
  const [runtimeProbe, setRuntimeProbe] = useState<RuntimeProbeInfo | null>(null);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [wsSource, setWsSource] = useState<"daemon" | "offline">("offline");
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [tasksView, setTasksView] = useState<TasksViewMode>(readInitialTasksView);
  const [trustDiffs, setTrustDiffs] = useState<Record<string, TrustDiffResponse>>({});
  const hasActiveTasksRef = useRef(false);
  const tabRef = useRef<NavTab>("dashboard");
  tabRef.current = tab;
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerInfo, setBannerInfo] = useState<string | null>(null);
  const [showLogs, setShowLogs] = useState(false);

  const [showFolderTest, setShowFolderTest] = useState(false);
  const [wizardInitialFolder, setWizardInitialFolder] = useState<string | null>(null);
  const [wizardEditWs, setWizardEditWs] = useState<WorkspaceSummary | null>(null);
  const [launchWs, setLaunchWs] = useState<WorkspaceSummary | null>(null);
  const [launchInitialTab, setLaunchInitialTab] = useState<"task" | "webhooks">("task");
  const [selectedRun, setSelectedRun] = useState<{ taskId: string; workspaceId?: string } | null>(null);

  const [detachTarget, setDetachTarget] = useState<WorkspaceSummary | null>(null);
  const [detachCancelRunning, setDetachCancelRunning] = useState(false);
  const [detachPurge, setDetachPurge] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const [dRes, wRes, tRes] = await Promise.all([
        api.getDaemon(),
        api.getWorkspaces(),
        api.getTasks(),
      ]);
      setDaemon(dRes.daemon);
      setRuntimeProbe(dRes.runtimeProbe);
      setWorkspaces(wRes.workspaces);
      setWsSource(wRes.source);
      setTasks(tRes.tasks);
      hasActiveTasksRef.current = hasActiveTasks(tRes.tasks);

      const pending = wRes.workspaces.filter((w) => w.status === "pending_trust");
      if (pending.length > 0) {
        const entries = await Promise.all(
          pending.map(async (w) => {
            try {
              const diff = await api.getTrustDiff(w.id);
              return [w.id, diff] as const;
            } catch {
              return null;
            }
          })
        );
        const next: Record<string, TrustDiffResponse> = {};
        for (const e of entries) {
          if (e) next[e[0]] = e[1];
        }
        setTrustDiffs(next);
      } else {
        setTrustDiffs({});
      }
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;

    const scheduleNext = () => {
      if (cancelled) return;
      const delayMs = tabRef.current === "dashboard" && hasActiveTasksRef.current ? 1500 : 5000;
      timer = window.setTimeout(async () => {
        await refresh();
        scheduleNext();
      }, delayMs);
    };

    void initSession()
      .then((s) => {
        if (cancelled) return;
        setLdcaHome(s.ldcaHome);
        return refresh();
      })
      .then(() => scheduleNext())
      .catch((err) => setBannerError(err instanceof Error ? err.message : String(err)));

    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [refresh]);

  const changeTasksView = (mode: TasksViewMode) => {
    setTasksView(mode);
    try {
      window.localStorage.setItem(TASKS_VIEW_STORAGE_KEY, mode);
    } catch {
      // ignore storage quota/privacy mode failures
    }
  };

  const runAction = async (key: string, fn: () => Promise<void>, successMsg?: string) => {
    setBusyAction(key);
    setBannerError(null);
    setBannerInfo(null);
    try {
      await fn();
      if (successMsg) setBannerInfo(successMsg);
      await refresh();
    } catch (err) {
      setBannerError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  };

  const pendingWorkspaces = workspaces.filter((w) => w.status === "pending_trust");
  const waitingTasks = tasks.filter((t) => t.state === "waiting_for_response");

  return (
    <div className="mx-auto max-w-[1280px] px-6 py-6">
      {/* Header */}
      <header className="mb-5 flex flex-wrap items-end justify-between gap-4 border-b border-[#9fb0c2] pb-4">
        <div>
          <div className="font-mono-tech mb-1 text-[11px] font-medium uppercase tracking-wider text-[#0f5c99]">
            LDCA · Local Control Plane
          </div>
          <h1 className="m-0 text-2xl font-semibold tracking-tight text-[#17212b]">
            Software Factory Console
          </h1>
          <p className="m-0 mt-0.5 text-xs text-[#4e5e70]">
            Home: <span className="font-mono-tech text-[#17212b]">{ldcaHome || "…"}</span> · Loopback BFF (control token stays server-side)
          </p>
        </div>

        <nav className="inline-flex border border-[#9fb0c2] bg-white p-0.5">
          {(
            [
              ["dashboard", "Dashboard"],
              ["wizard", "Setup Wizard"],
              ["runs", "Runs"],
              ["memory", "Memory"],
              ["settings", "Settings"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                if (id === "wizard") {
                  setWizardEditWs(null);
                  setWizardInitialFolder(null);
                }
                setTab(id);
              }}
              className={`px-3 py-1.5 text-xs font-medium cursor-pointer transition-colors ${
                tab === id
                  ? "bg-[#e9f2f9] text-[#0f5c99]"
                  : "text-[#4e5e70] hover:bg-[#f6f8fa] hover:text-[#17212b]"
              }`}
            >
              {label}
            </button>
          ))}
        </nav>
      </header>

      {bannerError && (
        <div className="mb-4 flex items-center justify-between gap-3 border border-[#e2b0b3] bg-[#fdeeee] px-4 py-2.5 text-xs text-[#a4262c]">
          <span>{bannerError}</span>
          <button type="button" className="underline cursor-pointer" onClick={() => setBannerError(null)}>
            Dismiss
          </button>
        </div>
      )}

      {bannerInfo && (
        <div className="mb-4 flex items-center justify-between gap-3 border border-[#b4dccb] bg-[#e8f5ef] px-4 py-2.5 text-xs text-[#166b4f]">
          <span>{bannerInfo}</span>
          <button type="button" className="underline cursor-pointer" onClick={() => setBannerInfo(null)}>
            Dismiss
          </button>
        </div>
      )}

      {tab === "dashboard" ? (
        <div className="space-y-5">
          {/* Daemon Status Bar */}
          <section className="sheet p-4">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div className="flex flex-wrap items-center gap-3">
                <span className={daemon?.running ? (daemon.stopping ? "pill pill-warn" : "pill pill-ok") : "pill pill-muted"}>
                  <Activity size={12} />
                  {daemon?.running ? (daemon.stopping ? "Draining" : "Running") : "Stopped"}
                </span>
                {daemon?.pid && (
                  <span className="font-mono-tech text-xs text-[#4e5e70]">
                    PID <strong className="text-[#17212b]">{daemon.pid}</strong>
                  </span>
                )}
                <span className="font-mono-tech text-xs text-[#4e5e70]">
                  Runs <strong className="text-[#17212b]">{daemon?.activeRuns ?? 0}/{daemon?.maxGlobal ?? 2}</strong>
                </span>
                <span className="font-mono-tech text-xs text-[#4e5e70]">
                  RAM <strong className="text-[#17212b]">{daemon?.usedMemoryMb ?? 0}/{daemon?.maxMemoryMb ?? 2048} MB</strong>
                </span>
                <span className="font-mono-tech text-xs text-[#4e5e70]">
                  Hooks <strong className="text-[#17212b]">127.0.0.1:{daemon?.hooksPort ?? 4311}</strong>
                </span>
                {daemon?.running && daemon.circuitBreaker !== "closed" && (
                  <span className={statusPillClass(daemon.circuitBreaker)}>
                    breaker: {daemon.circuitBreaker}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="btn"
                  onClick={() => setShowFolderTest(true)}
                >
                  <FolderSearch size={13} />
                  Open Folder…
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={!daemon?.running || busyAction !== null}
                  onClick={() =>
                    void runAction("reload-all", async () => {
                      await api.reloadDaemon();
                    }, "Reloaded all attached workspaces.")
                  }
                >
                  <RefreshCw size={13} />
                  Reload All
                </button>
                {daemon?.running ? (
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction("stop-daemon", async () => {
                        await api.stopDaemon();
                      }, "Daemon stopped.")
                    }
                  >
                    <Square size={12} />
                    {busyAction === "stop-daemon" ? "Stopping..." : "Stop Daemon"}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction("start-daemon", async () => {
                        await api.startDaemon();
                      }, "Daemon started and healthy.")
                    }
                  >
                    <Play size={12} />
                    {busyAction === "start-daemon" ? "Starting..." : "Start Daemon"}
                  </button>
                )}
              </div>
            </div>

            <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-[#e4eaf0] pt-3 text-xs text-[#4e5e70]">
              <div className="flex flex-wrap items-center gap-3">
                <span>
                  Container runtime:{" "}
                  {runtimeProbe?.ok && runtimeProbe.probe ? (
                    <span className="pill pill-ok">
                      {runtimeProbe.probe.runtimeBin} {runtimeProbe.probe.runtimeVersion}
                      {runtimeProbe.probe.rootless ? " · rootless" : ""}
                    </span>
                  ) : (
                    <span className="pill pill-warn">
                      {runtimeProbe?.error ?? "Probing..."}
                    </span>
                  )}
                </span>
                <span>
                  Registry source:{" "}
                  <span className="font-mono-tech text-[#17212b]">
                    {wsSource === "daemon" ? "live control API (:4310)" : "direct SQLite (daemon stopped)"}
                  </span>
                </span>
              </div>
              <button
                type="button"
                className="font-mono-tech inline-flex items-center gap-1 text-[11px] text-[#0f5c99] hover:underline cursor-pointer"
                onClick={() => setShowLogs((v) => !v)}
              >
                <Terminal size={12} />
                {showLogs ? "Hide daemon.log" : "View daemon.log"}
              </button>
            </div>

            {daemon?.configError && (
              <div className="mt-3 border border-[#e2b0b3] bg-[#fdeeee] px-3 py-2 text-xs text-[#a4262c]">
                daemon.yaml error: {daemon.configError}
              </div>
            )}

            {!runtimeProbe?.ok && runtimeProbe?.error && (
              <div className="mt-3">
                <DiagnosticCards compact items={diagnoseLdcaIssue(runtimeProbe.error)} />
              </div>
            )}

            {showLogs && (
              <pre className="font-mono-tech mt-3 max-h-48 overflow-auto border border-[#d0d9e2] bg-[#f6f8fa] p-3 text-[11px] leading-relaxed text-[#17212b]">
                {daemon?.logTail.length
                  ? daemon.logTail.join("\n")
                  : "(no daemon.log output yet)"}
              </pre>
            )}
          </section>

          {/* Waiting for Response Banner */}
          {waitingTasks.length > 0 && (
            <section className="border border-[#cab9f4] bg-[#efeafd] px-4 py-3 text-xs space-y-2">
              <div className="flex items-center gap-2 font-semibold text-[#4c2889]">
                <MessageCircleQuestion size={14} />
                {waitingTasks.length} task{waitingTasks.length === 1 ? "" : "s"} waiting for your response
              </div>
              <div className="space-y-1.5">
                {waitingTasks.slice(0, 5).map((wt) => (
                  <div
                    key={wt.id}
                    className="flex flex-wrap items-center justify-between gap-2 border border-[#d8ccf8] bg-white px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="font-semibold text-[#17212b]">
                        {wt.envelope?.title ?? wt.id}{" "}
                        <span className="font-mono-tech font-normal text-[11px] text-[#4e5e70]">
                          ({wt.workspaceSlug ?? "default"} · {wt.id})
                        </span>
                      </div>
                      {wt.openQuestion && (
                        <div className="truncate text-[11px] text-[#4c2889]">
                          {wt.openQuestion.question}
                          {wt.openQuestion.channel !== "local" && wt.openQuestion.mention
                            ? ` · asked ${wt.openQuestion.mention} on ${wt.openQuestion.channel}`
                            : ""}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      className="btn btn-primary px-2.5 py-1 text-xs shrink-0"
                      onClick={() => {
                        setSelectedRun({ taskId: wt.id, workspaceId: wt.workspaceId });
                        setTab("runs");
                      }}
                    >
                      Answer Question →
                    </button>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Pending Trust Banner */}
          {pendingWorkspaces.map((ws) => {
            const diff = trustDiffs[ws.id];
            return (
              <section
                key={ws.id}
                className="border border-[#e4c992] bg-[#fdf5e4] px-4 py-3 text-xs"
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 font-semibold text-[#8f5300]">
                      <AlertTriangle size={14} />
                      Pending Trust: <span className="font-mono-tech">{ws.slug}</span> ({shortId(ws.id)})
                    </div>
                    <p className="m-0 text-[#6e4000]">
                      {ws.statusDetail ?? "Workspace configuration expanded its approved capability set."}
                    </p>
                    {diff?.expansions && diff.expansions.length > 0 && (
                      <ul className="font-mono-tech m-0 list-disc pl-5 text-[11px] text-[#6e4000]">
                        {diff.expansions.map((exp) => (
                          <li key={exp}>{exp}</li>
                        ))}
                      </ul>
                    )}
                    {diff?.error && (
                      <div className="font-mono-tech text-[11px] text-[#a4262c]">{diff.error}</div>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn btn-warn"
                    disabled={busyAction !== null}
                    onClick={() =>
                      void runAction(`trust-${ws.id}`, async () => {
                        await api.trustWorkspace(ws.id);
                      }, `Approved updated capabilities for "${ws.slug}".`)
                    }
                  >
                    <ShieldCheck size={13} />
                    Approve &amp; Trust
                  </button>
                </div>
              </section>
            );
          })}

          {/* Workspaces Table */}
          <section className="sheet">
            <div className="flex items-center justify-between border-b border-[#d0d9e2] px-4 py-3">
              <div>
                <h2 className="m-0 text-sm font-semibold text-[#17212b]">Attached Workspaces</h2>
                <p className="m-0 text-xs text-[#4e5e70]">
                  {workspaces.length} registered folder{workspaces.length === 1 ? "" : "s"}
                </p>
              </div>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => {
                  setWizardEditWs(null);
                  setWizardInitialFolder(null);
                  setTab("wizard");
                }}
              >
                + New Workspace
              </button>
            </div>

            {workspaces.length === 0 ? (
              <div className="px-6 py-10 text-center text-xs text-[#4e5e70]">
                No workspaces attached yet. Run <code className="font-mono-tech text-[#17212b]">ldca attach &lt;folder&gt;</code> or use the Setup Wizard in Phase U2.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#d0d9e2] bg-[#f6f8fa] text-[11px] uppercase tracking-wider text-[#4e5e70]">
                      <th className="px-4 py-2 font-medium">Workspace</th>
                      <th className="px-3 py-2 font-medium">Status</th>
                      <th className="px-3 py-2 font-medium">Input / Output</th>
                      <th className="px-3 py-2 font-medium">Queue</th>
                      <th className="px-4 py-2 text-right font-medium">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#e4eaf0]">
                    {workspaces.map((ws) => (
                      <tr key={ws.id} className="hover:bg-[#f6f8fa]/70">
                        <td className="px-4 py-3 align-top">
                          <div className="font-semibold text-[#17212b]">{ws.slug}</div>
                          <div className="font-mono-tech text-[11px] text-[#4e5e70]">{shortId(ws.id)}</div>
                        </td>
                        <td className="px-3 py-3 align-top">
                          <span className={statusPillClass(ws.status)}>{ws.status}</span>
                          {ws.statusDetail && (
                            <div className="mt-1 max-w-xs text-[11px] text-[#4e5e70]">{ws.statusDetail}</div>
                          )}
                        </td>
                        <td className="font-mono-tech px-3 py-3 align-top text-[11px]">
                          <div className="text-[#17212b]">in: {ws.inputDir || "(none)"}</div>
                          <div className="text-[#4e5e70]">out: {ws.outputDir || "(none)"}</div>
                        </td>
                        <td className="font-mono-tech px-3 py-3 align-top text-[11px] text-[#4e5e70]">
                          <div>q:{ws.counts?.queued ?? 0} r:{ws.counts?.running ?? 0}</div>
                          <div>
                            {(ws.counts?.waitingForResponse ?? 0) > 0 && (
                              <span className="text-[#4c2889] font-semibold mr-1.5">
                                wait:{ws.counts?.waitingForResponse}
                              </span>
                            )}
                            rev:{ws.counts?.awaitingReview ?? 0} tot:{ws.counts?.total ?? 0}
                          </div>
                        </td>
                        <td className="px-4 py-3 align-top">
                          <div className="flex flex-wrap justify-end gap-1.5">
                            {ws.status === "paused" ? (
                              <button
                                type="button"
                                className="btn px-2 py-1 text-xs"
                                disabled={busyAction !== null}
                                onClick={() =>
                                  void runAction(`resume-${ws.id}`, async () => {
                                    await api.resumeWorkspace(ws.id);
                                  }, `Resumed "${ws.slug}".`)
                                }
                              >
                                <Play size={11} /> Resume
                              </button>
                            ) : ws.status === "active" ? (
                              <button
                                type="button"
                                className="btn px-2 py-1 text-xs"
                                disabled={busyAction !== null}
                                onClick={() =>
                                  void runAction(`pause-${ws.id}`, async () => {
                                    await api.pauseWorkspace(ws.id);
                                  }, `Paused "${ws.slug}".`)
                                }
                              >
                                <Pause size={11} /> Pause
                              </button>
                            ) : null}
                            {ws.status === "pending_trust" && (
                              <button
                                type="button"
                                className="btn btn-warn px-2 py-1 text-xs"
                                disabled={busyAction !== null}
                                onClick={() =>
                                  void runAction(`trust-${ws.id}`, async () => {
                                    await api.trustWorkspace(ws.id);
                                  }, `Trusted "${ws.slug}".`)
                                }
                              >
                                <ShieldCheck size={11} /> Trust
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-primary px-2 py-1 text-xs"
                              disabled={busyAction !== null || !ws.inputDir}
                              onClick={() => {
                                setLaunchWs(ws);
                                setLaunchInitialTab("task");
                                setTab("launch");
                              }}
                            >
                              <Play size={11} /> Start / Hooks
                            </button>
                            <button
                              type="button"
                              className="btn px-2 py-1 text-xs"
                              disabled={busyAction !== null || !ws.inputDir}
                              onClick={() => {
                                setWizardEditWs(ws);
                                setTab("wizard");
                              }}
                            >
                              <Settings2 size={11} /> Edit Config
                            </button>
                            <button
                              type="button"
                              className="btn px-2 py-1 text-xs"
                              disabled={busyAction !== null || !ws.inputDir}
                              onClick={() =>
                                void runAction(`reload-${ws.id}`, async () => {
                                  await api.reloadWorkspace(ws.id);
                                }, `Reloaded "${ws.slug}".`)
                              }
                            >
                              <RefreshCw size={11} /> Reload
                            </button>
                            <button
                              type="button"
                              className="btn btn-danger px-2 py-1 text-xs"
                              disabled={busyAction !== null}
                              onClick={() => {
                                setDetachTarget(ws);
                                setDetachCancelRunning(false);
                                setDetachPurge(false);
                              }}
                            >
                              <Trash2 size={11} /> Detach
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* Recent Tasks */}
          <section className="sheet">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#d0d9e2] px-4 py-3">
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="m-0 text-sm font-semibold text-[#17212b]">Recent Tasks</h2>
                <span className="font-mono-tech text-[11px] text-[#4e5e70]">
                  {tasksView === "list" && tasks.length > 12
                    ? `12 of ${tasks.length}`
                    : `${tasks.length} task${tasks.length === 1 ? "" : "s"}`}
                </span>
                {hasActiveTasks(tasks) && (
                  <span className="pill pill-signal py-0 text-[10px]">
                    <span
                      className="kanban-live-dot"
                      style={{ backgroundColor: "#0f5c99" }}
                      aria-hidden="true"
                    />
                    live · 1.5s
                  </span>
                )}
              </div>

              <div
                className="inline-flex border border-[#9fb0c2] bg-white p-0.5"
                role="group"
                aria-label="Recent Tasks view layout"
              >
                <button
                  type="button"
                  aria-pressed={tasksView === "list"}
                  onClick={() => changeTasksView("list")}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors ${
                    tasksView === "list"
                      ? "bg-[#e9f2f9] text-[#0f5c99]"
                      : "text-[#4e5e70] hover:bg-[#f6f8fa] hover:text-[#17212b]"
                  }`}
                >
                  <List size={12} />
                  List
                </button>
                <button
                  type="button"
                  aria-pressed={tasksView === "kanban"}
                  onClick={() => changeTasksView("kanban")}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-medium cursor-pointer transition-colors ${
                    tasksView === "kanban"
                      ? "bg-[#e9f2f9] text-[#0f5c99]"
                      : "text-[#4e5e70] hover:bg-[#f6f8fa] hover:text-[#17212b]"
                  }`}
                >
                  <Columns3 size={12} />
                  Kanban
                </button>
              </div>
            </div>
            {tasks.length === 0 ? (
              <div className="px-6 py-6 text-center text-xs text-[#4e5e70]">No tasks recorded yet.</div>
            ) : tasksView === "kanban" ? (
              <RecentTasksKanban
                tasks={tasks}
                statusPillClass={statusPillClass}
                onSelectTask={(t) => {
                  setSelectedRun({ taskId: t.id, workspaceId: t.workspaceId });
                  setTab("runs");
                }}
              />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[#d0d9e2] bg-[#f6f8fa] text-[11px] uppercase tracking-wider text-[#4e5e70]">
                      <th className="px-4 py-2 font-medium">Task</th>
                      <th className="px-3 py-2 font-medium">Workspace</th>
                      <th className="px-3 py-2 font-medium">Priority</th>
                      <th className="px-3 py-2 font-medium">State</th>
                      <th className="px-3 py-2 font-medium">Agent</th>
                      <th className="px-4 py-2 font-medium">Created</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#e4eaf0]">
                    {tasks.slice(0, 12).map((t) => (
                      <tr
                        key={t.id}
                        className="cursor-pointer hover:bg-[#e9f2f9]/50"
                        onClick={() => {
                          setSelectedRun({ taskId: t.id, workspaceId: t.workspaceId });
                          setTab("runs");
                        }}
                      >
                        <td className="px-4 py-2">
                          <div className="font-medium text-[#17212b]">{t.envelope?.title ?? t.id}</div>
                          <div className="font-mono-tech text-[11px] text-[#4e5e70]">{t.id}</div>
                        </td>
                        <td className="font-mono-tech px-3 py-2 text-[11px] text-[#17212b]">
                          {t.workspaceSlug ?? t.workspaceId ?? "default"}
                        </td>
                        <td className="px-3 py-2">
                          <span className="pill pill-muted">p{t.priority ?? t.envelope?.priority ?? 5}</span>
                        </td>
                        <td className="px-3 py-2">
                          <span className={statusPillClass(t.state)}>{t.state}</span>
                          {t.state === "waiting_for_response" && t.openQuestion && (
                            <div className="mt-1 max-w-xs truncate text-[10px] text-[#4c2889]">
                              {t.openQuestion.question}
                            </div>
                          )}
                        </td>
                        <td className="font-mono-tech px-3 py-2 text-[11px] text-[#4e5e70]">
                          {t.envelope?.agent ?? "—"}
                        </td>
                        <td className="font-mono-tech px-4 py-2 text-[11px] text-[#4e5e70]">
                          {(t.envelope?.createdAt ?? t.updatedAt).replace("T", " ").slice(0, 19)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      ) : tab === "wizard" ? (
        <WizardView
          key={wizardEditWs?.id ?? wizardInitialFolder ?? "new"}
          editWorkspace={wizardEditWs}
          initialFolder={wizardInitialFolder}
          onFinished={async (ws, openLaunch) => {
            setWizardEditWs(null);
            setWizardInitialFolder(null);
            await refresh();
            if (openLaunch) {
              setLaunchWs(ws);
              setLaunchInitialTab(openLaunch);
              setTab("launch");
            } else {
              setBannerInfo(`Workspace "${ws.slug}" saved and attached.`);
              setTab("dashboard");
            }
          }}
          onCancel={() => {
            setWizardEditWs(null);
            setWizardInitialFolder(null);
            setTab("dashboard");
          }}
        />
      ) : tab === "launch" && launchWs ? (
        <LaunchView
          workspace={launchWs}
          initialTab={launchInitialTab}
          onBack={async () => {
            setTab("dashboard");
            await refresh();
          }}
        />
      ) : tab === "runs" ? (
        <RunsView workspaces={workspaces} initialTask={selectedRun} />
      ) : tab === "memory" ? (
        <MemoryView workspaces={workspaces} />
      ) : (
        <SettingsView />
      )}

      {/* Open Folder -> Launch Setup Wizard pre-filled with existing ldca.yaml */}
      {showFolderTest && (
        <FolderPickerModal
          title="Open Project Folder"
          onSelect={(folderPath) => {
            setShowFolderTest(false);
            setWizardEditWs(null);
            setWizardInitialFolder(folderPath);
            setTab("wizard");
          }}
          onClose={() => setShowFolderTest(false)}
        />
      )}

      {/* Detach Confirmation Modal */}
      {detachTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#17212b]/40 p-4">
          <div className="sheet w-full max-w-md p-5 space-y-4">
            <div>
              <h2 className="m-0 text-sm font-semibold text-[#17212b]">
                Detach workspace &ldquo;{detachTarget.slug}&rdquo;?
              </h2>
              <p className="m-0 mt-1 text-xs text-[#4e5e70]">
                User files inside <span className="font-mono-tech text-[#17212b]">{detachTarget.inputDir}</span> and output bundles are never deleted.
              </p>
            </div>
            <div className="space-y-2 text-xs text-[#17212b]">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={detachCancelRunning}
                  onChange={(e) => setDetachCancelRunning(e.target.checked)}
                />
                Cancel queued and running tasks for this workspace
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={detachPurge}
                  onChange={(e) => setDetachPurge(e.target.checked)}
                />
                Purge workspace record from daemon registry immediately
              </label>
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button type="button" className="btn" onClick={() => setDetachTarget(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={busyAction !== null}
                onClick={() => {
                  const target = detachTarget;
                  setDetachTarget(null);
                  void runAction(
                    `detach-${target.id}`,
                    async () => {
                      await api.detachWorkspace(target.id, {
                        cancelRunning: detachCancelRunning,
                        purge: detachPurge,
                      });
                    },
                    `Detached "${target.slug}" (user files untouched).`
                  );
                }}
              >
                Confirm Detach
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
