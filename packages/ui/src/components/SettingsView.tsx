import { useCallback, useEffect, useState } from "react";
import { Check, Copy, Plus, RefreshCw, Trash2 } from "lucide-react";
import { ALL_HARNESS_AUTH_ADAPTERS, getAgentAuthSpec } from "../agent-auth";
import { api, type DaemonSettingsResponse } from "../api";
import { copyToClipboard } from "../issue-templates";

export function SettingsView() {
  const [meta, setMeta] = useState<DaemonSettingsResponse | null>(null);
  const [mode, setMode] = useState<"form" | "yaml">("form");
  const [config, setConfig] = useState<DaemonSettingsResponse["config"] | null>(null);
  const [rawYaml, setRawYaml] = useState("");
  const [newEgress, setNewEgress] = useState("");
  const [newImageAlias, setNewImageAlias] = useState("");
  const [newImageRef, setNewImageRef] = useState("");
  const [newLabelKey, setNewLabelKey] = useState("");
  const [newLabelVal, setNewLabelVal] = useState(2);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

  const handleCopy = async (key: string, text: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1600);
    }
  };

  const load = useCallback(async () => {
    setErrorMsg(null);
    try {
      const res = await api.getDaemonSettings();
      setMeta(res);
      setConfig(res.config);
      setRawYaml(res.yaml);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSave = async () => {
    setBusy(true);
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const res = await api.saveDaemonSettings(
        mode === "yaml" ? { rawYaml } : { config }
      );
      setConfig(res.config);
      setRawYaml(res.yaml);
      setInfoMsg(
        `Saved ${res.configPath}${res.reloadedDaemon ? " and reloaded live daemon." : " (will apply when daemon starts)."}`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (!config || !meta) {
    return (
      <section className="sheet p-6 text-xs text-[#4e5e70]">
        {errorMsg ? <span className="text-[#a4262c]">{errorMsg}</span> : "Loading daemon.yaml settings..."}
      </section>
    );
  }

  return (
    <div className="space-y-4 text-xs">
      <div className="sheet flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <div>
          <div className="font-mono-tech text-[11px] uppercase tracking-wider text-[#0f5c99]">
            Host Trust Table · daemon.yaml
          </div>
          <h2 className="m-0 text-base font-semibold text-[#17212b]">Daemon Settings</h2>
          <p className="m-0 font-mono-tech text-[11px] text-[#4e5e70]">
            {meta.configPath} {meta.exists ? "" : "(defaults — not written yet)"}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <div className="inline-flex border border-[#9fb0c2] bg-white p-0.5">
            <button
              type="button"
              onClick={() => setMode("form")}
              className={`px-3 py-1 font-medium cursor-pointer ${mode === "form" ? "bg-[#e9f2f9] text-[#0f5c99]" : "text-[#4e5e70]"}`}
            >
              Structured Form
            </button>
            <button
              type="button"
              onClick={() => setMode("yaml")}
              className={`px-3 py-1 font-medium cursor-pointer ${mode === "yaml" ? "bg-[#e9f2f9] text-[#0f5c99]" : "text-[#4e5e70]"}`}
            >
              Raw YAML
            </button>
          </div>
          <button type="button" className="btn" onClick={() => void load()}>
            <RefreshCw size={12} /> Revert
          </button>
          <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void handleSave()}>
            <Check size={12} /> {busy ? "Saving..." : "Save & Reload"}
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="border border-[#e2b0b3] bg-[#fdeeee] px-4 py-2 text-[#a4262c]">{errorMsg}</div>
      )}
      {infoMsg && (
        <div className="border border-[#b4dccb] bg-[#e8f5ef] px-4 py-2 text-[#166b4f]">{infoMsg}</div>
      )}
      {meta.parseError && (
        <div className="border border-[#e4c992] bg-[#fdf5e4] px-4 py-2 text-[#8f5300]">
          Existing file warning: {meta.parseError}
        </div>
      )}

      {mode === "yaml" ? (
        <section className="sheet p-4 space-y-2">
          <p className="m-0 text-[#4e5e70]">
            Validated strictly against <code className="font-mono-tech">DaemonConfigSchema.strict()</code> before writing atomically. Use this view to edit shared <code className="font-mono-tech">mcps</code>, <code className="font-mono-tech">guardrails</code>, and <code className="font-mono-tech">allowedExtraArgs</code>.
          </p>
          <textarea
            rows={26}
            value={rawYaml}
            onChange={(e) => setRawYaml(e.target.value)}
            className="font-mono-tech w-full border border-[#9fb0c2] bg-[#17212b] p-4 text-[11px] leading-relaxed text-[#e6edf3]"
          />
        </section>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {/* Concurrency & Ceilings */}
          <section className="sheet p-4 space-y-3">
            <h3 className="m-0 text-sm font-semibold text-[#17212b]">Concurrency Budgets</h3>
            <div className="grid grid-cols-3 gap-2">
              <label className="block space-y-1">
                <span className="text-[#4e5e70]">maxGlobal</span>
                <input
                  type="number"
                  min={1}
                  value={config.concurrency.maxGlobal}
                  onChange={(e) => setConfig({ ...config, concurrency: { ...config.concurrency, maxGlobal: Number(e.target.value) } })}
                  className="font-mono-tech w-full border border-[#9fb0c2] px-2 py-1"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[#4e5e70]">maxVisual</span>
                <input
                  type="number"
                  min={1}
                  value={config.concurrency.maxVisual}
                  onChange={(e) => setConfig({ ...config, concurrency: { ...config.concurrency, maxVisual: Number(e.target.value) } })}
                  className="font-mono-tech w-full border border-[#9fb0c2] px-2 py-1"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[#4e5e70]">maxMemoryMb</span>
                <input
                  type="number"
                  min={256}
                  step={256}
                  value={config.concurrency.maxMemoryMb}
                  onChange={(e) => setConfig({ ...config, concurrency: { ...config.concurrency, maxMemoryMb: Number(e.target.value) } })}
                  className="font-mono-tech w-full border border-[#9fb0c2] px-2 py-1"
                />
              </label>
            </div>

            <h3 className="m-0 pt-2 text-sm font-semibold text-[#17212b] border-t border-[#e4eaf0]">Per-Workspace Ceilings</h3>
            <div className="grid grid-cols-3 gap-2">
              <label className="block space-y-1">
                <span className="text-[#4e5e70]">cpus</span>
                <input
                  type="number"
                  min={0.5}
                  step={0.5}
                  value={config.ceilings.cpus}
                  onChange={(e) => setConfig({ ...config, ceilings: { ...config.ceilings, cpus: Number(e.target.value) } })}
                  className="font-mono-tech w-full border border-[#9fb0c2] px-2 py-1"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[#4e5e70]">memoryMb</span>
                <input
                  type="number"
                  min={128}
                  step={128}
                  value={config.ceilings.memoryMb}
                  onChange={(e) => setConfig({ ...config, ceilings: { ...config.ceilings, memoryMb: Number(e.target.value) } })}
                  className="font-mono-tech w-full border border-[#9fb0c2] px-2 py-1"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[#4e5e70]">pidsLimit</span>
                <input
                  type="number"
                  min={32}
                  value={config.ceilings.pidsLimit}
                  onChange={(e) => setConfig({ ...config, ceilings: { ...config.ceilings, pidsLimit: Number(e.target.value) } })}
                  className="font-mono-tech w-full border border-[#9fb0c2] px-2 py-1"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-[#4e5e70]">timeoutSec</span>
                <input
                  type="number"
                  min={10}
                  value={config.ceilings.timeoutSec}
                  onChange={(e) => setConfig({ ...config, ceilings: { ...config.ceilings, timeoutSec: Number(e.target.value) } })}
                  className="font-mono-tech w-full border border-[#9fb0c2] px-2 py-1"
                />
              </label>
              <label className="col-span-2 block space-y-1">
                <span className="text-[#4e5e70]">maxConcurrentPerWorkspace</span>
                <input
                  type="number"
                  min={1}
                  value={config.ceilings.maxConcurrentPerWorkspace}
                  onChange={(e) =>
                    setConfig({
                      ...config,
                      ceilings: { ...config.ceilings, maxConcurrentPerWorkspace: Number(e.target.value) },
                    })
                  }
                  className="font-mono-tech w-full border border-[#9fb0c2] px-2 py-1"
                />
              </label>
            </div>
          </section>

          {/* Grants & Egress */}
          <section className="sheet p-4 space-y-3">
            <h3 className="m-0 text-sm font-semibold text-[#17212b]">Security Grants</h3>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={config.grants.allowSubscriptionAuth}
                onChange={(e) =>
                  setConfig({ ...config, grants: { ...config.grants, allowSubscriptionAuth: e.target.checked } })
                }
              />
              Allow subscription CLI auth (<code>authMode: subscription</code>)
            </label>

            <div className="space-y-1.5">
              <span className="font-medium text-[#17212b]">Egress Host Allowlist</span>
              <div className="flex flex-wrap gap-1.5">
                {config.grants.egressAllowlist.map((host) => (
                  <span key={host} className="pill pill-signal">
                    {host}
                    <button
                      type="button"
                      className="ml-1 cursor-pointer"
                      onClick={() =>
                        setConfig({
                          ...config,
                          grants: {
                            ...config.grants,
                            egressAllowlist: config.grants.egressAllowlist.filter((h) => h !== host),
                          },
                        })
                      }
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={newEgress}
                  onChange={(e) => setNewEgress(e.target.value)}
                  placeholder="api.example.com"
                  className="font-mono-tech flex-1 border border-[#9fb0c2] px-2 py-1"
                />
                <button
                  type="button"
                  className="btn px-2 py-1"
                  onClick={() => {
                    const h = newEgress.trim().toLowerCase();
                    if (!h || config.grants.egressAllowlist.includes(h)) return;
                    setConfig({
                      ...config,
                      grants: { ...config.grants, egressAllowlist: [...config.grants.egressAllowlist, h] },
                    });
                    setNewEgress("");
                  }}
                >
                  <Plus size={12} /> Add Host
                </button>
              </div>
            </div>

            <div className="pt-2 border-t border-[#e4eaf0] space-y-2">
              <h3 className="m-0 text-sm font-semibold text-[#17212b]">Visual Validation</h3>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={config.visual.enabled}
                  onChange={(e) => setConfig({ ...config, visual: { ...config.visual, enabled: e.target.checked } })}
                />
                Enable Playwright visual gate
              </label>
            </div>
          </section>

          {/* Runtime & Image Aliases */}
          <section className="sheet p-4 space-y-3">
            <h3 className="m-0 text-sm font-semibold text-[#17212b]">Container Runtime, Git Mode &amp; Image Aliases</h3>
            <div className="space-y-1.5 border border-[#d0d9e2] bg-[#f6f8fa] p-2.5">
              <div className="font-medium text-[#17212b]">Git Output Mode (Default)</div>
              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="radio"
                  name="gitMode"
                  checked={(config.runtime.gitMode ?? "worktree") === "worktree"}
                  onChange={() =>
                    setConfig({ ...config, runtime: { ...config.runtime, gitMode: "worktree" } })
                  }
                  className="mt-0.5"
                />
                <span>
                  <strong className="text-[#17212b]">Normal Git Worktree</strong>{" "}
                  <span className="pill pill-ok ml-1">default</span>
                  <span className="block text-[11px] text-[#4e5e70]">
                    Creates a real branch (<code className="font-mono-tech">ldca/&lt;taskId&gt;</code> or the container branch) and a native{" "}
                    <code className="font-mono-tech">git worktree</code> under <code className="font-mono-tech">&lt;workOutputDir or Logs &amp; Artifacts&gt;/&lt;workspace&gt;/worktrees/</code>{" "}
                    so changes (including unstaged patches) show up directly in VS Code, GitHub Desktop, and{" "}
                    <code className="font-mono-tech">git branch</code>. Your checked-out branch stays untouched.
                  </span>
                </span>
              </label>
              <label className="flex items-start gap-2 cursor-pointer pt-1">
                <input
                  type="radio"
                  name="gitMode"
                  checked={config.runtime.gitMode === "isolated-ref"}
                  onChange={() =>
                    setConfig({ ...config, runtime: { ...config.runtime, gitMode: "isolated-ref" } })
                  }
                  className="mt-0.5"
                />
                <span>
                  <strong className="text-[#17212b]">Isolated Review Ref</strong>{" "}
                  <span className="pill pill-muted ml-1">extra isolation</span>
                  <span className="block text-[11px] text-[#4e5e70]">
                    Imports committed <code className="font-mono-tech">HEAD</code> strictly into hidden{" "}
                    <code className="font-mono-tech">refs/ldca/&lt;taskId&gt;</code> (no branch or worktree created). Hidden from git GUIs until you run{" "}
                    <code className="font-mono-tech">git checkout -b</code>.
                  </span>
                </span>
              </label>
              <div className="text-[10px] text-[#4e5e70] pt-1">
                This is the default path for all workspaces. Individual issue templates can override workflow expectations via their guidelines/guardrails or acceptance criteria.
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <label className="block space-y-1">
                <span className="text-[#4e5e70]">preferred</span>
                <select
                  value={config.runtime.preferred}
                  onChange={(e) =>
                    setConfig({ ...config, runtime: { ...config.runtime, preferred: e.target.value as "podman" | "docker" } })
                  }
                  className="w-full border border-[#9fb0c2] bg-white px-2 py-1"
                >
                  <option value="podman">podman</option>
                  <option value="docker">docker</option>
                </select>
              </label>
              <label className="block space-y-1">
                <span className="text-[#4e5e70]">network</span>
                <input
                  type="text"
                  value={config.runtime.network}
                  onChange={(e) => setConfig({ ...config, runtime: { ...config.runtime, network: e.target.value } })}
                  className="font-mono-tech w-full border border-[#9fb0c2] px-2 py-1"
                />
              </label>
            </div>
            <div className="space-y-1.5">
              {Object.entries(config.runtime.images).map(([alias, ref]) => (
                <div key={alias} className="flex items-center gap-2 font-mono-tech text-[11px]">
                  <span className="w-24 font-semibold text-[#17212b]">{alias}</span>
                  <span className="flex-1 truncate border border-[#e4eaf0] bg-[#f6f8fa] px-2 py-1">{ref}</span>
                  <button
                    type="button"
                    className="btn btn-danger px-1.5 py-1"
                    onClick={() => {
                      const next = { ...config.runtime.images };
                      delete next[alias];
                      setConfig({ ...config, runtime: { ...config.runtime, images: next } });
                    }}
                  >
                    <Trash2 size={11} />
                  </button>
                </div>
              ))}
              <div className="flex gap-2">
                <input
                  type="text"
                  value={newImageAlias}
                  onChange={(e) => setNewImageAlias(e.target.value)}
                  placeholder="alias (e.g. relay)"
                  className="font-mono-tech w-28 border border-[#9fb0c2] px-2 py-1"
                />
                <input
                  type="text"
                  value={newImageRef}
                  onChange={(e) => setNewImageRef(e.target.value)}
                  placeholder="localhost/ldca-relay:local"
                  className="font-mono-tech flex-1 border border-[#9fb0c2] px-2 py-1"
                />
                <button
                  type="button"
                  className="btn px-2 py-1"
                  onClick={() => {
                    const a = newImageAlias.trim();
                    const r = newImageRef.trim();
                    if (!a || !r) return;
                    setConfig({
                      ...config,
                      runtime: { ...config.runtime, images: { ...config.runtime.images, [a]: r } },
                    });
                    setNewImageAlias("");
                    setNewImageRef("");
                  }}
                >
                  <Plus size={12} />
                </button>
              </div>
            </div>
          </section>

          {/* Daemon Label Priorities */}
          <section className="sheet p-4 space-y-3">
            <h3 className="m-0 text-sm font-semibold text-[#17212b]">Daemon Label Priority Overrides</h3>
            <div className="flex flex-wrap gap-1.5">
              {Object.entries(config.labelPriorities).map(([k, v]) => (
                <span key={k} className="pill pill-signal">
                  {k}: p{v}
                  <button
                    type="button"
                    className="ml-1 cursor-pointer"
                    onClick={() => {
                      const next = { ...config.labelPriorities };
                      delete next[k];
                      setConfig({ ...config, labelPriorities: next });
                    }}
                  >
                    ×
                  </button>
                </span>
              ))}
              {Object.keys(config.labelPriorities).length === 0 && (
                <span className="text-[#4e5e70]">Using built-in defaults (production-bug=0, bug=1, …).</span>
              )}
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                value={newLabelKey}
                onChange={(e) => setNewLabelKey(e.target.value)}
                placeholder="label name"
                className="font-mono-tech flex-1 border border-[#9fb0c2] px-2 py-1"
              />
              <input
                type="number"
                min={0}
                max={9}
                value={newLabelVal}
                onChange={(e) => setNewLabelVal(Math.min(9, Math.max(0, Number(e.target.value))))}
                className="font-mono-tech w-16 border border-[#9fb0c2] px-2 py-1"
              />
              <button
                type="button"
                className="btn px-2 py-1"
                onClick={() => {
                  const k = newLabelKey.trim().toLowerCase();
                  if (!k) return;
                  setConfig({ ...config, labelPriorities: { ...config.labelPriorities, [k]: newLabelVal } });
                  setNewLabelKey("");
                }}
              >
                <Plus size={12} /> Add
              </button>
            </div>
          </section>
        </div>
      )}

      {/* Harness Auth & CLI Setup Reference */}
      <section className="sheet p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="m-0 text-sm font-semibold text-[#17212b]">
              Agent &amp; Harness Auth Setup Reference
            </h3>
            <p className="m-0 text-[11px] text-[#4e5e70]">
              Replace <code className="font-mono-tech">&lt;ws&gt;</code> with your workspace slug.
              Check status with <code className="font-mono-tech">pnpm ldca auth status --workspace &lt;ws&gt;</code>, or add <code className="font-mono-tech">--expires-in &lt;sec&gt;</code> to track expiry.
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <code className="font-mono-tech bg-[#17212b] px-2 py-1 text-[10px] text-[#e6edf3]">
              pnpm build-images -- --agents
            </code>
            <button
              type="button"
              className="btn px-2 py-1 text-[10px]"
              onClick={() => void handleCopy("build-agents", "pnpm build-images -- --agents")}
            >
              {copiedKey === "build-agents" ? <Check size={10} /> : <Copy size={10} />}
              {copiedKey === "build-agents" ? "Copied" : "Copy"}
            </button>
          </div>
        </div>

        <div className="overflow-x-auto border border-[#d0d9e2]">
          <table className="w-full border-collapse text-left text-[11px]">
            <thead className="bg-[#f6f8fa] text-[#4e5e70]">
              <tr>
                <th className="border-b border-[#d0d9e2] px-2.5 py-2 font-semibold">Adapter</th>
                <th className="border-b border-[#d0d9e2] px-2.5 py-2 font-semibold">Own Plan (subscription)</th>
                <th className="border-b border-[#d0d9e2] px-2.5 py-2 font-semibold">API Key / Proxy (gateway-proxy)</th>
                <th className="border-b border-[#d0d9e2] px-2.5 py-2 font-semibold">Revoke / Notes</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#e4eaf0] bg-white">
              {ALL_HARNESS_AUTH_ADAPTERS.map((adapterId) => {
                const subSpec = getAgentAuthSpec(adapterId, adapterId, "subscription", "<ws>");
                const proxySpec = getAgentAuthSpec(adapterId, adapterId, "gateway-proxy", "<ws>");
                const hasPlan =
                  adapterId !== "antigravity-cli" && adapterId !== "openai-compatible";
                const hasProxy = adapterId !== "copilot-cli";
                const logoutCmd =
                  hasPlan && subSpec
                    ? subSpec.logoutCommand
                    : proxySpec?.logoutCommand ?? "";
                const noteText =
                  (hasPlan ? subSpec?.note : proxySpec?.note) ?? "";
                return (
                  <tr key={adapterId} className="align-top">
                    <td className="px-2.5 py-2 font-mono-tech font-semibold text-[#17212b] whitespace-nowrap">
                      {adapterId}
                    </td>
                    <td className="px-2.5 py-2 space-y-1">
                      {hasPlan && subSpec ? (
                        <>
                          {subSpec.setupCommand && (
                            <div className="flex items-center gap-1">
                              <span className="text-[10px] text-[#4e5e70]">1.</span>
                              <code className="font-mono-tech bg-[#f6f8fa] px-1 py-0.5 text-[10px]">
                                {subSpec.setupCommand}
                              </code>
                            </div>
                          )}
                          <div className="flex items-center gap-1">
                            <code className="font-mono-tech bg-[#17212b] px-1.5 py-0.5 text-[10px] text-[#e6edf3]">
                              {subSpec.loginCommand}
                            </code>
                            <button
                              type="button"
                              className="btn px-1.5 py-0.5 text-[10px] shrink-0"
                              onClick={() => void handleCopy(`${adapterId}-sub`, subSpec.loginCommand)}
                            >
                              {copiedKey === `${adapterId}-sub` ? <Check size={10} /> : <Copy size={10} />}
                            </button>
                          </div>
                        </>
                      ) : (
                        <span className="text-[#4e5e70]">
                          {adapterId === "antigravity-cli"
                            ? "Unavailable in containers (OS keyring)"
                            : "—"}
                        </span>
                      )}
                    </td>
                    <td className="px-2.5 py-2 space-y-1">
                      {hasProxy && proxySpec ? (
                        <div className="flex items-center gap-1">
                          <code className="font-mono-tech bg-[#17212b] px-1.5 py-0.5 text-[10px] text-[#e6edf3]">
                            {proxySpec.loginCommand}
                          </code>
                          <button
                            type="button"
                            className="btn px-1.5 py-0.5 text-[10px] shrink-0"
                            onClick={() => void handleCopy(`${adapterId}-proxy`, proxySpec.loginCommand)}
                          >
                            {copiedKey === `${adapterId}-proxy` ? <Check size={10} /> : <Copy size={10} />}
                          </button>
                        </div>
                      ) : (
                        <span className="text-[#4e5e70]">—</span>
                      )}
                    </td>
                    <td className="px-2.5 py-2 space-y-1 text-[#4e5e70]">
                      {logoutCmd && (
                        <div className="flex items-center gap-1">
                          <code className="font-mono-tech bg-[#f6f8fa] border border-[#e4eaf0] px-1 py-0.5 text-[10px] text-[#17212b]">
                            {logoutCmd}
                          </code>
                          <button
                            type="button"
                            className="btn px-1.5 py-0.5 text-[10px] shrink-0"
                            onClick={() => void handleCopy(`${adapterId}-logout`, logoutCmd)}
                          >
                            {copiedKey === `${adapterId}-logout` ? <Check size={10} /> : <Copy size={10} />}
                          </button>
                        </div>
                      )}
                      <div>{noteText}</div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
