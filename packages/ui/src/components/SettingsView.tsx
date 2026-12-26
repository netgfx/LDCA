import { useCallback, useEffect, useState } from "react";
import { Check, Plus, RefreshCw, Trash2 } from "lucide-react";
import { api, type DaemonSettingsResponse } from "../api";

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
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);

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
            <h3 className="m-0 text-sm font-semibold text-[#17212b]">Container Runtime &amp; Image Aliases</h3>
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
    </div>
  );
}
