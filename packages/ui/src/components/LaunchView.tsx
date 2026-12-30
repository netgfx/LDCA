import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Play,
  RefreshCw,
  Send,
  ShieldAlert,
  Webhook,
} from "lucide-react";
import { api, type LaunchContext, type WorkspaceSummary } from "../api";
import { diagnoseLdcaIssue } from "../diagnostics";
import { AgentAuthBanner } from "./AgentAuthBanner";
import { DiagnosticCards } from "./DiagnosticCards";
import { VaultTokenModal } from "./VaultTokenModal";

interface LaunchViewProps {
  workspace: WorkspaceSummary;
  initialTab?: "task" | "webhooks";
  onBack: () => void;
}

const COMMON_LABELS = [
  "production-bug",
  "bug",
  "security",
  "high",
  "enhancement",
  "docs",
  "low",
];

function computePriority(
  base: number,
  labels: string[],
  ctx: LaunchContext | null
): number {
  if (!ctx) return base;
  const table: Record<string, number> = {
    ...ctx.builtInLabelPriorities,
    ...ctx.daemonLabelPriorities,
    ...ctx.workspaceLabelPriorities,
  };
  let best = base;
  for (const label of labels) {
    const mapped = table[label.trim().toLowerCase()];
    if (mapped !== undefined && mapped < best) best = mapped;
  }
  return Math.min(9, Math.max(0, best));
}

function generateRandomSecretHex(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function slugifyHookId(raw: string): string {
  return (
    raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "task"
  );
}

export function LaunchView({ workspace, initialTab = "task", onBack }: LaunchViewProps) {
  const [subTab, setSubTab] = useState<"task" | "webhooks">(initialTab);
  const [ctx, setCtx] = useState<LaunchContext | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [infoMsg, setInfoMsg] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [vaultModal, setVaultModal] = useState<{
    mcpName: string;
    helperNote?: string;
    cliCommand?: string;
  } | null>(null);

  // Tab 1 — Task Launcher
  const [title, setTitle] = useState("");
  const [prompt, setPrompt] = useState("");
  const [agent, setAgent] = useState("demo-builder");
  const [labels, setLabels] = useState<string[]>([]);
  const [customLabel, setCustomLabel] = useState("");
  const [verifyKind, setVerifyKind] = useState<"html-artifact" | "none">("html-artifact");
  const [requiredFile, setRequiredFile] = useState("ldca-stack-overview.html");
  const [requiredTermsText, setRequiredTermsText] = useState("LDCA");
  const [visual, setVisual] = useState(true);
  const [approvalRequired, setApprovalRequired] = useState(false);
  const [queuedResult, setQueuedResult] = useState<{ filename: string; filePath: string; priority: number; daemonRunning: boolean } | null>(null);

  // Tab 2 — Webhooks
  const [provider, setProvider] = useState<"github" | "gitlab" | "generic">("github");
  const [hookId, setHookId] = useState("github");
  const [targetLabel, setTargetLabel] = useState("agent-ready");
  const [cooldownMs, setCooldownMs] = useState(300_000);
  const [hookAgent, setHookAgent] = useState("claude-code");
  const [hookApproval, setHookApproval] = useState(true);
  const [githubActions, setGithubActions] = useState<Array<"labeled" | "opened" | "edited">>([
    "labeled",
    "opened",
    "edited",
  ]);
  const hydratedHookRuleRef = useRef(false);
  const [secretDraft, setSecretDraft] = useState("");
  const [savedSecret, setSavedSecret] = useState<string | null>(null);
  const [secretVisible, setSecretVisible] = useState(false);
  const [loadingSecret, setLoadingSecret] = useState(false);
  const loadedSecretHookRef = useRef<string | null>(null);
  const [replyTokenDraft, setReplyTokenDraft] = useState("");
  const [tunnelBaseUrl, setTunnelBaseUrl] = useState(() => {
    try {
      return window.localStorage.getItem("ldca_tunnel_base_url") ?? "";
    } catch {
      return "";
    }
  });
  const [tunnelTab, setTunnelTab] = useState<"quick" | "named" | "ngrok">("quick");
  const [pingResult, setPingResult] = useState<{
    ok: boolean;
    status: number;
    targetUrl: string;
    response?: unknown;
    error?: string;
  } | null>(null);

  const load = useCallback(async () => {
    setErrorMsg(null);
    try {
      const data = await api.getLaunchContext(workspace.id);
      setCtx(data);
      const allowed = data.allowedInboxAgents ?? data.agents;
      setAgent(allowed.includes(data.defaults.agent) ? data.defaults.agent : (allowed[0] ?? data.defaults.agent));
      setVerifyKind(data.defaults.verify.kind);
      setRequiredFile(data.defaults.verify.requiredFile);
      setRequiredTermsText(data.defaults.verify.requiredTerms.join(", "));
      setVisual(data.defaults.verify.visual);
      setHookAgent(data.agents.includes("claude-code") ? "claude-code" : (data.agents[0] ?? "demo-builder"));
      if (!hydratedHookRuleRef.current) {
        hydratedHookRuleRef.current = true;
        const ghRule = data.rules.find((r) => r.id === "github-labeled-issue");
        if (ghRule) {
          setCooldownMs(ghRule.cooldownMs);
          setHookApproval(ghRule.approvalRequired);
          if (ghRule.defaultAgent && data.agents.includes(ghRule.defaultAgent)) {
            setHookAgent(ghRule.defaultAgent);
          }
          const lblObj = ghRule.match["issue.labels"] as { has?: unknown; contains?: unknown } | undefined;
          const lblVal =
            typeof ghRule.match["label.name"] === "string"
              ? ghRule.match["label.name"]
              : typeof lblObj?.has === "string"
                ? lblObj.has
                : typeof lblObj?.contains === "string"
                  ? lblObj.contains
                  : null;
          if (lblVal) setTargetLabel(lblVal);
          const act = ghRule.match.action;
          const allowed = new Set(["labeled", "opened", "edited"]);
          if (typeof act === "string" && allowed.has(act)) {
            setGithubActions([act as "labeled" | "opened" | "edited"]);
          } else if (act && typeof act === "object" && !Array.isArray(act) && Array.isArray((act as { in?: unknown[] }).in)) {
            const parsed = (act as { in: unknown[] }).in.filter(
              (x): x is "labeled" | "opened" | "edited" => typeof x === "string" && allowed.has(x)
            );
            if (parsed.length > 0) setGithubActions(parsed);
          }
        }
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [workspace.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1800);
    } catch {
      try {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        setCopiedKey(key);
        window.setTimeout(() => setCopiedKey(null), 1800);
      } catch {
        setErrorMsg("Clipboard unavailable; select and copy the text manually.");
      }
    }
  };

  const agentOptions = useMemo(() => {
    if (!ctx) return [agent];
    return ctx.allowedInboxAgents && ctx.allowedInboxAgents.length > 0
      ? ctx.allowedInboxAgents
      : ctx.agents;
  }, [agent, ctx]);

  const effectivePriority = useMemo(() => {
    const inboxRule = ctx?.rules.find((r) => r.enabled && r.source === "fs:inbox");
    const base = inboxRule?.priority ?? ctx?.defaults.priority ?? 5;
    return computePriority(base, labels, ctx);
  }, [ctx, labels]);

  const normalizedHookId = hookId.trim() ? slugifyHookId(hookId) : provider;
  const hookPath = `/w/${workspace.id}/hooks/${normalizedHookId}`;
  const webhookUrl = `${ctx?.hooksBaseUrl ?? "http://127.0.0.1:4311"}${hookPath}`;
  const trimmedTunnel = tunnelBaseUrl.trim().replace(/\/+$/, "");
  const publicPayloadUrl = trimmedTunnel ? `${trimmedTunnel}${hookPath}` : "";
  const isHookConfigured = Boolean(ctx?.hooks[hookId] ?? ctx?.hooks[normalizedHookId]);
  const hasHookSecret = Boolean(ctx?.hookSecrets[normalizedHookId]?.present);
  const ctxLoaded = ctx !== null;
  const secretDirty = secretDraft.trim().length > 0 && secretDraft.trim() !== (savedSecret ?? "");

  useEffect(() => {
    if (!ctxLoaded) return;
    if (!hasHookSecret) {
      if (loadedSecretHookRef.current !== null) {
        loadedSecretHookRef.current = null;
        setSavedSecret(null);
        setSecretDraft("");
      }
      setLoadingSecret(false);
      return;
    }
    if (loadedSecretHookRef.current === normalizedHookId) {
      return;
    }

    let cancelled = false;
    setLoadingSecret(true);
    setSavedSecret(null);
    setSecretDraft("");
    void api
      .revealHookSecret(workspace.id, { hookId: normalizedHookId })
      .then((res) => {
        if (cancelled) return;
        loadedSecretHookRef.current = res.hookId;
        setSavedSecret(res.secret);
        setSecretDraft(res.secret);
      })
      .catch((err) => {
        if (cancelled) return;
        setErrorMsg(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (!cancelled) setLoadingSecret(false);
      });

    return () => {
      cancelled = true;
    };
  }, [workspace.id, ctxLoaded, normalizedHookId, hasHookSecret]);

  const handleQueueTask = async () => {
    setBusy(true);
    setErrorMsg(null);
    setInfoMsg(null);
    setQueuedResult(null);
    try {
      const res = await api.queueTask(workspace.id, {
        title,
        prompt,
        agent,
        labels,
        verify: {
          kind: verifyKind,
          requiredFile: requiredFile.trim() || "ldca-stack-overview.html",
          requiredTerms: requiredTermsText
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
          visual,
        },
        approvalRequired,
      });
      setQueuedResult(res);
      setTitle("");
      setPrompt("");
      setInfoMsg(`Queued ${res.filename} (p${res.priority}) into inbox.`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveHook = async () => {
    setBusy(true);
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const res = await api.configureHook(workspace.id, {
        provider,
        hookId,
        label: targetLabel,
        cooldownMs,
        defaultAgent: hookAgent,
        approvalRequired: hookApproval,
        ...(provider === "github" ? { githubActions } : {}),
      });
      setInfoMsg(`Saved hook "${res.hookId}" and rule "${res.ruleId}" to ldca.yaml.`);
      await load();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveSecret = async () => {
    const trimmed = secretDraft.trim();
    if (!trimmed) {
      setErrorMsg("Generate or paste a webhook secret before saving.");
      return;
    }
    setBusy(true);
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const saved = await api.saveHookSecret(workspace.id, { hookId: normalizedHookId, secret: trimmed });
      loadedSecretHookRef.current = saved.hookId;
      setSavedSecret(trimmed);
      setSecretDraft(trimmed);
      setInfoMsg(
        `Encrypted hook secret saved in vault as hook:${saved.hookId}. It stays masked and copyable below.`
      );
      await load();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCopySecret = async () => {
    let valueToCopy = secretDraft;
    if (!valueToCopy && hasHookSecret) {
      setLoadingSecret(true);
      setErrorMsg(null);
      try {
        const res = await api.revealHookSecret(workspace.id, { hookId: normalizedHookId });
        loadedSecretHookRef.current = res.hookId;
        setSavedSecret(res.secret);
        setSecretDraft(res.secret);
        valueToCopy = res.secret;
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
        return;
      } finally {
        setLoadingSecret(false);
      }
    }
    if (!valueToCopy) return;
    await copyText("sec", valueToCopy);
  };

  const handleTestPing = async () => {
    setBusy(true);
    setErrorMsg(null);
    setPingResult(null);
    try {
      const res = await api.testHook(workspace.id, { hookId, label: targetLabel });
      setPingResult(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const tunnelQuickCmd = "cloudflared tunnel --url http://127.0.0.1:4311";
  const tunnelNamedCmd = [
    "cloudflared tunnel login",
    "cloudflared tunnel create ldca-hooks",
    "cloudflared tunnel route dns ldca-hooks hooks.yourdomain.com",
    "cloudflared tunnel run --url http://127.0.0.1:4311 ldca-hooks",
  ].join("\n");
  const tunnelNgrokCmd = "ngrok http 4311";

  const githubIssueTemplateYaml = [
    `name: "LDCA Agent Task"`,
    `description: "Create a structured task for LDCA (triggers automatically when labeled ${targetLabel})"`,
    `title: "[LDCA] "`,
    `labels: ["${targetLabel}"]`,
    `body:`,
    `  - type: markdown`,
    `    attributes:`,
    `      value: |`,
    `        This issue triggers LDCA when the \`${targetLabel}\` label is applied.`,
    `        Priority labels: \`production-bug\`/\`p0\` (highest), \`bug\`/\`security\`/\`p1\`, \`high\`/\`p2\`, \`enhancement\`/\`p3\`, \`docs\` (7), \`low\` (9).`,
    `  - type: dropdown`,
    `    id: area`,
    `    attributes:`,
    `      label: "Area / Scope"`,
    `      options:`,
    `        - "Bug fix"`,
    `        - "Feature / Enhancement"`,
    `        - "Tests / Verification"`,
    `        - "Refactor / Chore"`,
    `        - "Docs"`,
    `    validations:`,
    `      required: true`,
    `  - type: textarea`,
    `    id: goal`,
    `    attributes:`,
    `      label: "Task Description & Context"`,
    `      description: "What should LDCA investigate and change?"`,
    `      placeholder: "Describe the expected behavior, affected files, and reproduction steps if applicable."`,
    `    validations:`,
    `      required: true`,
    `  - type: textarea`,
    `    id: acceptance`,
    `    attributes:`,
    `      label: "Acceptance Criteria"`,
    `      placeholder: "- [ ] Tests pass\\n- [ ] Typecheck and lint pass"`,
    `    validations:`,
    `      required: true`,
    `  - type: textarea`,
    `    id: constraints`,
    `    attributes:`,
    `      label: "Constraints (Optional)"`,
    `      placeholder: "Files not to touch, branch/PR notes, etc."`,
  ].join("\n") + "\n";

  const gitlabIssueTemplateMd = [
    `## Task Description & Context`,
    ``,
    `<!-- What should LDCA investigate and change? -->`,
    ``,
    `## Area / Scope`,
    ``,
    `- [ ] Bug fix`,
    `- [ ] Feature / Enhancement`,
    `- [ ] Tests / Verification`,
    `- [ ] Refactor / Chore`,
    `- [ ] Docs`,
    ``,
    `## Acceptance Criteria`,
    ``,
    `- [ ] Tests pass`,
    `- [ ] Typecheck and lint pass`,
    ``,
    `## Constraints (Optional)`,
    ``,
    `<!-- Files not to touch, branch/MR notes, etc. -->`,
    ``,
    `/label ~"${targetLabel}"`,
    `<!-- Priority labels: production-bug / p0 (highest), bug / security / p1, high / p2, enhancement / p3, docs (7), low (9) -->`,
  ].join("\n") + "\n";

  const handleWriteIssueTemplate = async (targetProvider: "github" | "gitlab") => {
    setBusy(true);
    setErrorMsg(null);
    setInfoMsg(null);
    try {
      const res = await api.writeIssueTemplate(workspace.id, {
        provider: targetProvider,
        filename: targetProvider === "gitlab" ? "ldca-task.md" : "ldca-task.yml",
        content: targetProvider === "gitlab" ? gitlabIssueTemplateMd : githubIssueTemplateYaml,
      });
      setInfoMsg(
        `Wrote ${targetProvider === "gitlab" ? "GitLab" : "GitHub"} Issue Template to ${res.relativePath}. Commit it on your repo to enable the template.`
      );
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="sheet flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <div>
          <div className="font-mono-tech text-[11px] uppercase tracking-wider text-[#0f5c99]">
            Launch or Connect · {workspace.slug}
          </div>
          <h2 className="m-0 text-base font-semibold text-[#17212b]">
            Start a Task or Connect Issue Webhooks
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex border border-[#9fb0c2] bg-white p-0.5">
            <button
              type="button"
              onClick={() => setSubTab("task")}
              className={`inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium cursor-pointer ${
                subTab === "task" ? "bg-[#e9f2f9] text-[#0f5c99]" : "text-[#4e5e70]"
              }`}
            >
              <Play size={12} /> Start a Task
            </button>
            <button
              type="button"
              onClick={() => setSubTab("webhooks")}
              className={`inline-flex items-center gap-1.5 px-3 py-1 text-xs font-medium cursor-pointer ${
                subTab === "webhooks" ? "bg-[#e9f2f9] text-[#0f5c99]" : "text-[#4e5e70]"
              }`}
            >
              <Webhook size={12} /> GitHub / GitLab Webhooks
            </button>
          </div>
          <button type="button" className="btn" onClick={onBack}>
            <ArrowLeft size={13} /> Dashboard
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="border border-[#e2b0b3] bg-[#fdeeee] px-4 py-2.5 text-xs text-[#a4262c]">{errorMsg}</div>
      )}
      {infoMsg && (
        <div className="border border-[#b4dccb] bg-[#e8f5ef] px-4 py-2.5 text-xs text-[#166b4f]">{infoMsg}</div>
      )}

      {subTab === "task" ? (
        <section className="sheet p-5 space-y-4 text-xs">
          <div className="grid gap-4 md:grid-cols-3">
            <label className="md:col-span-2 block space-y-1">
              <span className="font-semibold text-[#17212b]">Task Title</span>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Build LDCA status dashboard overview"
                className="w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5"
              />
            </label>
            <label className="block space-y-1">
              <span className="font-semibold text-[#17212b]">Agent Profile</span>
              <select
                value={agent}
                onChange={(e) => setAgent(e.target.value)}
                className="w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5"
              >
                {agentOptions.map((a) => (
                  <option key={a} value={a}>{a}</option>
                ))}
              </select>
            </label>
          </div>

          {ctx && (
            <AgentAuthBanner
              adapter={ctx.agentProfiles?.[agent]?.adapter ?? agent}
              profileName={agent}
              authMode={ctx.defaults.authMode}
              workspaceSlug={workspace.slug}
              workspaceId={workspace.id}
              sessions={ctx.authSessions ?? []}
              compact
              onOpenVaultModal={(spec) =>
                setVaultModal({
                  mcpName: spec.primaryVaultKey,
                  helperNote: spec.pasteHint,
                  cliCommand: spec.loginCommand,
                })
              }
            />
          )}

          <label className="block space-y-1">
            <span className="font-semibold text-[#17212b]">Prompt</span>
            <textarea
              rows={5}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Describe the exact deliverable or fix..."
              className="font-mono-tech w-full border border-[#9fb0c2] bg-white px-2.5 py-2 text-xs"
            />
          </label>

          {/* Labels & Live Priority */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-[#17212b]">Labels</span>
              <span className={`pill ${effectivePriority <= 1 ? "pill-err" : effectivePriority <= 3 ? "pill-warn" : "pill-signal"}`}>
                Computed priority: p{effectivePriority} {effectivePriority === 0 ? "(highest)" : effectivePriority === 9 ? "(lowest)" : ""}
              </span>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {COMMON_LABELS.map((l) => {
                const active = labels.includes(l);
                return (
                  <button
                    key={l}
                    type="button"
                    onClick={() => setLabels(active ? labels.filter((x) => x !== l) : [...labels, l])}
                    className={`pill cursor-pointer ${active ? "pill-signal" : "pill-muted hover:border-[#0f5c99]"}`}
                  >
                    {active ? "✓ " : "+ "}
                    {l}
                  </button>
                );
              })}
            </div>
            <div className="flex gap-2 max-w-sm">
              <input
                type="text"
                value={customLabel}
                onChange={(e) => setCustomLabel(e.target.value)}
                placeholder="Add custom label"
                className="font-mono-tech flex-1 border border-[#9fb0c2] bg-white px-2 py-1"
              />
              <button
                type="button"
                className="btn px-2 py-1"
                onClick={() => {
                  const clean = customLabel.trim().toLowerCase();
                  if (!clean || labels.includes(clean)) return;
                  setLabels([...labels, clean]);
                  setCustomLabel("");
                }}
              >
                Add
              </button>
            </div>
          </div>

          {/* Verify options */}
          <div className="grid gap-3 md:grid-cols-4 border border-[#d0d9e2] bg-[#f6f8fa] p-3">
            <label className="block space-y-1">
              <span className="font-medium">Verification Mode</span>
              <select
                value={verifyKind}
                onChange={(e) => setVerifyKind(e.target.value as "html-artifact" | "none")}
                className="w-full border border-[#9fb0c2] bg-white px-2 py-1"
              >
                <option value="html-artifact">html-artifact</option>
                <option value="none">none</option>
              </select>
            </label>
            {verifyKind === "html-artifact" && (
              <>
                <label className="block space-y-1">
                  <span className="font-medium">Required File</span>
                  <input
                    type="text"
                    value={requiredFile}
                    onChange={(e) => setRequiredFile(e.target.value)}
                    className="font-mono-tech w-full border border-[#9fb0c2] bg-white px-2 py-1"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="font-medium">Required Terms</span>
                  <input
                    type="text"
                    value={requiredTermsText}
                    onChange={(e) => setRequiredTermsText(e.target.value)}
                    className="font-mono-tech w-full border border-[#9fb0c2] bg-white px-2 py-1"
                  />
                </label>
              </>
            )}
            <div className="flex flex-col justify-end gap-1.5 pb-0.5">
              {verifyKind === "html-artifact" && (
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={visual} onChange={(e) => setVisual(e.target.checked)} />
                  Visual check
                </label>
              )}
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={approvalRequired}
                  onChange={(e) => setApprovalRequired(e.target.checked)}
                />
                Require review approval
              </label>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-mono-tech text-[11px] text-[#4e5e70]">
              Writes atomically to {ctx?.inboxDir ?? ".ldca-inbox"}
              {ctx && !ctx.daemonRunning ? " (start daemon to execute)" : ""}
            </span>
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || !title.trim() || !prompt.trim()}
              onClick={() => void handleQueueTask()}
            >
              <Play size={12} /> {busy ? "Queuing..." : "Queue Task"}
            </button>
          </div>

          {queuedResult && (
            <div className="border border-[#b4dccb] bg-[#e8f5ef] p-3 font-mono-tech text-[11px] text-[#17212b]">
              <div>file: {queuedResult.filePath}</div>
              <div>priority: p{queuedResult.priority} · daemon: {queuedResult.daemonRunning ? "running (InboxScanner picks up within ~1s)" : "stopped (start daemon on Dashboard to run)"}</div>
            </div>
          )}
        </section>
      ) : (
        <div className="space-y-4 text-xs">
          {/* Hook config + secret */}
          <section className="sheet p-5 space-y-4">
            <div className="grid gap-3 md:grid-cols-5">
              <label className="block space-y-1">
                <span className="font-semibold text-[#17212b]">Provider</span>
                <select
                  value={provider}
                  onChange={(e) => {
                    const p = e.target.value as "github" | "gitlab" | "generic";
                    setProvider(p);
                    setHookId(p);
                  }}
                  className="w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5"
                >
                  <option value="github">GitHub Issues</option>
                  <option value="gitlab">GitLab Issues</option>
                  <option value="generic">Generic API / curl</option>
                </select>
              </label>

              <label className="block space-y-1">
                <span className="font-semibold text-[#17212b]">Hook ID</span>
                <input
                  type="text"
                  value={hookId}
                  onChange={(e) => setHookId(e.target.value)}
                  className="font-mono-tech w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5"
                />
              </label>

              <label className="block space-y-1">
                <span className="font-semibold text-[#17212b]">Trigger Label</span>
                <input
                  type="text"
                  value={targetLabel}
                  onChange={(e) => setTargetLabel(e.target.value)}
                  className="font-mono-tech w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5"
                />
              </label>

              <label className="block space-y-1">
                <span className="font-semibold text-[#17212b]">Cooldown (ms)</span>
                <input
                  type="number"
                  min={0}
                  value={cooldownMs}
                  onChange={(e) => setCooldownMs(Number(e.target.value))}
                  className="font-mono-tech w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5"
                />
              </label>

              <label className="block space-y-1">
                <span className="font-semibold text-[#17212b]">Default Agent</span>
                <select
                  value={hookAgent}
                  onChange={(e) => setHookAgent(e.target.value)}
                  className="w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5"
                >
                  {(ctx?.agents ?? ["claude-code"]).map((a) => (
                    <option key={a} value={a}>{a}</option>
                  ))}
                </select>
              </label>
            </div>

            {provider === "github" && (
              <div className="border border-[#d0d9e2] bg-[#f6f8fa] px-3 py-2.5 space-y-1.5">
                <div className="font-semibold text-[#17212b]">
                  Trigger on GitHub Issue actions (must carry label{" "}
                  <code className="font-mono-tech">{targetLabel || "agent-ready"}</code>)
                </div>
                <div className="flex flex-wrap gap-4">
                  {(
                    [
                      ["labeled", "labeled (label added)"],
                      ["opened", "opened (new issue created with label)"],
                      ["edited", "edited (existing labeled issue updated)"],
                    ] as const
                  ).map(([act, desc]) => {
                    const checked = githubActions.includes(act);
                    return (
                      <label key={act} className="flex items-center gap-1.5 cursor-pointer text-[#17212b]">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setGithubActions([...new Set([...githubActions, act])]);
                            } else {
                              setGithubActions(githubActions.filter((x) => x !== act));
                            }
                          }}
                        />
                        <span>{desc}</span>
                      </label>
                    );
                  })}
                </div>
                {githubActions.length === 0 && (
                  <div className="text-[11px] text-[#a4262c]">Select at least one GitHub issue action.</div>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={hookApproval}
                  onChange={(e) => setHookApproval(e.target.checked)}
                />
                Require human approval before completing webhook-triggered tasks
              </label>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy || (provider === "github" && githubActions.length === 0)}
                onClick={() => void handleSaveHook()}
              >
                {isHookConfigured ? "Update Hook Config" : "Save Hook Config"}
              </button>
            </div>

            <div className="border-t border-[#e4eaf0] pt-4 space-y-3">
              <div className="space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-[#17212b]">Local Webhook Endpoint (read-only)</span>
                  <span className={isHookConfigured ? "pill pill-ok" : "pill pill-warn"}>
                    {isHookConfigured ? "configured in ldca.yaml" : "not saved yet"}
                  </span>
                </div>
                <p className="m-0 text-[11px] text-[#4e5e70]">
                  Where your local daemon listens (point <code className="font-mono-tech">cloudflared</code> / <code className="font-mono-tech">ngrok</code> at <code className="font-mono-tech">http://127.0.0.1:4311</code>).
                </p>
                <div className="flex gap-2">
                  <code className="font-mono-tech flex-1 overflow-x-auto border border-[#d0d9e2] bg-[#f6f8fa] px-3 py-2 text-[11px]">
                    {webhookUrl}
                  </code>
                  <button type="button" className="btn" onClick={() => void copyText("url", webhookUrl)}>
                    {copiedKey === "url" ? <Check size={12} /> : <Copy size={12} />} {copiedKey === "url" ? "Copied!" : "Copy"}
                  </button>
                </div>
              </div>

              <div className="space-y-1.5">
                <label className="block font-semibold text-[#17212b]">
                  Public Tunnel URL (paste your <code className="font-mono-tech">trycloudflare.com</code> or custom domain URL)
                </label>
                <input
                  type="text"
                  value={tunnelBaseUrl}
                  onChange={(e) => {
                    const next = e.target.value;
                    setTunnelBaseUrl(next);
                    try {
                      window.localStorage.setItem("ldca_tunnel_base_url", next);
                    } catch {
                      // ignore storage errors
                    }
                  }}
                  placeholder="https://example-words.trycloudflare.com"
                  className="font-mono-tech w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5 text-[11px]"
                />
                {publicPayloadUrl && (
                  <div className="flex gap-2 items-center">
                    <code className="font-mono-tech flex-1 overflow-x-auto border border-[#b4dccb] bg-[#e8f5ef] px-3 py-2 text-[11px] text-[#166b4f]">
                      {publicPayloadUrl}
                    </code>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={() => void copyText("pub-url", publicPayloadUrl)}
                    >
                      {copiedKey === "pub-url" ? <Check size={12} /> : <Copy size={12} />}{" "}
                      {copiedKey === "pub-url" ? "Copied!" : "Copy Payload URL"}
                    </button>
                  </div>
                )}
              </div>
            </div>

            <div className="border-t border-[#e4eaf0] pt-4 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-[#17212b]">
                  Webhook Secret (<code className="font-mono-tech">hook:{normalizedHookId}</code> in AES-256-GCM vault)
                </span>
                <span
                  className={
                    loadingSecret
                      ? "pill pill-muted"
                      : hasHookSecret && !secretDirty
                        ? "pill pill-ok"
                        : "pill pill-warn"
                  }
                >
                  {loadingSecret
                    ? "loading from vault…"
                    : hasHookSecret && secretDirty
                      ? "unsaved change"
                      : hasHookSecret
                        ? "secret stored"
                        : secretDraft.trim()
                          ? "not saved yet"
                          : "missing secret"}
                </span>
              </div>
              <div className="flex flex-wrap gap-2">
                <input
                  type={secretVisible ? "text" : "password"}
                  autoComplete="new-password"
                  spellCheck={false}
                  value={secretDraft}
                  onChange={(e) => setSecretDraft(e.target.value)}
                  placeholder={
                    loadingSecret
                      ? "Loading saved secret from vault…"
                      : "Generate or paste webhook secret (stored in vault)"
                  }
                  className="font-mono-tech min-w-[260px] flex-1 border border-[#9fb0c2] bg-white px-2.5 py-1.5 text-[11px]"
                />
                <button
                  type="button"
                  className="btn px-2.5"
                  onClick={() => setSecretVisible((v) => !v)}
                  disabled={!secretDraft}
                  aria-label={secretVisible ? "Hide webhook secret" : "Show webhook secret"}
                  title={secretVisible ? "Hide secret" : "Show secret"}
                >
                  {secretVisible ? <EyeOff size={12} /> : <Eye size={12} />}
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    setSecretDraft(generateRandomSecretHex());
                    setSecretVisible(false);
                  }}
                >
                  <RefreshCw size={12} /> Generate
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={loadingSecret || (!secretDraft && !hasHookSecret)}
                  onClick={() => void handleCopySecret()}
                >
                  {copiedKey === "sec" ? <Check size={12} /> : <Copy size={12} />}{" "}
                  {copiedKey === "sec" ? "Copied!" : "Copy Secret"}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy || loadingSecret || !secretDraft.trim() || (hasHookSecret && savedSecret !== null && secretDraft.trim() === savedSecret)}
                  onClick={() => void handleSaveSecret()}
                >
                  <KeyRound size={12} /> Save to Vault
                </button>
              </div>
              {hasHookSecret && (
                <p className="m-0 text-[11px] text-[#4e5e70]">
                  Loaded from your local encrypted vault — stays masked and available to copy whenever you return to this panel.
                </p>
              )}
            </div>

            {provider !== "generic" && (
              <div className="border-t border-[#e4eaf0] pt-4 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-[#17212b]">
                    Issue Reply Token (optional · <code className="font-mono-tech">notify:{provider}</code> in vault)
                  </span>
                  <span className={ctx?.replyTokens?.[provider]?.present ? "pill pill-ok" : "pill pill-muted"}>
                    {ctx?.replyTokens?.[provider]?.present ? "token stored" : "not configured"}
                  </span>
                </div>
                <p className="m-0 text-[11px] text-[#4e5e70]">
                  Used when an agent asks a clarifying question to post a reply on the {provider === "github" ? "GitHub" : "GitLab"} issue mentioning the creator. Without it, questions fall back to desktop notification + LDCA UI.
                </p>
                <div className="flex flex-wrap gap-2">
                  <input
                    type="password"
                    autoComplete="new-password"
                    spellCheck={false}
                    value={replyTokenDraft}
                    onChange={(e) => setReplyTokenDraft(e.target.value)}
                    placeholder={
                      provider === "github"
                        ? "ghp_... or fine-grained token (Issues: Read & Write)"
                        : "glpat-... (api scope)"
                    }
                    className="font-mono-tech min-w-[260px] flex-1 border border-[#9fb0c2] bg-white px-2.5 py-1.5 text-[11px]"
                  />
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={busy || !replyTokenDraft.trim()}
                    onClick={async () => {
                      setBusy(true);
                      setErrorMsg(null);
                      setInfoMsg(null);
                      try {
                        await api.saveReplyToken(workspace.id, {
                          provider,
                          token: replyTokenDraft.trim(),
                        });
                        setReplyTokenDraft("");
                        setInfoMsg(`Saved encrypted ${provider} issue reply token (notify:${provider}).`);
                        await load();
                      } catch (err) {
                        setErrorMsg(err instanceof Error ? err.message : String(err));
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    <KeyRound size={12} /> Save Reply Token
                  </button>
                </div>
              </div>
            )}

            <div className="border-t border-[#e4eaf0] pt-4 space-y-2.5">
              {ctx && !ctx.daemonRunning && (
                <div className="flex items-start gap-2 border border-[#e4c992] bg-[#fdf5e4] px-3 py-2 text-[#8f5300]">
                  <ShieldAlert size={14} className="shrink-0 mt-0.5" />
                  <span>
                    LDCA daemon is currently <strong>stopped</strong>, so port <code className="font-mono-tech">4311</code> is offline. Click <strong>Start Daemon</strong> on the Dashboard (or run <code className="font-mono-tech">pnpm start -- --with-daemon</code>) before sending test pings or receiving GitHub/GitLab webhooks through your tunnel.
                  </span>
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="text-[#4e5e70]">
                  Fires a real signed <span className="font-mono-tech">{provider}</span> payload from the BFF to <code className="font-mono-tech">127.0.0.1:4311</code> using the vault secret server-side.
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy || !isHookConfigured || !hasHookSecret}
                  onClick={() => void handleTestPing()}
                >
                  <Send size={12} /> Send Test Ping
                </button>
              </div>
            </div>

            {pingResult && (
              <div className="space-y-2.5">
                <div
                  className={`border p-3 font-mono-tech text-[11px] ${
                    pingResult.status === 202
                      ? "border-[#b4dccb] bg-[#e8f5ef] text-[#166b4f]"
                      : "border-[#e2b0b3] bg-[#fdeeee] text-[#a4262c]"
                  }`}
                >
                  <div>HTTP {pingResult.status || "ERR"} → {pingResult.targetUrl}</div>
                  <pre className="m-0 mt-1 whitespace-pre-wrap">
                    {pingResult.error ?? JSON.stringify(pingResult.response, null, 2)}
                  </pre>
                </div>
                {pingResult.status !== 202 && (
                  <DiagnosticCards
                    compact
                    items={diagnoseLdcaIssue(
                      [pingResult.error ?? "", JSON.stringify(pingResult.response ?? "")].join("\n"),
                      { workspaceSlug: workspace.slug }
                    )}
                  />
                )}
              </div>
            )}
          </section>

          {/* Provider checklist */}
          <section className="sheet p-5 space-y-2">
            <h3 className="m-0 text-sm font-semibold text-[#17212b]">
              {provider === "github"
                ? "GitHub Repository Webhook Checklist"
                : provider === "gitlab"
                  ? "GitLab Project Webhook Checklist"
                  : "Direct API / curl Usage"}
            </h3>
            {provider === "github" && (
              <ol className="m-0 list-decimal pl-5 space-y-1 text-[#4e5e70]">
                <li>Open repository <strong>Settings → Webhooks → Add webhook</strong>.</li>
                <li>Set <strong>Payload URL</strong> to <code className="font-mono-tech text-[#17212b]">{publicPayloadUrl || `https://<your-tunnel-url>${hookPath}`}</code>.</li>
                <li>Set <strong>Content type</strong> to <code className="font-mono-tech text-[#17212b]">application/json</code>.</li>
                <li>Paste the exact same <strong>Secret</strong> stored in the vault above.</li>
                <li>Select <strong>Let me select individual events → Issues</strong> (triggers on <code className="font-mono-tech text-[#17212b]">{githubActions.join(", ") || "labeled"}</code> when label <code className="font-mono-tech text-[#17212b]">{targetLabel}</code> is present).</li>
              </ol>
            )}
            {provider === "github" && (
              <div className="mt-4 space-y-2 border-t border-[#e4eaf0] pt-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="font-semibold text-[#17212b]">
                      GitHub Issue Template (<code className="font-mono-tech">.github/ISSUE_TEMPLATE/ldca-task.yml</code>)
                    </div>
                    <p className="m-0 text-[11px] text-[#4e5e70]">
                      Adds a structured issue form that auto-applies the <code className="font-mono-tech">{targetLabel}</code> label.
                    </p>
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void copyText("gh-tpl", githubIssueTemplateYaml)}
                    >
                      {copiedKey === "gh-tpl" ? <Check size={12} /> : <Copy size={12} />}{" "}
                      {copiedKey === "gh-tpl" ? "Copied!" : "Copy to Clipboard"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busy}
                      onClick={() => void handleWriteIssueTemplate("github")}
                    >
                      Write to Repo
                    </button>
                  </div>
                </div>
                <pre className="font-mono-tech m-0 max-h-60 overflow-auto border border-[#d0d9e2] bg-[#17212b] p-3 text-[11px] leading-relaxed text-[#e6edf3]">
                  {githubIssueTemplateYaml}
                </pre>
              </div>
            )}
            {provider === "gitlab" && (
              <ol className="m-0 list-decimal pl-5 space-y-1 text-[#4e5e70]">
                <li>Open project <strong>Settings → Webhooks</strong>.</li>
                <li>Set <strong>URL</strong> to <code className="font-mono-tech text-[#17212b]">{publicPayloadUrl || `https://<your-tunnel-url>${hookPath}`}</code>.</li>
                <li>Paste the exact same <strong>Secret token</strong> stored in the vault above.</li>
                <li>Enable <strong>Issues events</strong> and click <strong>Add webhook</strong>.</li>
              </ol>
            )}
            {provider === "gitlab" && (
              <div className="mt-4 space-y-2 border-t border-[#e4eaf0] pt-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="font-semibold text-[#17212b]">
                      GitLab Issue Template (<code className="font-mono-tech">.gitlab/issue_templates/ldca-task.md</code>)
                    </div>
                    <p className="m-0 text-[11px] text-[#4e5e70]">
                      Adds a structured issue template with quick action <code className="font-mono-tech">/label ~&quot;{targetLabel}&quot;</code>.
                    </p>
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      className="btn"
                      onClick={() => void copyText("gl-tpl", gitlabIssueTemplateMd)}
                    >
                      {copiedKey === "gl-tpl" ? <Check size={12} /> : <Copy size={12} />}{" "}
                      {copiedKey === "gl-tpl" ? "Copied!" : "Copy to Clipboard"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={busy}
                      onClick={() => void handleWriteIssueTemplate("gitlab")}
                    >
                      Write to Repo
                    </button>
                  </div>
                </div>
                <pre className="font-mono-tech m-0 max-h-60 overflow-auto border border-[#d0d9e2] bg-[#17212b] p-3 text-[11px] leading-relaxed text-[#e6edf3]">
                  {gitlabIssueTemplateMd}
                </pre>
              </div>
            )}
            {provider === "generic" && (
              <div className="space-y-1.5 text-[#4e5e70]">
                <p className="m-0">
                  Compute HMAC-SHA256 of <code className="font-mono-tech">&lt;unix-ts&gt;.&lt;raw-json-body&gt;</code> with the vault secret and send headers <code className="font-mono-tech">X-LDCA-Timestamp</code>, <code className="font-mono-tech">X-LDCA-Delivery</code>, and <code className="font-mono-tech">X-LDCA-Signature: sha256=&lt;hex&gt;</code>.
                </p>
                <p className="m-0">
                  Locally you can also hit Control API <code className="font-mono-tech">POST http://127.0.0.1:4310/workspaces/{workspace.id}/tasks</code> directly with <code className="font-mono-tech">Authorization: Bearer &lt;control.token&gt;</code>.
                </p>
              </div>
            )}
          </section>

          {/* Copy-Paste Tunneling Guide + How It Works */}
          <section className="sheet p-5 space-y-3">
            <div className="flex items-start gap-2 border border-[#e4c992] bg-[#fdf5e4] p-3 text-[#6e4000]">
              <ShieldAlert size={16} className="shrink-0 mt-0.5" />
              <div className="space-y-1">
                <div className="font-semibold">How webhook tunneling works (read before exposing)</div>
                <p className="m-0">
                  GitHub and GitLab servers on the internet cannot reach <code className="font-mono-tech">127.0.0.1:4311</code> behind your router or firewall. A tunnel client opens an <strong>outbound</strong> encrypted connection from your machine to Cloudflare or ngrok&rsquo;s edge and gives you a public <code className="font-mono-tech">https://</code> URL that forwards inbound requests strictly to port <strong>4311</strong>.
                </p>
                <p className="m-0">
                  <strong>Expose ONLY port 4311</strong> (Hooks — HMAC/token-verified, body-size-capped, uniform 404). Never expose <strong>4310</strong> (Control), <strong>4312</strong> (Broker), or <strong>4320</strong> (UI). Do <strong>not</strong> place interactive Cloudflare Access email login in front of <code className="font-mono-tech">/w/:workspaceId/hooks/:hookId</code> — GitHub/GitLab send machine-to-machine POSTs and cannot sign in.
                </p>
              </div>
            </div>

            <div className="inline-flex border border-[#9fb0c2] bg-white p-0.5">
              {(
                [
                  ["quick", "Cloudflare Quick Tunnel (Free, No Account)"],
                  ["named", "Cloudflare Named Tunnel (Free Zero Trust)"],
                  ["ngrok", "ngrok"],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setTunnelTab(id)}
                  className={`px-3 py-1 text-xs font-medium cursor-pointer ${
                    tunnelTab === id ? "bg-[#e9f2f9] text-[#0f5c99]" : "text-[#4e5e70]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            {tunnelTab === "quick" && (
              <div className="space-y-2">
                <p className="m-0 text-[#4e5e70]">
                  Zero account or domain required. Prints a temporary <code className="font-mono-tech">https://*.trycloudflare.com</code> URL that changes on every restart (best for local testing; 200 concurrent request cap, no SSE).
                </p>
                <div className="flex gap-2">
                  <pre className="font-mono-tech m-0 flex-1 overflow-x-auto border border-[#d0d9e2] bg-[#17212b] p-3 text-[11px] text-[#e6edf3]">
                    {tunnelQuickCmd}
                  </pre>
                  <button type="button" className="btn self-start" onClick={() => void copyText("quick", tunnelQuickCmd)}>
                    {copiedKey === "quick" ? <Check size={12} /> : <Copy size={12} />} Copy
                  </button>
                </div>
              </div>
            )}

            {tunnelTab === "named" && (
              <div className="space-y-2">
                <p className="m-0 text-[#4e5e70]">
                  Permanent hostname on your Cloudflare-managed domain using Zero Trust Free (up to 1,000 tunnels). Your GitHub/GitLab webhook URL stays valid across restarts.
                </p>
                <div className="flex gap-2">
                  <pre className="font-mono-tech m-0 flex-1 overflow-x-auto border border-[#d0d9e2] bg-[#17212b] p-3 text-[11px] text-[#e6edf3]">
                    {tunnelNamedCmd}
                  </pre>
                  <button type="button" className="btn self-start" onClick={() => void copyText("named", tunnelNamedCmd)}>
                    {copiedKey === "named" ? <Check size={12} /> : <Copy size={12} />} Copy
                  </button>
                </div>
              </div>
            )}

            {tunnelTab === "ngrok" && (
              <div className="space-y-2">
                <p className="m-0 text-[#4e5e70]">
                  Alternative outbound tunnel forwarding strictly to local port 4311.
                </p>
                <div className="flex gap-2">
                  <pre className="font-mono-tech m-0 flex-1 overflow-x-auto border border-[#d0d9e2] bg-[#17212b] p-3 text-[11px] text-[#e6edf3]">
                    {tunnelNgrokCmd}
                  </pre>
                  <button type="button" className="btn self-start" onClick={() => void copyText("ngrok", tunnelNgrokCmd)}>
                    {copiedKey === "ngrok" ? <Check size={12} /> : <Copy size={12} />} Copy
                  </button>
                </div>
              </div>
            )}
          </section>
        </div>
      )}

      {vaultModal && (
        <VaultTokenModal
          mcpName={vaultModal.mcpName}
          scope={workspace.id}
          scopeLabel={`workspace: ${workspace.slug}`}
          helperNote={vaultModal.helperNote}
          cliCommand={vaultModal.cliCommand}
          onSaved={async (summary) => {
            setVaultModal(null);
            setInfoMsg(summary);
            await load();
          }}
          onClose={() => setVaultModal(null)}
        />
      )}
    </div>
  );
}
