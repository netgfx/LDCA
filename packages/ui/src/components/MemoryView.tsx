import { useCallback, useEffect, useState } from "react";
import {
  Archive,
  CheckCircle2,
  Database,
  Plus,
  RefreshCw,
  Search,
  Share2,
  Trash2,
} from "lucide-react";
import {
  api,
  type MemoriesResponse,
  type MemoryEntryView,
  type WorkspaceSummary,
} from "../api";

type KindFilter = "all" | "decision" | "gotcha" | "fact" | "command";
type StatusFilter = "all" | "active" | "pending" | "superseded" | "archived";

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtRelative(iso: string | null): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  const diffSec = Math.round((Date.now() - ms) / 1000);
  if (diffSec < 60) return `${Math.max(0, diffSec)}s ago`;
  if (diffSec < 3600) return `${Math.round(diffSec / 60)}m ago`;
  if (diffSec < 86_400) return `${Math.round(diffSec / 3600)}h ago`;
  return `${Math.round(diffSec / 86_400)}d ago`;
}

function statusPill(status: MemoryEntryView["status"]): string {
  switch (status) {
    case "active":
      return "pill pill-ok";
    case "pending":
      return "pill pill-warn";
    case "superseded":
      return "pill pill-signal";
    default:
      return "pill pill-muted";
  }
}

function kindPill(kind: MemoryEntryView["kind"]): string {
  switch (kind) {
    case "decision":
      return "pill pill-signal";
    case "gotcha":
      return "pill pill-warn";
    case "command":
      return "pill pill-ok";
    default:
      return "pill pill-muted";
  }
}

export function MemoryView({ workspaces }: { workspaces: WorkspaceSummary[] }) {
  const defaultScope = workspaces[0]?.id ?? "shared";
  const [scope, setScope] = useState<string>(defaultScope);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [searchInput, setSearchInput] = useState("");
  const [searchQuery, setSearchQuery] = useState("");

  const [data, setData] = useState<MemoriesResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const [showAdd, setShowAdd] = useState(false);
  const [addKind, setAddKind] = useState<MemoryEntryView["kind"]>("decision");
  const [addTitle, setAddTitle] = useState("");
  const [addTags, setAddTags] = useState("");
  const [addImportance, setAddImportance] = useState(3);
  const [addBody, setAddBody] = useState("");

  // Switch off missing workspace if user detached it.
  useEffect(() => {
    if (scope !== "shared" && workspaces.length > 0 && !workspaces.some((w) => w.id === scope || w.slug === scope)) {
      setScope(workspaces[0]!.id);
    }
  }, [workspaces, scope]);

  useEffect(() => {
    const t = window.setTimeout(() => setSearchQuery(searchInput.trim()), 200);
    return () => window.clearTimeout(t);
  }, [searchInput]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getMemories({
        scope,
        status: statusFilter,
        kind: kindFilter,
        q: searchQuery || undefined,
      });
      setData(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [scope, statusFilter, kindFilter, searchQuery]);

  useEffect(() => {
    void load();
  }, [load]);

  const runMutation = async (key: string, fn: () => Promise<void>, success: string) => {
    setBusyId(key);
    setError(null);
    setInfo(null);
    try {
      await fn();
      setInfo(success);
      setConfirmDeleteId(null);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    const tags = addTags
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    await runMutation(
      "create",
      async () => {
        const res = await api.createMemory({
          scope,
          kind: addKind,
          title: addTitle.trim(),
          body: addBody.trim(),
          tags,
          importance: addImportance,
        });
        setAddTitle("");
        setAddTags("");
        setAddBody("");
        setAddImportance(3);
        setShowAdd(false);
        setExpandedId(res.entry.id);
      },
      `Saved operator memory to ${scope === "shared" ? "shared" : data?.scopeLabel ?? scope}.`
    );
  };

  const metrics = data?.metrics;
  const maxKindCount = metrics
    ? Math.max(1, metrics.byKind.decision, metrics.byKind.gotcha, metrics.byKind.fact, metrics.byKind.command)
    : 1;
  const isSharedScope = scope === "shared";

  return (
    <div className="space-y-4">
      {/* Header & Scope Controls */}
      <section className="sheet p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-9 w-9 items-center justify-center border border-[#9ec5e5] bg-[#e9f2f9] text-[#0f5c99]">
              <Database size={18} />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="m-0 text-sm font-semibold text-[#17212b]">Persistent Memory</h2>
                {data && (
                  <>
                    <span className={data.config.enabled ? "pill pill-ok" : "pill pill-err"}>
                      {data.config.enabled ? "enabled" : "disabled"}
                    </span>
                    <span className="pill pill-muted font-mono-tech">
                      provider: {data.config.provider}
                    </span>
                    <span className={data.source === "daemon" ? "pill pill-signal" : "pill pill-muted"}>
                      {data.source === "daemon" ? "live daemon" : "offline sqlite"}
                    </span>
                    {data.config.allowShared ? (
                      <span className="pill pill-ok">shared enabled</span>
                    ) : (
                      <span className="pill pill-muted">shared off</span>
                    )}
                  </>
                )}
              </div>
              <p className="m-0 mt-0.5 text-xs text-[#4e5e70]">
                Cross-session knowledge shared across agent harnesses via{" "}
                <span className="font-mono-tech text-[#17212b]">/broker/memory/*</span> (no container image rebuild needed).
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-xs text-[#4e5e70]">
              Scope:
              <select
                className="border border-[#9fb0c2] bg-white px-2.5 py-1.5 text-xs text-[#17212b]"
                value={scope}
                onChange={(e) => {
                  setScope(e.target.value);
                  setExpandedId(null);
                  setConfirmDeleteId(null);
                }}
              >
                {workspaces.map((ws) => (
                  <option key={ws.id} value={ws.id}>
                    {ws.slug} ({ws.id.slice(-6)})
                  </option>
                ))}
                <option value="shared">shared (cross-workspace)</option>
              </select>
            </label>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setShowAdd((v) => !v)}
            >
              <Plus size={14} /> Add Memory
            </button>
            <button
              type="button"
              className="btn"
              disabled={loading}
              onClick={() => void load()}
            >
              <RefreshCw size={13} className={loading ? "animate-spin" : ""} /> Refresh
            </button>
          </div>
        </div>
      </section>

      {error && (
        <div className="border border-[#e2b0b3] bg-[#fdeeee] px-4 py-2.5 text-xs text-[#a4262c]">
          {error}
        </div>
      )}
      {info && (
        <div className="border border-[#b4dccb] bg-[#e8f5ef] px-4 py-2.5 text-xs text-[#166b4f]">
          {info}
        </div>
      )}

      {/* Metrics Strip */}
      {metrics && (
        <section className="grid gap-3 md:grid-cols-2 lg:grid-cols-5">
          {/* Card 1: Total & Status Breakdown */}
          <div className="sheet p-3.5">
            <div className="font-mono-tech text-[10px] font-semibold uppercase tracking-wider text-[#4e5e70]">
              Entries in Scope
            </div>
            <div className="mt-1 text-2xl font-semibold text-[#17212b]">{metrics.total}</div>
            <div className="mt-2 flex flex-wrap gap-1">
              <span className="pill pill-ok">{metrics.byStatus.active} active</span>
              <span className={metrics.byStatus.pending > 0 ? "pill pill-warn" : "pill pill-muted"}>
                {metrics.byStatus.pending} pending
              </span>
              <span className="pill pill-muted">{metrics.byStatus.superseded} old</span>
              <span className="pill pill-muted">{metrics.byStatus.archived} arch</span>
            </div>
          </div>

          {/* Card 2: Byte Footprint */}
          <div className="sheet p-3.5">
            <div className="font-mono-tech text-[10px] font-semibold uppercase tracking-wider text-[#4e5e70]">
              Storage Size
            </div>
            <div className="mt-1 text-2xl font-semibold text-[#17212b]">
              {fmtBytes(metrics.totalBytes)}
            </div>
            <div className="mt-2 space-y-0.5 text-[11px] text-[#4e5e70]">
              <div>Active: <span className="font-mono-tech text-[#17212b]">{fmtBytes(metrics.activeBytes)}</span></div>
              <div>
                Avg body:{" "}
                <span className="font-mono-tech text-[#17212b]">{fmtBytes(metrics.avgBodyBytes)}</span>{" "}
                <span className="text-[#7c8c9c]">/ {fmtBytes(data.config.limits.maxBodyBytes)} max</span>
              </div>
            </div>
          </div>

          {/* Card 3: Capacity & Limits */}
          <div className="sheet p-3.5">
            <div className="font-mono-tech text-[10px] font-semibold uppercase tracking-wider text-[#4e5e70]">
              Active Capacity
            </div>
            <div className="mt-1 flex items-baseline gap-1.5">
              <span className="text-2xl font-semibold text-[#17212b]">{metrics.capacityUsed}</span>
              <span className="font-mono-tech text-xs text-[#4e5e70]">/ {metrics.capacityMax}</span>
            </div>
            <div className="mt-2 h-2 w-full bg-[#e6ecf2]">
              <div
                className="h-full transition-all"
                style={{
                  width: `${metrics.capacityPct}%`,
                  background: metrics.capacityPct >= 90 ? "#c45112" : "#0f5c99",
                }}
              />
            </div>
            <div className="mt-1.5 text-[11px] text-[#4e5e70]">
              {metrics.capacityPct}% · cap {data.config.limits.maxWritesPerTask} writes/task · idx {data.config.limits.indexLimit}
            </div>
          </div>

          {/* Card 4: Breakdown by Kind */}
          <div className="sheet p-3.5">
            <div className="font-mono-tech mb-2 text-[10px] font-semibold uppercase tracking-wider text-[#4e5e70]">
              By Kind
            </div>
            <div className="space-y-1.5 text-[11px]">
              {(
                [
                  ["decision", "#0f5c99"],
                  ["gotcha", "#c45112"],
                  ["fact", "#4e5e70"],
                  ["command", "#166b4f"],
                ] as const
              ).map(([kind, color]) => {
                const count = metrics.byKind[kind];
                const pct = Math.round((count / maxKindCount) * 100);
                return (
                  <div key={kind} className="grid grid-cols-[62px_1fr_22px] items-center gap-2">
                    <span className="font-mono-tech text-[#17212b]">{kind}</span>
                    <div className="h-1.5 bg-[#e6ecf2]">
                      <div className="h-full" style={{ width: `${pct}%`, background: color }} />
                    </div>
                    <span className="font-mono-tech text-right text-[#4e5e70]">{count}</span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Card 5: Retrieval & Trust */}
          <div className="sheet p-3.5">
            <div className="font-mono-tech text-[10px] font-semibold uppercase tracking-wider text-[#4e5e70]">
              Reads &amp; Trust
            </div>
            <div className="mt-1 flex items-baseline gap-2">
              <span className="text-2xl font-semibold text-[#17212b]">{metrics.totalUseCount}</span>
              <span className="text-[11px] text-[#4e5e70]">total retrievals</span>
            </div>
            <div className="mt-2 flex flex-wrap gap-1">
              <span className="pill pill-muted">{metrics.byTrust.agent} agent</span>
              <span className="pill pill-signal">{metrics.byTrust.operator} operator</span>
            </div>
            <div className="mt-1.5 text-[11px] text-[#4e5e70]">
              Last updated: <span className="font-mono-tech text-[#17212b]">{fmtRelative(metrics.latestUpdatedAt)}</span>
            </div>
          </div>
        </section>
      )}

      {/* Pending Quarantine Alert */}
      {metrics && metrics.byStatus.pending > 0 && statusFilter !== "pending" && (
        <div className="flex flex-wrap items-center justify-between gap-2 border border-[#e7c98f] bg-[#fdf5e4] px-4 py-2.5 text-xs text-[#8f5300]">
          <span>
            <strong>{metrics.byStatus.pending}</strong> untrusted memory{" "}
            {metrics.byStatus.pending === 1 ? "entry" : "entries"} (e.g. webhook-triggered) awaiting review before agents can retrieve them.
          </span>
          <button
            type="button"
            className="btn text-xs"
            onClick={() => setStatusFilter("pending")}
          >
            Review Pending
          </button>
        </div>
      )}

      {/* Top Retrieved Strip */}
      {metrics && metrics.topUsed.length > 0 && (
        <section className="sheet p-3.5">
          <div className="font-mono-tech mb-2 text-[10px] font-semibold uppercase tracking-wider text-[#4e5e70]">
            Most Retrieved Active Memories
          </div>
          <div className="flex flex-wrap gap-2">
            {metrics.topUsed.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  setStatusFilter("all");
                  setKindFilter("all");
                  setExpandedId(t.id);
                }}
                className="flex cursor-pointer items-center gap-2 border border-[#d0d9e2] bg-[#f6f8fa] px-2.5 py-1 text-xs text-[#17212b] hover:border-[#0f5c99]"
              >
                <span className={kindPill(t.kind)}>{t.kind}</span>
                <span className="max-w-[260px] truncate">{t.title}</span>
                <span className="font-mono-tech text-[11px] font-semibold text-[#0f5c99]">
                  ×{t.useCount}
                </span>
              </button>
            ))}
          </div>
        </section>
      )}

      {/* Inline Add Operator Memory Form */}
      {showAdd && (
        <form onSubmit={(e) => void handleAdd(e)} className="sheet p-4 space-y-3 border-t-2 border-t-[#0f5c99]">
          <div className="flex items-center justify-between">
            <h3 className="m-0 text-xs font-semibold uppercase tracking-wider text-[#0f5c99]">
              Add Operator Memory ({isSharedScope ? "shared" : data?.scopeLabel ?? scope})
            </h3>
            <span className="text-[11px] text-[#4e5e70]">
              Saved as <strong>trust=operator</strong> · never auto-evicted · secret gate still enforced
            </span>
          </div>
          <div className="grid gap-3 md:grid-cols-4">
            <label className="text-xs text-[#4e5e70]">
              Kind
              <select
                className="mt-1 w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5 text-xs text-[#17212b]"
                value={addKind}
                onChange={(e) => setAddKind(e.target.value as MemoryEntryView["kind"])}
              >
                <option value="decision">decision</option>
                <option value="gotcha">gotcha</option>
                <option value="fact">fact</option>
                <option value="command">command</option>
              </select>
            </label>
            <label className="text-xs text-[#4e5e70] md:col-span-2">
              Title (one specific sentence)
              <input
                type="text"
                required
                minLength={3}
                maxLength={200}
                className="mt-1 w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5 text-xs text-[#17212b]"
                placeholder="e.g., Always run pnpm exec tsx scripts/pseudo-locale.ts after editing en.json"
                value={addTitle}
                onChange={(e) => setAddTitle(e.target.value)}
              />
            </label>
            <label className="text-xs text-[#4e5e70]">
              Importance (1–5)
              <input
                type="number"
                min={1}
                max={5}
                className="mt-1 w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5 text-xs text-[#17212b]"
                value={addImportance}
                onChange={(e) => setAddImportance(Number(e.target.value) || 3)}
              />
            </label>
          </div>
          <label className="block text-xs text-[#4e5e70]">
            Tags (comma-separated)
            <input
              type="text"
              className="mt-1 w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5 text-xs text-[#17212b]"
              placeholder="sqlite, build, windows"
              value={addTags}
              onChange={(e) => setAddTags(e.target.value)}
            />
          </label>
          <label className="block text-xs text-[#4e5e70]">
            Body (what is true, why, and where it applies — no secrets or emails)
            <textarea
              required
              rows={4}
              className="mt-1 w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5 font-mono-tech text-xs text-[#17212b]"
              placeholder="Record durable rationale, invariants, root causes, or exact commands..."
              value={addBody}
              onChange={(e) => setAddBody(e.target.value)}
            />
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn" onClick={() => setShowAdd(false)}>
              Cancel
            </button>
            <button type="submit" className="btn btn-primary" disabled={busyId === "create"}>
              {busyId === "create" ? "Saving…" : "Save Memory"}
            </button>
          </div>
        </form>
      )}

      {/* Search & Filters */}
      <section className="sheet p-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1">
            {(["all", "active", "pending", "superseded", "archived"] as const).map((st) => (
              <button
                key={st}
                type="button"
                onClick={() => setStatusFilter(st)}
                className={`cursor-pointer border px-2.5 py-1 text-xs font-medium ${
                  statusFilter === st
                    ? "border-[#0f5c99] bg-[#e9f2f9] text-[#0f5c99]"
                    : "border-[#d0d9e2] bg-white text-[#4e5e70] hover:bg-[#f6f8fa]"
                }`}
              >
                {st}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              className="border border-[#9fb0c2] bg-white px-2 py-1 text-xs text-[#17212b]"
              value={kindFilter}
              onChange={(e) => setKindFilter(e.target.value as KindFilter)}
            >
              <option value="all">all kinds</option>
              <option value="decision">decision</option>
              <option value="gotcha">gotcha</option>
              <option value="fact">fact</option>
              <option value="command">command</option>
            </select>
            <div className="relative">
              <Search size={13} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-[#4e5e70]" />
              <input
                type="text"
                className="w-60 border border-[#9fb0c2] bg-white py-1 pl-7 pr-2 text-xs text-[#17212b]"
                placeholder="Search title, body, tag, id…"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
              />
            </div>
          </div>
        </div>
      </section>

      {/* Entries Table / Accordion */}
      <section className="sheet divide-y divide-[#d0d9e2]">
        {!data || data.entries.length === 0 ? (
          <div className="p-8 text-center text-xs text-[#4e5e70]">
            {loading
              ? "Loading memories…"
              : "No memories match this scope and filter. Agents save durable discoveries automatically during runs, or add one manually above."}
          </div>
        ) : (
          data.entries.map((entry) => {
            const expanded = expandedId === entry.id;
            const busy = busyId === entry.id;
            return (
              <div key={entry.id} className="p-3.5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => setExpandedId(expanded ? null : entry.id)}
                    className="flex-1 cursor-pointer text-left"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className={statusPill(entry.status)}>{entry.status}</span>
                      <span className={kindPill(entry.kind)}>{entry.kind}</span>
                      <span className={entry.trust === "operator" ? "pill pill-signal" : "pill pill-muted"}>
                        {entry.trust}
                      </span>
                      <span className="font-mono-tech text-[11px] text-[#4e5e70]">
                        imp={entry.importance} · use={entry.useCount} · {fmtBytes(entry.bodyBytes)}
                      </span>
                    </div>
                    <div className="mt-1.5 text-sm font-medium text-[#17212b]">{entry.title}</div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 font-mono-tech text-[11px] text-[#4e5e70]">
                      <span>{entry.id}</span>
                      <span>· {fmtRelative(entry.updatedAt)}</span>
                      {entry.source.agent && <span>· {entry.source.agent}</span>}
                      {entry.source.trigger && <span>· {entry.source.trigger}</span>}
                      {entry.tags.map((tag) => (
                        <span key={tag} className="bg-[#eef2f6] px-1.5 py-0.5 text-[#17212b]">
                          #{tag}
                        </span>
                      ))}
                    </div>
                  </button>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {!isSharedScope && entry.status === "pending" && (
                      <button
                        type="button"
                        className="btn text-xs"
                        disabled={busy}
                        onClick={() =>
                          void runMutation(
                            entry.id,
                            () => api.promoteMemory(entry.id, scope).then(() => {}),
                            `Promoted ${entry.id} to active.`
                          )
                        }
                      >
                        <CheckCircle2 size={13} /> Promote
                      </button>
                    )}
                    {!isSharedScope && entry.status === "active" && (
                      <button
                        type="button"
                        className="btn text-xs"
                        disabled={busy}
                        onClick={() =>
                          void runMutation(
                            entry.id,
                            () => api.shareMemory(entry.id, scope).then(() => {}),
                            `Shared ${entry.id} to global shared scope.`
                          )
                        }
                      >
                        <Share2 size={13} /> Share
                      </button>
                    )}
                    {entry.status !== "archived" && (
                      <button
                        type="button"
                        className="btn text-xs"
                        disabled={busy}
                        onClick={() =>
                          void runMutation(
                            entry.id,
                            () => api.archiveMemory(entry.id, scope).then(() => {}),
                            `Archived ${entry.id}.`
                          )
                        }
                      >
                        <Archive size={13} /> Archive
                      </button>
                    )}
                    {confirmDeleteId === entry.id ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-danger text-xs"
                          disabled={busy}
                          onClick={() =>
                            void runMutation(
                              entry.id,
                              () => api.deleteMemory(entry.id, scope).then(() => {}),
                              `Permanently deleted ${entry.id}.`
                            )
                          }
                        >
                          Confirm Delete
                        </button>
                        <button
                          type="button"
                          className="btn text-xs"
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          Cancel
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-danger text-xs"
                        disabled={busy}
                        onClick={() => setConfirmDeleteId(entry.id)}
                        title="Hard delete permanently (e.g. secret cleanup)"
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                </div>

                {expanded && (
                  <div className="mt-3 border border-[#d0d9e2] bg-[#f6f8fa] p-3">
                    <pre className="m-0 whitespace-pre-wrap break-words font-mono-tech text-xs text-[#17212b]">
                      {entry.body}
                    </pre>
                    <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 border-t border-[#d0d9e2] pt-2 font-mono-tech text-[11px] text-[#4e5e70]">
                      <span>scope: {entry.scope}</span>
                      {entry.source.taskId && <span>task: {entry.source.taskId}</span>}
                      {entry.supersedesId && <span>supersedes: {entry.supersedesId}</span>}
                      <span>hash: {entry.contentHash.slice(0, 16)}…</span>
                      <span>created: {entry.createdAt}</span>
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </section>
    </div>
  );
}
