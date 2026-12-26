import { useCallback, useEffect, useState } from "react";
import {
  Activity,
  AlertTriangle,
  FolderSearch,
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
import { WizardView } from "./components/WizardView";

type NavTab = "dashboard" | "wizard" | "launch" | "runs" | "settings";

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
  const [trustDiffs, setTrustDiffs] = useState<Record<string, TrustDiffResponse>>({});
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [bannerError, setBannerError] = useState<string | null>(null);
  const [bannerInfo, setBannerInfo] = useState<string | null>(null);
  const [showLogs, setShowLogs] = useState(false);

  const [showFolderTest, setShowFolderTest] = useState(false);
  const [lastPickedFolder, setLastPickedFolder] = useState<string | null>(null);
  const [wizardEditWs, setWizardEditWs] = useState<WorkspaceSummary | null>(null);
  const [launchWs, setLaunchWs] = useState<WorkspaceSummary | null>(null);
  const [launchInitialTab, setLaunchInitialTab] = useState<"task" | "webhooks">("task");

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
    let timer: number | undefined;
    void initSession()
      .then((s) => {
        setLdcaHome(s.ldcaHome);
        return refresh();
      })
      .then(() => {
        timer = window.setInterval(() => void refresh(), 5000);
      })
      .catch((err) => setBannerError(err instanceof Error ? err.message : String(err)));
    return () => {
      if (timer) window.clearInterval(timer);
    };
  }, [refresh]);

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
              ["runs", "Runs (U4)"],
              ["settings", "Settings (U4)"],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                if (id === "wizard") setWizardEditWs(null);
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
                  Browse Folders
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

            {lastPickedFolder && (
              <div className="mt-3 border border-[#b2d1ea] bg-[#e9f2f9] px-3 py-2 text-xs text-[#0f5c99]">
                Folder picker verified: <span className="font-mono-tech">{lastPickedFolder}</span>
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
                          <div>rev:{ws.counts?.awaitingReview ?? 0} tot:{ws.counts?.total ?? 0}</div>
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
            <div className="border-b border-[#d0d9e2] px-4 py-3">
              <h2 className="m-0 text-sm font-semibold text-[#17212b]">Recent Tasks</h2>
            </div>
            {tasks.length === 0 ? (
              <div className="px-6 py-6 text-center text-xs text-[#4e5e70]">No tasks recorded yet.</div>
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
                      <tr key={t.id}>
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
          editWorkspace={wizardEditWs}
          onFinished={async (ws, openLaunch) => {
            setWizardEditWs(null);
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
      ) : (
        <section className="sheet p-6">
          <div className="font-mono-tech mb-1 text-[11px] uppercase tracking-wider text-[#0f5c99]">
            Planned Next Phase
          </div>
          <h2 className="m-0 text-base font-semibold text-[#17212b]">
            {tab === "runs" && "Runs, Artifacts & Diff Inspector (Phase U4)"}
            {tab === "settings" && "Daemon Configuration Editor (Phase U4)"}
          </h2>
          <p className="mt-2 max-w-2xl text-xs text-[#4e5e70]">
            Use Dashboard to operate the daemon and workspaces, or Setup Wizard to build and attach validated <code className="font-mono-tech">ldca.yaml</code> configs.
          </p>
        </section>
      )}

      {/* Folder Picker Verification Modal */}
      {showFolderTest && (
        <FolderPickerModal
          title="Browse Local Folders"
          onSelect={(folderPath) => {
            setLastPickedFolder(folderPath);
            setShowFolderTest(false);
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
