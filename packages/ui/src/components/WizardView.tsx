import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  FolderSearch,
  KeyRound,
  Plus,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import {
  api,
  type AuthSessionMeta,
  type InspectFolderResult,
  type ValidateWizardResult,
  type WizardContext,
  type WorkspaceSummary,
} from "../api";
import {
  buildGithubIssueTemplate,
  buildGitlabIssueTemplate,
  copyToClipboard,
  extractRuleLabel,
} from "../issue-templates";
import { diagnoseLdcaIssue } from "../diagnostics";
import { AgentAuthBanner } from "./AgentAuthBanner";
import { DiagnosticCards } from "./DiagnosticCards";
import { FolderPickerModal } from "./FolderPickerModal";
import { VaultTokenModal } from "./VaultTokenModal";

interface AgentDraft {
  name: string;
  adapter:
    | "demo-builder"
    | "claude-code"
    | "gemini-cli"
    | "codex-cli"
    | "antigravity-cli"
    | "copilot-cli"
    | "openai-compatible";
  enabled: boolean;
  imageAlias: string;
  model: string;
  baseUrl: string;
  thinkingEffort: "" | "none" | "low" | "medium" | "high" | "max";
  temperature: string;
  maxTurns: string;
  systemPrompt: string;
}

interface InlineMcpDraft {
  name: string;
  mode: "gateway" | "direct";
  transport: "http" | "sse" | "stdio";
  url: string;
  command: string;
  argsText: string;
  allowedToolsText: string;
  authStrategy: "none" | "bearer" | "api-key";
}

interface RuleDraft {
  id: string;
  enabled: boolean;
  source: string;
  matchText: string;
  dedupeField: string;
  cooldownMs: number;
  priority: number;
  defaultAgent: string;
  allowedAgentsText: string;
  promptTemplate: string;
  approvalRequired: boolean;
}

interface WizardViewProps {
  editWorkspace?: WorkspaceSummary | null;
  initialFolder?: string | null;
  onFinished: (workspace: WorkspaceSummary, openLaunch?: "task" | "webhooks") => void;
  onCancel: () => void;
}

const STEPS = [
  "Folders & Identity",
  "Agents & Tuning",
  "Guardrails & MCPs",
  "Priorities & Rules",
  "Review & Attach",
] as const;

const SAMPLE_GITHUB_PAYLOAD = {
  action: "labeled",
  label: { name: "agent-ready" },
  issue: {
    number: 42,
    title: "Fix login redirect loop on mobile Safari",
    body: "Users hitting /callback are redirected back to /login after session refresh.",
  },
};

function renderSampleTemplate(tpl: string): string {
  return tpl.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, key: string) => {
    const val = key.split(".").reduce<unknown>((acc, k) => {
      if (acc && typeof acc === "object" && k in (acc as Record<string, unknown>)) {
        return (acc as Record<string, unknown>)[k];
      }
      return undefined;
    }, SAMPLE_GITHUB_PAYLOAD);
    return val === undefined || val === null ? "" : String(val);
  });
}

function defaultRules(defaultAgent: string): RuleDraft[] {
  return [
    {
      id: "inbox-task-file",
      enabled: true,
      source: "fs:inbox",
      matchText: JSON.stringify({ kind: "task" }),
      dedupeField: "",
      cooldownMs: 0,
      priority: 5,
      defaultAgent,
      allowedAgentsText: "",
      promptTemplate: "",
      approvalRequired: false,
    },
    {
      id: "github-labeled-issue",
      enabled: true,
      source: "webhook:github",
      matchText: JSON.stringify({ action: "labeled", "label.name": "agent-ready" }),
      dedupeField: "issue.number",
      cooldownMs: 300000,
      priority: 3,
      defaultAgent: "claude-code",
      allowedAgentsText: "",
      promptTemplate: "Handle GitHub issue #{{issue.number}}: {{issue.title}}\n\n{{issue.body}}",
      approvalRequired: true,
    },
    {
      id: "gitlab-labeled-issue",
      enabled: false,
      source: "webhook:gitlab",
      matchText: JSON.stringify({ object_kind: "issue" }),
      dedupeField: "object_attributes.iid",
      cooldownMs: 300000,
      priority: 3,
      defaultAgent: "claude-code",
      allowedAgentsText: "",
      promptTemplate: "Handle GitLab issue #{{object_attributes.iid}}: {{object_attributes.title}}\n\n{{object_attributes.description}}",
      approvalRequired: true,
    },
  ];
}

function defaultAgents(): AgentDraft[] {
  return [
    {
      name: "demo-builder",
      adapter: "demo-builder",
      enabled: true,
      imageAlias: "",
      model: "",
      baseUrl: "",
      thinkingEffort: "",
      temperature: "",
      maxTurns: "",
      systemPrompt: "",
    },
    {
      name: "claude-code",
      adapter: "claude-code",
      enabled: true,
      imageAlias: "",
      model: "claude-opus-5-6",
      baseUrl: "",
      thinkingEffort: "high",
      temperature: "",
      maxTurns: "",
      systemPrompt: "",
    },
  ];
}

export function WizardView({ editWorkspace, initialFolder, onFinished, onCancel }: WizardViewProps) {
  const [step, setStep] = useState(0);
  const [ctx, setCtx] = useState<WizardContext | null>(null);
  const [sessions, setSessions] = useState<AuthSessionMeta[]>([]);
  const [pickerTarget, setPickerTarget] = useState<"input" | "output" | "workOutput" | null>(null);
  const [tokenModal, setTokenModal] = useState<{
    mcpName: string;
    scope: string;
    scopeLabel: string;
    helperNote?: string;
    cliCommand?: string;
  } | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copiedTplKey, setCopiedTplKey] = useState<string | null>(null);

  // Step 1
  const [inputDir, setInputDir] = useState(editWorkspace?.inputDir ?? initialFolder ?? "");
  const [workOutputDir, setWorkOutputDir] = useState(editWorkspace?.workOutputDir ?? "");
  const [useCustomWorkOutput, setUseCustomWorkOutput] = useState(Boolean(editWorkspace?.workOutputDir));
  const [outputDir, setOutputDir] = useState(editWorkspace?.outputDir ?? "");
  const [useCustomOutput, setUseCustomOutput] = useState(false);
  const [slug, setSlug] = useState(editWorkspace?.slug ?? "");
  const [inboxDir, setInboxDir] = useState(".ldca-inbox");
  const [maxConcurrent, setMaxConcurrent] = useState(editWorkspace?.maxConcurrent ?? 1);
  const [format, setFormat] = useState<"yaml" | "json">("yaml");
  const [inspection, setInspection] = useState<InspectFolderResult | null>(null);
  const [existingWorkspaceId, setExistingWorkspaceId] = useState<string | undefined>(editWorkspace?.id);
  const didHydrateRef = useRef(false);
  const existingWsIdRef = useRef<string | undefined>(editWorkspace?.id);
  const slugRef = useRef(editWorkspace?.slug ?? "");
  const outputDirRef = useRef(editWorkspace?.outputDir ?? "");
  existingWsIdRef.current = existingWorkspaceId;
  slugRef.current = slug;
  outputDirRef.current = outputDir;

  const defaultRunsDir = ctx?.ldcaHome
    ? `${ctx.ldcaHome.replace(/[\\/]+$/, "")}${ctx.ldcaHome.includes("\\") ? "\\runs" : "/runs"}`
    : inspection?.defaultRunsDir ?? "";

  // Step 2
  const [defaultAgent, setDefaultAgent] = useState("demo-builder");
  const [authMode, setAuthMode] = useState<"subscription" | "gateway-proxy">("subscription");
  const [defaultPriority, setDefaultPriority] = useState(5);
  const [cpus, setCpus] = useState(1);
  const [memoryMb, setMemoryMb] = useState(512);
  const [pidsLimit, setPidsLimit] = useState(128);
  const [timeoutSec, setTimeoutSec] = useState(180);
  const [egressHosts, setEgressHosts] = useState<string[]>(["api.anthropic.com"]);
  const [verifyKind, setVerifyKind] = useState<"html-artifact" | "none">("html-artifact");
  const [requiredFile, setRequiredFile] = useState("ldca-stack-overview.html");
  const [requiredTermsText, setRequiredTermsText] = useState("LDCA");
  const [visualCheck, setVisualCheck] = useState(true);
  const [agents, setAgents] = useState<AgentDraft[]>(defaultAgents);
  const [newAgentName, setNewAgentName] = useState("");
  const [newAgentAdapter, setNewAgentAdapter] = useState<AgentDraft["adapter"]>("antigravity-cli");
  const [agentAddError, setAgentAddError] = useState<string | null>(null);

  // Step 3
  const [guardrails, setGuardrails] = useState<string[]>([]);
  const [skills, setSkills] = useState<string[]>([]);
  const [resourceInput, setResourceInput] = useState("");
  const [resourceKind, setResourceKind] = useState<"guardrails" | "skills">("guardrails");
  const [pathCheckResult, setPathCheckResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [selectedSharedMcps, setSelectedSharedMcps] = useState<string[]>([]);
  const [inlineMcps, setInlineMcps] = useState<InlineMcpDraft[]>([]);
  const [newMcp, setNewMcp] = useState<InlineMcpDraft>({
    name: "",
    mode: "gateway",
    transport: "http",
    url: "",
    command: "",
    argsText: "",
    allowedToolsText: "",
    authStrategy: "bearer",
  });

  // Step 4
  const [labelOverrides, setLabelOverrides] = useState<Record<string, number>>({});
  const [customLabelName, setCustomLabelName] = useState("");
  const [customLabelPriority, setCustomLabelPriority] = useState(2);
  const [rules, setRules] = useState<RuleDraft[]>(() => defaultRules("demo-builder"));

  // Step 5
  const [validation, setValidation] = useState<ValidateWizardResult | null>(null);
  const [appliedResult, setAppliedResult] = useState<{
    workspace: WorkspaceSummary;
    configPath: string;
    inboxDir: string;
    sharedMcpRefs: string[];
  } | null>(null);

  const loadContext = useCallback(async (applyDaemonDefaults = false) => {
    const [wCtx, sessRes] = await Promise.all([api.getWizardContext(), api.listAuthSessions()]);
    setCtx(wCtx);
    setSessions(sessRes.sessions);
    // Apply daemon defaults strictly once for brand-new blank folders; never overwrite hydrated YAML values!
    if (applyDaemonDefaults && !didHydrateRef.current) {
      setDefaultAgent(wCtx.defaults.agent);
      setAuthMode(wCtx.grants.allowSubscriptionAuth ? wCtx.defaults.authMode : "gateway-proxy");
      setCpus(Math.min(wCtx.defaults.sandbox.cpus, wCtx.ceilings.cpus));
      setMemoryMb(Math.min(wCtx.defaults.sandbox.memoryMb, wCtx.ceilings.memoryMb));
      setPidsLimit(Math.min(wCtx.defaults.sandbox.pidsLimit, wCtx.ceilings.pidsLimit));
      setTimeoutSec(Math.min(wCtx.defaults.sandbox.timeoutSec, wCtx.ceilings.timeoutSec));
      setEgressHosts(
        wCtx.defaults.sandbox.egressAllowlist.filter((h) => wCtx.grants.egressAllowlist.includes(h))
      );
    }
  }, []);

  const hydrateFromExistingConfig = useCallback((raw: Record<string, unknown>, foundFormat: "yaml" | "json") => {
    didHydrateRef.current = true;
    setFormat(foundFormat);
    if (typeof raw.inboxDir === "string") setInboxDir(raw.inboxDir);
    const defs = raw.defaults as Record<string, unknown> | undefined;
    if (defs) {
      if (typeof defs.agent === "string") setDefaultAgent(defs.agent);
      if (defs.authMode === "subscription" || defs.authMode === "gateway-proxy") setAuthMode(defs.authMode);
      if (typeof defs.priority === "number") setDefaultPriority(defs.priority);
      const sb = defs.sandbox as Record<string, unknown> | undefined;
      if (sb) {
        if (typeof sb.cpus === "number") setCpus(sb.cpus);
        if (typeof sb.memoryMb === "number") setMemoryMb(sb.memoryMb);
        if (typeof sb.pidsLimit === "number") setPidsLimit(sb.pidsLimit);
        if (typeof sb.timeoutSec === "number") setTimeoutSec(sb.timeoutSec);
        if (Array.isArray(sb.egressAllowlist)) setEgressHosts(sb.egressAllowlist.map(String));
      }
      const vf = defs.verify as Record<string, unknown> | undefined;
      if (vf) {
        if (vf.kind === "none" || vf.kind === "html-artifact") setVerifyKind(vf.kind);
        if (typeof vf.requiredFile === "string") setRequiredFile(vf.requiredFile);
        if (Array.isArray(vf.requiredTerms)) setRequiredTermsText(vf.requiredTerms.join(", "));
        if (typeof vf.visual === "boolean") setVisualCheck(vf.visual);
      }
    }
    if (raw.labelPriorities && typeof raw.labelPriorities === "object") {
      setLabelOverrides(raw.labelPriorities as Record<string, number>);
    }
    if (raw.agents && typeof raw.agents === "object") {
      const nextAgents: AgentDraft[] = [];
      for (const [name, val] of Object.entries(raw.agents as Record<string, Record<string, unknown>>)) {
        const adapter =
          typeof val.adapter === "string"
            ? val.adapter
            : [
                  "demo-builder",
                  "claude-code",
                  "gemini-cli",
                  "codex-cli",
                  "antigravity-cli",
                  "copilot-cli",
                  "openai-compatible",
                ].includes(name)
              ? name
              : "claude-code";
        nextAgents.push({
          name,
          adapter: adapter as AgentDraft["adapter"],
          enabled: val.enabled !== false,
          imageAlias: typeof val.imageAlias === "string" ? val.imageAlias : "",
          model: typeof val.model === "string" ? val.model : "",
          baseUrl: typeof val.baseUrl === "string" ? val.baseUrl : "",
          thinkingEffort: (typeof val.thinkingEffort === "string" ? val.thinkingEffort : "") as AgentDraft["thinkingEffort"],
          temperature: typeof val.temperature === "number" ? String(val.temperature) : "",
          maxTurns: typeof val.maxTurns === "number" ? String(val.maxTurns) : "",
          systemPrompt: typeof val.systemPrompt === "string" ? val.systemPrompt : "",
        });
      }
      if (nextAgents.length > 0) setAgents(nextAgents);
    }
    if (Array.isArray(raw.guardrails)) {
      setGuardrails(
        raw.guardrails.map((g) => (typeof g === "string" ? g : String((g as { path?: string }).path ?? ""))).filter(Boolean)
      );
    }
    if (Array.isArray(raw.skills)) {
      setSkills(
        raw.skills.map((s) => (typeof s === "string" ? s : String((s as { path?: string }).path ?? ""))).filter(Boolean)
      );
    }
    if (Array.isArray(raw.mcps)) {
      const shared: string[] = [];
      const inline: InlineMcpDraft[] = [];
      for (const m of raw.mcps) {
        if (m && typeof m === "object" && "use" in (m as object)) {
          shared.push(String((m as { use: string }).use));
        } else if (m && typeof m === "object" && "name" in (m as object)) {
          const obj = m as Record<string, unknown>;
          const authObj = obj.auth as { strategy?: string } | undefined;
          inline.push({
            name: String(obj.name),
            mode: obj.mode === "direct" ? "direct" : "gateway",
            transport: obj.transport === "sse" ? "sse" : obj.transport === "stdio" ? "stdio" : "http",
            url: typeof obj.url === "string" ? obj.url : "",
            command: typeof obj.command === "string" ? obj.command : "",
            argsText: Array.isArray(obj.args) ? obj.args.join(" ") : "",
            allowedToolsText: Array.isArray(obj.allowedTools) ? obj.allowedTools.join(", ") : "",
            authStrategy:
              authObj?.strategy === "api-key"
                ? "api-key"
                : authObj?.strategy === "bearer"
                  ? "bearer"
                  : "none",
          });
        }
      }
      setSelectedSharedMcps(shared);
      setInlineMcps(inline);
    }
    if (Array.isArray(raw.rules)) {
      setRules(
        raw.rules.map((r) => {
          const obj = r as Record<string, unknown>;
          return {
            id: String(obj.id ?? "rule"),
            enabled: obj.enabled !== false,
            source: String(obj.source ?? "fs:inbox"),
            matchText: JSON.stringify(obj.match ?? {}),
            dedupeField: typeof obj.dedupeField === "string" ? obj.dedupeField : "",
            cooldownMs: typeof obj.cooldownMs === "number" ? obj.cooldownMs : 0,
            priority: typeof obj.priority === "number" ? obj.priority : 5,
            defaultAgent: typeof obj.defaultAgent === "string" ? obj.defaultAgent : "demo-builder",
            allowedAgentsText: Array.isArray(obj.allowedAgents) ? obj.allowedAgents.join(", ") : "",
            promptTemplate: typeof obj.promptTemplate === "string" ? obj.promptTemplate : "",
            approvalRequired: Boolean(obj.approvalRequired),
          };
        })
      );
    }
  }, []);

  const inspect = useCallback(
    async (
      dir: string,
      outOverride?: string,
      hydrate = false,
      workOutOverride?: string | null
    ) => {
      if (!dir.trim()) return;
      setBusy(true);
      setErrorMsg(null);
      try {
        const res = await api.inspectFolder({
          inputDir: dir.trim(),
          outputDir: outOverride?.trim() || undefined,
          workOutputDir: workOutOverride === undefined ? undefined : workOutOverride,
          excludeWorkspaceId: existingWsIdRef.current,
        });
        setInspection(res);
        if (hydrate) {
          const normPath = (p: string) => p.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
          const defaultRuns =
            res.defaultRunsDir ||
            (ctx?.ldcaHome ? `${ctx.ldcaHome.replace(/[\\/]+$/, "")}/runs` : "");
          const resolvedOut = res.alreadyAttached?.outputDir || res.suggestedOutputDir;
          const resolvedWorkOut =
            workOutOverride === null
              ? ""
              : workOutOverride?.trim() || res.alreadyAttached?.workOutputDir || "";
          if (res.alreadyAttached) {
            setExistingWorkspaceId(res.alreadyAttached.id);
            setSlug(res.alreadyAttached.slug);
            setMaxConcurrent(res.alreadyAttached.maxConcurrent);
            setOutputDir(resolvedOut);
            setWorkOutputDir(resolvedWorkOut);
            setUseCustomWorkOutput(Boolean(resolvedWorkOut));
          } else {
            setExistingWorkspaceId(undefined);
            setSlug(res.suggestedSlug);
            setOutputDir(resolvedOut);
            setWorkOutputDir(resolvedWorkOut);
            setUseCustomWorkOutput(Boolean(resolvedWorkOut));
          }
          if (resolvedOut && defaultRuns && normPath(resolvedOut) !== normPath(defaultRuns)) {
            setUseCustomOutput(true);
          } else if (res.existingConfig && typeof res.existingConfig.outputDir === "string") {
            setUseCustomOutput(true);
          } else {
            setUseCustomOutput(false);
          }
          if (res.existingConfig) {
            hydrateFromExistingConfig(res.existingConfig, res.existingFormat);
            setStatusMsg(
              `Pre-filled form from existing ${res.existingConfigFile} — edit any values below and save.`
            );
          } else {
            didHydrateRef.current = false;
            setStatusMsg(null);
          }
        } else {
          if (!slugRef.current) setSlug(res.suggestedSlug);
          if (!outOverride && !outputDirRef.current) setOutputDir(res.suggestedOutputDir);
        }
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [ctx?.ldcaHome, hydrateFromExistingConfig]
  );

  // Run strictly once on mount so updating slug/outputDir/existingWorkspaceId NEVER re-runs loadContext() and clobbers hydrated YAML.
  useEffect(() => {
    const startDir = editWorkspace?.inputDir ?? initialFolder ?? "";
    const startOut = editWorkspace?.outputDir ?? undefined;
    const startWorkOut = editWorkspace?.workOutputDir ?? undefined;
    void loadContext(!startDir)
      .then(() => {
        if (startDir) {
          return inspect(startDir, startOut, true, startWorkOut);
        }
        return undefined;
      })
      .catch((err) => setErrorMsg(err instanceof Error ? err.message : String(err)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const buildDraftConfig = useCallback(() => {
    const agentsObj: Record<string, Record<string, unknown>> = {};
    for (const a of agents) {
      if (!a.name.trim()) continue;
      const entry: Record<string, unknown> = {
        adapter: a.adapter,
        enabled: a.enabled,
      };
      if (a.imageAlias.trim()) entry.imageAlias = a.imageAlias.trim();
      if (a.model.trim()) entry.model = a.model.trim();
      if (a.baseUrl.trim()) entry.baseUrl = a.baseUrl.trim();
      if (a.thinkingEffort) entry.thinkingEffort = a.thinkingEffort;
      if (a.temperature.trim() !== "") entry.temperature = Number(a.temperature);
      if (a.maxTurns.trim() !== "") entry.maxTurns = Number(a.maxTurns);
      if (a.systemPrompt.trim()) entry.systemPrompt = a.systemPrompt.trim();
      agentsObj[a.name.trim()] = entry;
    }

    const mcpsArr: unknown[] = [
      ...selectedSharedMcps.map((name) => ({ use: name, enabled: true })),
      ...inlineMcps.map((m) => ({
        name: m.name.trim(),
        enabled: true,
        mode: m.mode,
        transport: m.transport,
        ...(m.transport !== "stdio" && m.url.trim() ? { url: m.url.trim() } : {}),
        ...(m.transport === "stdio" && m.command.trim()
          ? {
              command: m.command.trim(),
              args: m.argsText.trim() ? m.argsText.trim().split(/\s+/) : [],
            }
          : {}),
        allowedTools: m.allowedToolsText
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean),
        auth: { strategy: m.authStrategy },
      })),
    ];

    const rulesArr = rules.map((r) => {
      let matchObj: Record<string, unknown> = {};
      try {
        const parsed = JSON.parse(r.matchText || "{}");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          matchObj = parsed as Record<string, unknown>;
        }
      } catch {
        matchObj = { __invalidJson: r.matchText };
      }
      const allowedAgents = r.allowedAgentsText
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      return {
        id: r.id.trim(),
        enabled: r.enabled,
        source: r.source.trim(),
        match: matchObj,
        ...(r.dedupeField.trim() ? { dedupeField: r.dedupeField.trim() } : {}),
        cooldownMs: Number(r.cooldownMs) || 0,
        priority: Number(r.priority),
        defaultAgent: r.defaultAgent,
        ...(allowedAgents.length > 0 ? { allowedAgents } : {}),
        ...(r.promptTemplate.trim() ? { promptTemplate: r.promptTemplate } : {}),
        approvalRequired: r.approvalRequired,
      };
    });

    return {
      version: 1,
      name: slug.trim() || undefined,
      inboxDir: inboxDir.trim() || ".ldca-inbox",
      defaults: {
        agent: defaultAgent,
        authMode,
        priority: defaultPriority,
        sandbox: {
          cpus: Number(cpus),
          memoryMb: Number(memoryMb),
          pidsLimit: Number(pidsLimit),
          timeoutSec: Number(timeoutSec),
          egressAllowlist: egressHosts,
        },
        verify: {
          kind: verifyKind,
          requiredFile: requiredFile.trim() || "ldca-stack-overview.html",
          requiredTerms: requiredTermsText
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean),
          visual: visualCheck,
        },
      },
      labelPriorities: labelOverrides,
      agents: agentsObj,
      guardrails,
      skills,
      mcps: mcpsArr,
      rules: rulesArr,
      hooks: inspection?.existingConfig?.hooks ?? {},
    };
  }, [
    agents,
    authMode,
    cpus,
    defaultAgent,
    defaultPriority,
    egressHosts,
    guardrails,
    inboxDir,
    inlineMcps,
    inspection?.existingConfig?.hooks,
    labelOverrides,
    memoryMb,
    pidsLimit,
    requiredFile,
    requiredTermsText,
    rules,
    selectedSharedMcps,
    skills,
    slug,
    timeoutSec,
    verifyKind,
    visualCheck,
  ]);

  const runValidate = useCallback(async () => {
    setErrorMsg(null);
    const effectiveOut = useCustomOutput ? outputDir.trim() : defaultRunsDir || undefined;
    const effectiveWorkOut = useCustomWorkOutput && workOutputDir.trim() ? workOutputDir.trim() : null;
    try {
      const res = await api.validateWizard({
        inputDir,
        outputDir: effectiveOut,
        workOutputDir: effectiveWorkOut,
        maxConcurrent,
        format,
        config: buildDraftConfig(),
        excludeWorkspaceId: existingWorkspaceId,
      });
      setValidation(res);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, [
    buildDraftConfig,
    defaultRunsDir,
    existingWorkspaceId,
    format,
    inputDir,
    maxConcurrent,
    outputDir,
    useCustomOutput,
    useCustomWorkOutput,
    workOutputDir,
  ]);

  useEffect(() => {
    if (step === 4) {
      void runValidate();
    }
  }, [step, runValidate]);

  const handleApply = async () => {
    setBusy(true);
    setErrorMsg(null);
    setStatusMsg(null);
    const effectiveOut = useCustomOutput ? outputDir.trim() : defaultRunsDir || undefined;
    const effectiveWorkOut = useCustomWorkOutput && workOutputDir.trim() ? workOutputDir.trim() : null;
    try {
      const res = await api.applyWizard({
        inputDir,
        outputDir: effectiveOut,
        workOutputDir: effectiveWorkOut,
        slug,
        maxConcurrent,
        format,
        config: buildDraftConfig(),
        workspaceId: existingWorkspaceId,
      });
      setAppliedResult(res);
      setExistingWorkspaceId(res.workspace.id);
      setStatusMsg(`Wrote ${res.configPath} and attached "${res.workspace.slug}".`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleCheckResource = async (rel: string) => {
    if (!inputDir.trim() || !rel.trim()) {
      setPathCheckResult({ ok: false, text: "Pick an input folder and enter a relative path first." });
      return;
    }
    const res = await api.checkResourcePath({ inputDir, relPath: rel.trim() });
    if (res.ok) {
      setPathCheckResult({
        ok: true,
        text: `Safe (${res.isDirectory ? "directory" : "file"} inside workspace): ${rel.trim()}`,
      });
    } else {
      setPathCheckResult({ ok: false, text: res.error ?? "Path rejected." });
    }
  };

  const addResource = async (rel: string) => {
    const trimmed = rel.trim();
    if (!trimmed) return;
    const res = await api.checkResourcePath({ inputDir, relPath: trimmed });
    if (!res.ok) {
      setPathCheckResult({ ok: false, text: res.error ?? "Path rejected." });
      return;
    }
    if (resourceKind === "guardrails") {
      if (!guardrails.includes(trimmed)) setGuardrails([...guardrails, trimmed]);
    } else {
      if (!skills.includes(trimmed)) setSkills([...skills, trimmed]);
    }
    setResourceInput("");
    setPathCheckResult({ ok: true, text: `Added ${trimmed} to ${resourceKind}.` });
  };

  const mergedLabelTable = useMemo(() => {
    const out: Record<string, { priority: number; source: "built-in" | "daemon" | "workspace" }> = {};
    if (ctx) {
      for (const [k, v] of Object.entries(ctx.builtInLabelPriorities)) {
        out[k] = { priority: v, source: "built-in" };
      }
      for (const [k, v] of Object.entries(ctx.daemonLabelPriorities)) {
        out[k] = { priority: v, source: "daemon" };
      }
    }
    for (const [k, v] of Object.entries(labelOverrides)) {
      out[k] = { priority: v, source: "workspace" };
    }
    return Object.entries(out).sort((a, b) => a[1].priority - b[1].priority || a[0].localeCompare(b[0]));
  }, [ctx, labelOverrides]);

  const ceiling = ctx?.ceilings;

  if (appliedResult) {
    return (
      <section className="sheet p-6 space-y-4">
        <div className="flex items-center gap-2 text-[#166b4f]">
          <CheckCircle2 size={20} />
          <h2 className="m-0 text-base font-semibold">Workspace Ready &amp; Attached</h2>
        </div>
        <div className="font-mono-tech space-y-1 border border-[#b4dccb] bg-[#e8f5ef] p-4 text-xs text-[#17212b]">
          <div>workspace: <strong>{appliedResult.workspace.slug}</strong> ({appliedResult.workspace.id})</div>
          <div>project:   {appliedResult.workspace.inputDir}</div>
          <div>config:    {appliedResult.configPath}</div>
          <div>inbox:     {appliedResult.inboxDir}</div>
          <div>work out:  {appliedResult.workspace.workOutputDir || "default (branch in repo; checkout under Logs & Artifacts/worktrees)"}</div>
          <div>artifacts: {appliedResult.workspace.outputDir}</div>
        </div>
        {appliedResult.sharedMcpRefs.length > 0 && (
          <div className="border border-[#e4c992] bg-[#fdf5e4] px-4 py-3 text-xs text-[#8f5300]">
            Shared MCP refs requiring grants if not yet granted:{" "}
            <strong className="font-mono-tech">{appliedResult.sharedMcpRefs.join(", ")}</strong>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => onFinished(appliedResult.workspace, "task")}
          >
            Start a Task →
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => onFinished(appliedResult.workspace, "webhooks")}
          >
            Connect GitHub / GitLab Webhooks →
          </button>
          <button type="button" className="btn" onClick={() => onFinished(appliedResult.workspace)}>
            Back to Dashboard
          </button>
        </div>
      </section>
    );
  }

  return (
    <div className="space-y-4">
      {/* Stepper Header */}
      <div className="sheet px-4 py-3">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="font-mono-tech text-[11px] uppercase tracking-wider text-[#0f5c99]">
              {existingWorkspaceId ? "Edit Workspace Configuration" : "New Workspace Setup Wizard"}
            </div>
            <h2 className="m-0 text-base font-semibold text-[#17212b]">
              Step {step + 1} of 5 — {STEPS[step]}
            </h2>
          </div>
          <button type="button" className="btn text-xs" onClick={onCancel}>
            Cancel
          </button>
        </div>

        <div className="grid grid-cols-5 gap-1.5">
          {STEPS.map((label, idx) => (
            <button
              key={label}
              type="button"
              onClick={() => setStep(idx)}
              className={`border px-2 py-1.5 text-left text-[11px] cursor-pointer transition-colors ${
                idx === step
                  ? "border-[#0f5c99] bg-[#e9f2f9] font-semibold text-[#0f5c99]"
                  : idx < step
                    ? "border-[#b4dccb] bg-[#e8f5ef] text-[#166b4f]"
                    : "border-[#d0d9e2] bg-[#f6f8fa] text-[#4e5e70]"
              }`}
            >
              <span className="font-mono-tech mr-1">{idx + 1}.</span>
              {label}
            </button>
          ))}
        </div>
      </div>

      {errorMsg && (
        <div className="border border-[#e2b0b3] bg-[#fdeeee] px-4 py-2.5 text-xs text-[#a4262c]">{errorMsg}</div>
      )}
      {statusMsg && (
        <div className="border border-[#b2d1ea] bg-[#e9f2f9] px-4 py-2.5 text-xs text-[#0f5c99]">{statusMsg}</div>
      )}

      {/* Step Content */}
      <section className="sheet p-5 space-y-4">
        {step === 0 && (
          <>
            <div className="space-y-3">
              <div className="space-y-1.5">
                <label className="block text-xs font-semibold text-[#17212b]">
                  Project Folder (your repo)
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={inputDir}
                    onChange={(e) => setInputDir(e.target.value)}
                    onBlur={() => void inspect(inputDir, undefined, true)}
                    placeholder="E:\Projects\my-repo"
                    className="font-mono-tech flex-1 border border-[#9fb0c2] bg-white px-2.5 py-1.5 text-xs"
                  />
                  <button
                    type="button"
                    className="btn"
                    disabled={!inputDir.trim() || busy}
                    onClick={() => void inspect(inputDir, undefined, true)}
                  >
                    Load Existing
                  </button>
                  <button type="button" className="btn" onClick={() => setPickerTarget("input")}>
                    <FolderSearch size={13} /> Browse
                  </button>
                </div>
                <p className="m-0 text-[11px] text-[#4e5e70]">
                  Agent code changes are returned to this repository on a native{" "}
                  <span className="font-mono-tech text-[#17212b]">git worktree</span> branch
                  (leaving your checked-out branch clean until you merge).
                </p>
              </div>

              <div className="border border-[#d0d9e2] bg-[#f6f8fa] px-3 py-2.5 text-xs space-y-2.5">
                <label className="flex flex-wrap items-center gap-2 cursor-pointer font-medium text-[#17212b]">
                  <input
                    type="checkbox"
                    checked={useCustomWorkOutput}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setUseCustomWorkOutput(next);
                      if (!next) {
                        setWorkOutputDir("");
                        if (inputDir.trim()) {
                          void inspect(inputDir, useCustomOutput ? outputDir : undefined, false, null);
                        }
                      }
                    }}
                  />
                  <span>Use a custom Work Output folder</span>
                  <span className="text-[11px] font-normal text-[#4e5e70]">
                    (actual requested work — worktree checkouts &amp; deliverable files)
                  </span>
                </label>

                {useCustomWorkOutput ? (
                  <div className="space-y-1.5 pl-5">
                    <label className="block text-[11px] font-semibold text-[#17212b]">
                      Work Output Folder (code worktrees &amp; deliverable files)
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={workOutputDir}
                        onChange={(e) => setWorkOutputDir(e.target.value)}
                        onBlur={() =>
                          void inspect(
                            inputDir,
                            useCustomOutput ? outputDir : undefined,
                            false,
                            workOutputDir.trim() || null
                          )
                        }
                        placeholder="E:\Projects\my-work-output"
                        className="font-mono-tech flex-1 border border-[#9fb0c2] bg-white px-2.5 py-1.5 text-xs"
                      />
                      <button type="button" className="btn" onClick={() => setPickerTarget("workOutput")}>
                        <FolderSearch size={13} /> Browse
                      </button>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#4e5e70]">
                      <span>Quick pick:</span>
                      {inputDir.trim() && (
                        <button
                          type="button"
                          className="cursor-pointer underline hover:text-[#0f5c99]"
                          onClick={() => {
                            const sep = inputDir.includes("\\") ? "\\" : "/";
                            const next = `${inputDir.replace(/[\\/]+$/, "")}${sep}.ldca-work`;
                            setWorkOutputDir(next);
                            void inspect(inputDir, useCustomOutput ? outputDir : undefined, false, next);
                          }}
                        >
                          &lt;project&gt;/.ldca-work
                        </button>
                      )}
                      <button
                        type="button"
                        className="cursor-pointer underline hover:text-[#0f5c99]"
                        onClick={() => {
                          setWorkOutputDir("");
                          setUseCustomWorkOutput(false);
                          if (inputDir.trim()) {
                            void inspect(inputDir, useCustomOutput ? outputDir : undefined, false, null);
                          }
                        }}
                      >
                        Reset to default
                      </button>
                    </div>
                    <p className="m-0 text-[11px] text-[#4e5e70]">
                      Git repos create worktrees under{" "}
                      <span className="font-mono-tech text-[#17212b]">&lt;folder&gt;/&lt;slug&gt;--&lt;id6&gt;/worktrees/&lt;taskId&gt;</span>{" "}
                      (branch stays visible in your repo). Non-git or isolated runs copy deliverable files there.
                    </p>
                  </div>
                ) : (
                  <p className="m-0 pl-5 text-[11px] text-[#4e5e70]">
                    Leave unchecked to keep git changes on a native branch inside your repo (worktree checkout
                    folder lives alongside Logs &amp; Artifacts). Check above to place requested work in its own folder.
                  </p>
                )}
              </div>

              <div className="border border-[#d0d9e2] bg-[#f6f8fa] px-3 py-2.5 text-xs space-y-2.5">
                <label className="flex flex-wrap items-center gap-2 cursor-pointer font-medium text-[#17212b]">
                  <input
                    type="checkbox"
                    checked={useCustomOutput}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setUseCustomOutput(next);
                      if (!next && defaultRunsDir) {
                        setOutputDir(defaultRunsDir);
                        if (inputDir.trim()) {
                          void inspect(
                            inputDir,
                            defaultRunsDir,
                            false,
                            useCustomWorkOutput ? workOutputDir.trim() || null : null
                          );
                        }
                      }
                    }}
                  />
                  <span>Use a custom Logs &amp; Artifacts folder</span>
                  <span className="font-mono-tech text-[11px] font-normal text-[#4e5e70]">
                    (side-effects; default: {defaultRunsDir || "~/.ldca/runs"})
                  </span>
                </label>

                {useCustomOutput ? (
                  <div className="space-y-1.5 pl-5">
                    <label className="block text-[11px] font-semibold text-[#17212b]">
                      Logs &amp; Artifacts Folder (logs, manifests, patches &amp; screenshots)
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={outputDir}
                        onChange={(e) => setOutputDir(e.target.value)}
                        onBlur={() =>
                          void inspect(
                            inputDir,
                            outputDir,
                            false,
                            useCustomWorkOutput ? workOutputDir.trim() || null : null
                          )
                        }
                        placeholder="E:\Projects\ldca-logs"
                        className="font-mono-tech flex-1 border border-[#9fb0c2] bg-white px-2.5 py-1.5 text-xs"
                      />
                      <button type="button" className="btn" onClick={() => setPickerTarget("output")}>
                        <FolderSearch size={13} /> Browse
                      </button>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-[#4e5e70]">
                      <span>Quick pick:</span>
                      {inputDir.trim() && (
                        <button
                          type="button"
                          className="cursor-pointer underline hover:text-[#0f5c99]"
                          onClick={() => {
                            const sep = inputDir.includes("\\") ? "\\" : "/";
                            const next = `${inputDir.replace(/[\\/]+$/, "")}${sep}.ldca-output`;
                            setOutputDir(next);
                            void inspect(
                              inputDir,
                              next,
                              false,
                              useCustomWorkOutput ? workOutputDir.trim() || null : null
                            );
                          }}
                        >
                          &lt;project&gt;/.ldca-output
                        </button>
                      )}
                      {defaultRunsDir && (
                        <button
                          type="button"
                          className="cursor-pointer underline hover:text-[#0f5c99]"
                          onClick={() => {
                            setOutputDir(defaultRunsDir);
                            setUseCustomOutput(false);
                            if (inputDir.trim()) {
                              void inspect(
                                inputDir,
                                defaultRunsDir,
                                false,
                                useCustomWorkOutput ? workOutputDir.trim() || null : null
                              );
                            }
                          }}
                        >
                          Reset to default ({defaultRunsDir})
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <p className="m-0 pl-5 text-[11px] text-[#4e5e70]">
                    Run side-effects (<span className="font-mono-tech">logs.txt</span>,{" "}
                    <span className="font-mono-tech">events.jsonl</span>,{" "}
                    <span className="font-mono-tech">manifest.json</span>,{" "}
                    <span className="font-mono-tech">patch.diff</span>, screenshots) stay tucked in{" "}
                    <span className="font-mono-tech text-[#17212b]">
                      {outputDir || defaultRunsDir || "~/.ldca/runs"}
                    </span>{" "}
                    (browsable in the <strong>Runs</strong> tab). Check above to store them elsewhere.
                  </p>
                )}
              </div>
            </div>

            {inspection && (
              <div className="space-y-2 border border-[#d0d9e2] bg-[#f6f8fa] p-3 text-xs">
                <div className="flex flex-wrap items-center gap-2">
                  {inspection.isGitRepo ? (
                    <span className="pill pill-signal">git repo{inspection.gitBranch ? ` (${inspection.gitBranch})` : ""}</span>
                  ) : (
                    <span className="pill pill-muted">plain folder</span>
                  )}
                  {inspection.existingConfigFile && (
                    <span className="pill pill-ok">existing: {inspection.existingConfigFile}</span>
                  )}
                  {inspection.hasInbox && <span className="pill pill-muted">.ldca-inbox present</span>}
                  {inspection.alreadyAttached && (
                    <span className="pill pill-warn">already attached as {inspection.alreadyAttached.slug}</span>
                  )}
                </div>
                {inspection.configParseError && (
                  <div className="text-[#a4262c]">Existing config parse error: {inspection.configParseError}</div>
                )}
                {inspection.overlapErrors.map((err) => (
                  <div key={err} className="flex items-center gap-1.5 text-[#a4262c]">
                    <AlertTriangle size={12} /> {err}
                  </div>
                ))}
              </div>
            )}

            <div className="grid gap-4 md:grid-cols-3">
              <label className="block space-y-1 text-xs">
                <span className="font-semibold text-[#17212b]">Workspace Slug</span>
                <input
                  type="text"
                  value={slug}
                  onChange={(e) => setSlug(e.target.value)}
                  placeholder="my-service"
                  className="font-mono-tech w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5 text-xs"
                />
              </label>

              <label className="block space-y-1 text-xs">
                <span className="font-semibold text-[#17212b]">Inbox Subfolder</span>
                <input
                  type="text"
                  value={inboxDir}
                  onChange={(e) => setInboxDir(e.target.value)}
                  placeholder=".ldca-inbox"
                  className="font-mono-tech w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5 text-xs"
                />
              </label>

              <label className="block space-y-1 text-xs">
                <span className="font-semibold text-[#17212b]">
                  Max Concurrent (ceiling {ceiling?.maxConcurrentPerWorkspace ?? 4})
                </span>
                <input
                  type="number"
                  min={1}
                  max={ceiling?.maxConcurrentPerWorkspace ?? 4}
                  value={maxConcurrent}
                  onChange={(e) => setMaxConcurrent(Math.max(1, Number(e.target.value)))}
                  className="font-mono-tech w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5 text-xs"
                />
              </label>
            </div>
          </>
        )}

        {step === 1 && (
          <div className="space-y-5 text-xs">
            <div className="grid gap-4 md:grid-cols-4">
              <label className="block space-y-1">
                <span className="font-semibold text-[#17212b]">Default Agent</span>
                <select
                  value={defaultAgent}
                  onChange={(e) => setDefaultAgent(e.target.value)}
                  className="w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5"
                >
                  {agents.map((a) => (
                    <option key={a.name} value={a.name}>{a.name}</option>
                  ))}
                </select>
              </label>

              <label className="block space-y-1">
                <span className="font-semibold text-[#17212b]">Auth Mode</span>
                <select
                  value={authMode}
                  onChange={(e) => setAuthMode(e.target.value as "subscription" | "gateway-proxy")}
                  className="w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5"
                >
                  <option value="subscription" disabled={ctx ? !ctx.grants.allowSubscriptionAuth : false}>
                    subscription (local OAuth)
                  </option>
                  <option value="gateway-proxy">gateway-proxy (host API key)</option>
                </select>
              </label>

              <label className="block space-y-1">
                <span className="font-semibold text-[#17212b]">Default Priority (0–9)</span>
                <input
                  type="number"
                  min={0}
                  max={9}
                  value={defaultPriority}
                  onChange={(e) => setDefaultPriority(Math.min(9, Math.max(0, Number(e.target.value))))}
                  className="font-mono-tech w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5"
                />
              </label>

              <label className="block space-y-1">
                <span className="font-semibold text-[#17212b]">Verification Gate</span>
                <select
                  value={verifyKind}
                  onChange={(e) => setVerifyKind(e.target.value as "html-artifact" | "none")}
                  className="w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5"
                >
                  <option value="html-artifact">html-artifact</option>
                  <option value="none">none (skip verifier)</option>
                </select>
              </label>
            </div>

            {verifyKind === "html-artifact" && (
              <div className="grid gap-4 md:grid-cols-3 border border-[#e4eaf0] bg-[#f6f8fa] p-3">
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
                  <span className="font-medium">Required Terms (comma-separated)</span>
                  <input
                    type="text"
                    value={requiredTermsText}
                    onChange={(e) => setRequiredTermsText(e.target.value)}
                    className="font-mono-tech w-full border border-[#9fb0c2] bg-white px-2 py-1"
                  />
                </label>
                <label className="flex items-end gap-2 pb-1 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={visualCheck}
                    onChange={(e) => setVisualCheck(e.target.checked)}
                  />
                  Enable Playwright visual check
                </label>
              </div>
            )}

            <div className="grid gap-3 md:grid-cols-4 border border-[#d0d9e2] bg-[#f6f8fa] p-3">
              <label className="block space-y-1">
                <span className="font-medium">CPUs (max {ceiling?.cpus ?? 4})</span>
                <input
                  type="number"
                  min={0.25}
                  step={0.25}
                  max={ceiling?.cpus ?? 4}
                  value={cpus}
                  onChange={(e) => setCpus(Math.min(ceiling?.cpus ?? 4, Number(e.target.value)))}
                  className="font-mono-tech w-full border border-[#9fb0c2] bg-white px-2 py-1"
                />
              </label>
              <label className="block space-y-1">
                <span className="font-medium">Memory MB (max {ceiling?.memoryMb ?? 4096})</span>
                <input
                  type="number"
                  min={128}
                  step={128}
                  max={ceiling?.memoryMb ?? 4096}
                  value={memoryMb}
                  onChange={(e) => setMemoryMb(Math.min(ceiling?.memoryMb ?? 4096, Number(e.target.value)))}
                  className="font-mono-tech w-full border border-[#9fb0c2] bg-white px-2 py-1"
                />
              </label>
              <label className="block space-y-1">
                <span className="font-medium">PIDs Limit (max {ceiling?.pidsLimit ?? 512})</span>
                <input
                  type="number"
                  min={32}
                  step={16}
                  max={ceiling?.pidsLimit ?? 512}
                  value={pidsLimit}
                  onChange={(e) => setPidsLimit(Math.min(ceiling?.pidsLimit ?? 512, Number(e.target.value)))}
                  className="font-mono-tech w-full border border-[#9fb0c2] bg-white px-2 py-1"
                />
              </label>
              <label className="block space-y-1">
                <span className="font-medium">Timeout sec (max {ceiling?.timeoutSec ?? 900})</span>
                <input
                  type="number"
                  min={10}
                  step={10}
                  max={ceiling?.timeoutSec ?? 900}
                  value={timeoutSec}
                  onChange={(e) => setTimeoutSec(Math.min(ceiling?.timeoutSec ?? 900, Number(e.target.value)))}
                  className="font-mono-tech w-full border border-[#9fb0c2] bg-white px-2 py-1"
                />
              </label>
            </div>

            <div className="space-y-1.5">
              <span className="font-semibold text-[#17212b]">Allowed Egress Hosts (from daemon grants)</span>
              <div className="flex flex-wrap gap-2">
                {(ctx?.grants.egressAllowlist ?? ["api.anthropic.com", "generativelanguage.googleapis.com", "api.openai.com"]).map((host) => {
                  const checked = egressHosts.includes(host);
                  return (
                    <label key={host} className={`flex items-center gap-1.5 border px-2.5 py-1 font-mono-tech text-[11px] cursor-pointer ${checked ? "border-[#0f5c99] bg-[#e9f2f9] text-[#0f5c99]" : "border-[#d0d9e2] bg-white text-[#4e5e70]"}`}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() =>
                          setEgressHosts(checked ? egressHosts.filter((h) => h !== host) : [...egressHosts, host])
                        }
                      />
                      {host}
                    </label>
                  );
                })}
              </div>
            </div>

            <div className="space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-[#17212b]">Agent Profiles</span>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={newAgentAdapter}
                    onChange={(e) => {
                      setNewAgentAdapter(e.target.value as AgentDraft["adapter"]);
                      setAgentAddError(null);
                    }}
                    className="border border-[#9fb0c2] bg-white px-2 py-1 text-xs"
                    aria-label="Adapter for new profile"
                  >
                    <option value="antigravity-cli">antigravity-cli</option>
                    <option value="codex-cli">codex-cli</option>
                    <option value="gemini-cli">gemini-cli</option>
                    <option value="copilot-cli">copilot-cli</option>
                    <option value="openai-compatible">openai-compatible</option>
                    <option value="claude-code">claude-code</option>
                    <option value="demo-builder">demo-builder</option>
                  </select>
                  <input
                    type="text"
                    value={newAgentName}
                    onChange={(e) => {
                      setNewAgentName(e.target.value);
                      setAgentAddError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        const desired = newAgentName.trim();
                        if (desired && agents.some((a) => a.name === desired)) {
                          setAgentAddError(`Profile "${desired}" already exists. Choose a different name.`);
                          return;
                        }
                        let name = desired || newAgentAdapter;
                        if (!desired) {
                          let n = 2;
                          while (agents.some((a) => a.name === name)) {
                            name = `${newAgentAdapter}-${n++}`;
                          }
                        }
                        const matchedAlias =
                          newAgentAdapter !== "openai-compatible" &&
                          newAgentAdapter !== "demo-builder" &&
                          (ctx?.imageAliases ?? []).includes(newAgentAdapter)
                            ? newAgentAdapter
                            : "";
                        setAgents([
                          ...agents,
                          {
                            name,
                            adapter: newAgentAdapter,
                            enabled: true,
                            imageAlias: matchedAlias,
                            model: "",
                            baseUrl: "",
                            thinkingEffort: newAgentAdapter === "demo-builder" ? "" : "medium",
                            temperature: "",
                            maxTurns: "",
                            systemPrompt: "",
                          },
                        ]);
                        setNewAgentName("");
                        setAgentAddError(null);
                      }
                    }}
                    placeholder={`Profile name (default: ${newAgentAdapter})`}
                    className="font-mono-tech border border-[#9fb0c2] bg-white px-2 py-1 text-xs min-w-[210px]"
                  />
                  <button
                    type="button"
                    className="btn btn-primary px-2.5 py-1"
                    onClick={() => {
                      const desired = newAgentName.trim();
                      if (desired && agents.some((a) => a.name === desired)) {
                        setAgentAddError(`Profile "${desired}" already exists. Choose a different name.`);
                        return;
                      }
                      let name = desired || newAgentAdapter;
                      if (!desired) {
                        let n = 2;
                        while (agents.some((a) => a.name === name)) {
                          name = `${newAgentAdapter}-${n++}`;
                        }
                      }
                      const matchedAlias =
                        newAgentAdapter !== "openai-compatible" &&
                        newAgentAdapter !== "demo-builder" &&
                        (ctx?.imageAliases ?? []).includes(newAgentAdapter)
                          ? newAgentAdapter
                          : "";
                      setAgents([
                        ...agents,
                        {
                          name,
                          adapter: newAgentAdapter,
                          enabled: true,
                          imageAlias: matchedAlias,
                          model: "",
                          baseUrl: "",
                          thinkingEffort: newAgentAdapter === "demo-builder" ? "" : "medium",
                          temperature: "",
                          maxTurns: "",
                          systemPrompt: "",
                        },
                      ]);
                      setNewAgentName("");
                      setAgentAddError(null);
                    }}
                  >
                    <Plus size={12} /> Add Profile
                  </button>
                </div>
              </div>

              {(() => {
                const presets: AgentDraft["adapter"][] = [
                  "claude-code",
                  "codex-cli",
                  "gemini-cli",
                  "antigravity-cli",
                  "copilot-cli",
                  "openai-compatible",
                ];
                const missing = presets.filter((ad) => !agents.some((a) => a.adapter === ad));
                if (missing.length === 0 && !agentAddError) return null;
                return (
                  <div className="space-y-1.5">
                    {missing.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[#4e5e70]">
                        <span>Quick add:</span>
                        {missing.map((ad) => (
                          <button
                            key={ad}
                            type="button"
                            className="pill pill-muted hover:border-[#0f5c99] hover:text-[#0f5c99] cursor-pointer"
                            onClick={() => {
                              let name: string = ad;
                              let n = 2;
                              while (agents.some((a) => a.name === name)) {
                                name = `${ad}-${n++}`;
                              }
                              const matchedAlias =
                                ad !== "openai-compatible" && (ctx?.imageAliases ?? []).includes(ad)
                                  ? ad
                                  : "";
                              setAgents([
                                ...agents,
                                {
                                  name,
                                  adapter: ad,
                                  enabled: true,
                                  imageAlias: matchedAlias,
                                  model: "",
                                  baseUrl: "",
                                  thinkingEffort: "medium",
                                  temperature: "",
                                  maxTurns: "",
                                  systemPrompt: "",
                                },
                              ]);
                              setAgentAddError(null);
                            }}
                          >
                            + {ad}
                          </button>
                        ))}
                      </div>
                    )}
                    {agentAddError && (
                      <div className="border border-[#e2b0b3] bg-[#fdeeee] px-2.5 py-1 text-[11px] text-[#a4262c]">
                        {agentAddError}
                      </div>
                    )}
                  </div>
                );
              })()}

              <div className="space-y-2">
                {agents.map((ag, idx) => {
                  const update = (patch: Partial<AgentDraft>) => {
                    const copy = [...agents];
                    copy[idx] = { ...ag, ...patch };
                    if (copy[idx]!.adapter === "codex-cli" && copy[idx]!.thinkingEffort === "max") {
                      copy[idx]!.thinkingEffort = "high";
                    }
                    setAgents(copy);
                  };
                  return (
                    <div key={ag.name} className="border border-[#d0d9e2] bg-white p-3 space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={ag.enabled}
                            onChange={(e) => update({ enabled: e.target.checked })}
                          />
                          <strong className="font-mono-tech text-[#17212b]">{ag.name}</strong>
                        </div>
                        {agents.length > 1 && (
                          <button
                            type="button"
                            className="btn btn-danger px-2 py-0.5 text-[11px]"
                            onClick={() => setAgents(agents.filter((_, i) => i !== idx))}
                          >
                            <Trash2 size={11} /> Remove
                          </button>
                        )}
                      </div>
                      <div className="grid gap-2 md:grid-cols-6">
                        <select
                          value={ag.adapter}
                          onChange={(e) => update({ adapter: e.target.value as AgentDraft["adapter"] })}
                          className="border border-[#9fb0c2] px-2 py-1"
                        >
                          <option value="demo-builder">demo-builder</option>
                          <option value="claude-code">claude-code</option>
                          <option value="gemini-cli">gemini-cli</option>
                          <option value="codex-cli">codex-cli</option>
                          <option value="antigravity-cli">antigravity-cli</option>
                          <option value="copilot-cli">copilot-cli</option>
                          <option value="openai-compatible">openai-compatible</option>
                        </select>
                        <select
                          value={ag.imageAlias}
                          onChange={(e) => update({ imageAlias: e.target.value })}
                          className="border border-[#9fb0c2] px-2 py-1"
                        >
                          <option value="">(default image)</option>
                          {(ctx?.imageAliases ?? ["default"]).map((al) => (
                            <option key={al} value={al}>{al}</option>
                          ))}
                          {ag.imageAlias &&
                            !(ctx?.imageAliases ?? ["default"]).includes(ag.imageAlias) && (
                              <option value={ag.imageAlias}>
                                {ag.imageAlias} (not in daemon.yaml)
                              </option>
                            )}
                        </select>
                        <input
                          type="text"
                          value={ag.model}
                          onChange={(e) => update({ model: e.target.value })}
                          placeholder="model id"
                          className="font-mono-tech border border-[#9fb0c2] px-2 py-1"
                        />
                        <select
                          value={ag.thinkingEffort}
                          onChange={(e) => update({ thinkingEffort: e.target.value as AgentDraft["thinkingEffort"] })}
                          className="border border-[#9fb0c2] px-2 py-1"
                        >
                          <option value="">(default effort)</option>
                          <option value="none">none</option>
                          <option value="low">low</option>
                          <option value="medium">medium</option>
                          <option value="high">high</option>
                          <option value="max" disabled={ag.adapter === "codex-cli"}>
                            max{ag.adapter === "codex-cli" ? " (n/a codex)" : ""}
                          </option>
                        </select>
                        <input
                          type="number"
                          min={0}
                          max={2}
                          step={0.1}
                          value={ag.temperature}
                          onChange={(e) => update({ temperature: e.target.value })}
                          placeholder="temp (0-2)"
                          className="font-mono-tech border border-[#9fb0c2] px-2 py-1"
                        />
                        <input
                          type="number"
                          min={1}
                          value={ag.maxTurns}
                          onChange={(e) => update({ maxTurns: e.target.value })}
                          placeholder="maxTurns"
                          className="font-mono-tech border border-[#9fb0c2] px-2 py-1"
                        />
                      </div>
                      {(ag.adapter === "openai-compatible" || ag.adapter === "codex-cli") && (
                        <label className="flex flex-wrap items-center gap-2 text-[11px] text-[#4e5e70]">
                          <span className="font-medium text-[#17212b]">Base URL (optional)</span>
                          <input
                            type="url"
                            value={ag.baseUrl}
                            onChange={(e) => update({ baseUrl: e.target.value })}
                            placeholder={
                              ag.adapter === "openai-compatible"
                                ? "https://openrouter.ai/api/v1 or http://127.0.0.1:11434/v1"
                                : "https://api.openai.com/v1"
                            }
                            className="font-mono-tech flex-1 min-w-[260px] border border-[#9fb0c2] bg-white px-2 py-1 text-xs"
                          />
                        </label>
                      )}
                      <AgentAuthBanner
                        adapter={ag.adapter}
                        profileName={ag.name}
                        authMode={authMode}
                        workspaceSlug={slug}
                        workspaceId={existingWorkspaceId}
                        sessions={sessions}
                        compact
                        onOpenVaultModal={
                          existingWorkspaceId
                            ? (spec) =>
                                setTokenModal({
                                  mcpName: spec.primaryVaultKey,
                                  scope: existingWorkspaceId,
                                  scopeLabel: `workspace: ${slug || existingWorkspaceId}`,
                                  helperNote: spec.pasteHint,
                                  cliCommand: spec.loginCommand,
                                })
                            : undefined
                        }
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="space-y-5 text-xs">
            {/* Guardrails & Skills */}
            <div className="space-y-2">
              <div className="font-semibold text-[#17212b]">Workspace Guardrails &amp; Skills (contained relative paths only)</div>
              <div className="flex flex-wrap gap-2">
                <select
                  value={resourceKind}
                  onChange={(e) => setResourceKind(e.target.value as "guardrails" | "skills")}
                  className="border border-[#9fb0c2] bg-white px-2 py-1.5"
                >
                  <option value="guardrails">Guardrail</option>
                  <option value="skills">Skill</option>
                </select>
                <input
                  type="text"
                  value={resourceInput}
                  onChange={(e) => setResourceInput(e.target.value)}
                  placeholder="docs/guardrails.md or skills/my-skill"
                  className="font-mono-tech min-w-[240px] flex-1 border border-[#9fb0c2] bg-white px-2.5 py-1.5"
                />
                <button type="button" className="btn" onClick={() => void handleCheckResource(resourceInput)}>
                  Test Path
                </button>
                <button type="button" className="btn btn-primary" onClick={() => void addResource(resourceInput)}>
                  <Plus size={12} /> Add
                </button>
              </div>
              {pathCheckResult && (
                <div className={`px-3 py-1.5 border ${pathCheckResult.ok ? "border-[#b4dccb] bg-[#e8f5ef] text-[#166b4f]" : "border-[#e2b0b3] bg-[#fdeeee] text-[#a4262c]"}`}>
                  {pathCheckResult.text}
                </div>
              )}

              {inspection?.suggestedResources && inspection.suggestedResources.length > 0 && (
                <div className="space-y-1">
                  <div className="text-[11px] text-[#4e5e70]">Detected files inside workspace (click to add to {resourceKind}):</div>
                  <div className="flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                    {inspection.suggestedResources.map((rel) => (
                      <button
                        key={rel}
                        type="button"
                        onClick={() => void addResource(rel)}
                        className="font-mono-tech border border-[#d0d9e2] bg-[#f6f8fa] px-2 py-0.5 text-[11px] hover:border-[#0f5c99] hover:text-[#0f5c99] cursor-pointer"
                      >
                        + {rel}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="grid gap-3 md:grid-cols-2">
                <div className="border border-[#d0d9e2] bg-[#f6f8fa] p-3 space-y-1.5">
                  <div className="font-semibold">Guardrails ({guardrails.length})</div>
                  {guardrails.length === 0 && <div className="text-[#4e5e70]">None selected</div>}
                  {guardrails.map((g) => (
                    <div key={g} className="flex items-center justify-between bg-white border border-[#e4eaf0] px-2 py-1 font-mono-tech text-[11px]">
                      <span className="truncate">{g}</span>
                      <button type="button" className="text-[#a4262c] cursor-pointer" onClick={() => setGuardrails(guardrails.filter((x) => x !== g))}>remove</button>
                    </div>
                  ))}
                </div>
                <div className="border border-[#d0d9e2] bg-[#f6f8fa] p-3 space-y-1.5">
                  <div className="font-semibold">Skills ({skills.length})</div>
                  {skills.length === 0 && <div className="text-[#4e5e70]">None selected</div>}
                  {skills.map((s) => (
                    <div key={s} className="flex items-center justify-between bg-white border border-[#e4eaf0] px-2 py-1 font-mono-tech text-[11px]">
                      <span className="truncate">{s}</span>
                      <button type="button" className="text-[#a4262c] cursor-pointer" onClick={() => setSkills(skills.filter((x) => x !== s))}>remove</button>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Shared Daemon MCPs */}
            <div className="space-y-2 border-t border-[#e4eaf0] pt-4">
              <div className="font-semibold text-[#17212b]">Daemon Shared MCPs (<code>{`{ use: name }`}</code>)</div>
              {(!ctx || ctx.sharedMcps.length === 0) ? (
                <div className="text-[#4e5e70]">No shared MCPs registered in daemon.yaml.</div>
              ) : (
                <div className="space-y-1.5">
                  {ctx.sharedMcps.map((m) => {
                    const checked = selectedSharedMcps.includes(m.name);
                    const granted = existingWorkspaceId ? m.grantedWorkspaces.includes(existingWorkspaceId) : false;
                    const hasToken = sessions.some((s) => s.scope === "__shared__" && s.name === m.name);
                    return (
                      <div key={m.name} className="flex flex-wrap items-center justify-between gap-2 border border-[#d0d9e2] bg-white px-3 py-2">
                        <label className="flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() =>
                              setSelectedSharedMcps(
                                checked ? selectedSharedMcps.filter((x) => x !== m.name) : [...selectedSharedMcps, m.name]
                              )
                            }
                          />
                          <strong className="font-mono-tech">{m.name}</strong>
                          <span className="pill pill-muted">{m.transport}</span>
                          {hasToken && <span className="pill pill-ok">vault token</span>}
                          {granted && <span className="pill pill-signal">granted</span>}
                        </label>
                        <div className="flex gap-1.5">
                          {existingWorkspaceId && !granted && (
                            <button
                              type="button"
                              className="btn px-2 py-1 text-[11px]"
                              onClick={async () => {
                                await api.grantSharedMcp({ mcpName: m.name, workspaceId: existingWorkspaceId });
                                await loadContext();
                                setStatusMsg(`Granted shared MCP "${m.name}" to workspace.`);
                              }}
                            >
                              <ShieldCheck size={11} /> Grant
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn px-2 py-1 text-[11px]"
                            onClick={() => setTokenModal({ mcpName: m.name, scope: "__shared__", scopeLabel: "shared" })}
                          >
                            <KeyRound size={11} /> {hasToken ? "Rotate Token" : "Add Token"}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Workspace Inline MCPs */}
            <div className="space-y-2 border-t border-[#e4eaf0] pt-4">
              <div className="font-semibold text-[#17212b]">Workspace MCP Servers</div>
              <div className="grid gap-2 md:grid-cols-6 border border-[#d0d9e2] bg-[#f6f8fa] p-3">
                <input
                  type="text"
                  value={newMcp.name}
                  onChange={(e) => setNewMcp({ ...newMcp, name: e.target.value })}
                  placeholder="name"
                  className="font-mono-tech border border-[#9fb0c2] bg-white px-2 py-1"
                />
                <select
                  value={newMcp.transport}
                  onChange={(e) => {
                    const tr = e.target.value as InlineMcpDraft["transport"];
                    setNewMcp({ ...newMcp, transport: tr, mode: tr === "stdio" ? "direct" : "gateway" });
                  }}
                  className="border border-[#9fb0c2] bg-white px-2 py-1"
                >
                  <option value="http">http (gateway)</option>
                  <option value="sse">sse (gateway)</option>
                  <option value="stdio">stdio (direct in container)</option>
                </select>
                {newMcp.transport === "stdio" ? (
                  <>
                    <input
                      type="text"
                      value={newMcp.command}
                      onChange={(e) => setNewMcp({ ...newMcp, command: e.target.value })}
                      placeholder="command"
                      className="font-mono-tech border border-[#9fb0c2] bg-white px-2 py-1"
                    />
                    <input
                      type="text"
                      value={newMcp.argsText}
                      onChange={(e) => setNewMcp({ ...newMcp, argsText: e.target.value })}
                      placeholder="args (space-sep)"
                      className="font-mono-tech border border-[#9fb0c2] bg-white px-2 py-1"
                    />
                  </>
                ) : (
                  <input
                    type="text"
                    value={newMcp.url}
                    onChange={(e) => setNewMcp({ ...newMcp, url: e.target.value })}
                    placeholder="https://mcp.example.com/rpc"
                    className="font-mono-tech md:col-span-2 border border-[#9fb0c2] bg-white px-2 py-1"
                  />
                )}
                <select
                  value={newMcp.authStrategy}
                  onChange={(e) => setNewMcp({ ...newMcp, authStrategy: e.target.value as InlineMcpDraft["authStrategy"] })}
                  className="border border-[#9fb0c2] bg-white px-2 py-1"
                >
                  <option value="none">auth: none</option>
                  <option value="bearer">auth: bearer</option>
                  <option value="api-key">auth: api-key</option>
                </select>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    if (!newMcp.name.trim()) return;
                    setInlineMcps([...inlineMcps, { ...newMcp }]);
                    setNewMcp({ name: "", mode: "gateway", transport: "http", url: "", command: "", argsText: "", allowedToolsText: "", authStrategy: "bearer" });
                  }}
                >
                  <Plus size={12} /> Add MCP
                </button>
              </div>

              {inlineMcps.map((m, idx) => (
                <div key={`${m.name}-${idx}`} className="flex flex-wrap items-center justify-between gap-2 border border-[#d0d9e2] bg-white px-3 py-2">
                  <div className="flex items-center gap-2 font-mono-tech text-[11px]">
                    <strong>{m.name}</strong>
                    <span className="pill pill-muted">{m.mode}/{m.transport}</span>
                    <span className="text-[#4e5e70]">{m.transport === "stdio" ? m.command : m.url}</span>
                  </div>
                  <div className="flex gap-1.5">
                    {m.authStrategy !== "none" && (
                      <button
                        type="button"
                        className="btn px-2 py-1 text-[11px]"
                        onClick={() =>
                          setTokenModal({
                            mcpName: m.name,
                            scope: existingWorkspaceId ?? "__shared__",
                            scopeLabel: existingWorkspaceId ? slug || existingWorkspaceId : "shared (save workspace first for scoped)",
                          })
                        }
                      >
                        <KeyRound size={11} /> Add / Rotate Token
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn btn-danger px-2 py-1 text-[11px]"
                      onClick={() => setInlineMcps(inlineMcps.filter((_, i) => i !== idx))}
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="space-y-5 text-xs">
            {/* Label Priorities */}
            <div className="space-y-2">
              <div className="font-semibold text-[#17212b]">Label Priorities (0 highest urgency → 9 lowest)</div>
              <div className="flex flex-wrap gap-2">
                <input
                  type="text"
                  value={customLabelName}
                  onChange={(e) => setCustomLabelName(e.target.value)}
                  placeholder="label name (e.g. customer-escalation)"
                  className="font-mono-tech min-w-[220px] border border-[#9fb0c2] bg-white px-2.5 py-1.5"
                />
                <input
                  type="number"
                  min={0}
                  max={9}
                  value={customLabelPriority}
                  onChange={(e) => setCustomLabelPriority(Math.min(9, Math.max(0, Number(e.target.value))))}
                  className="font-mono-tech w-20 border border-[#9fb0c2] bg-white px-2 py-1.5"
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    const key = customLabelName.trim().toLowerCase();
                    if (!key) return;
                    setLabelOverrides({ ...labelOverrides, [key]: customLabelPriority });
                    setCustomLabelName("");
                  }}
                >
                  <Plus size={12} /> Add / Override Label
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5 max-h-36 overflow-y-auto border border-[#d0d9e2] bg-[#f6f8fa] p-2.5">
                {mergedLabelTable.map(([label, meta]) => (
                  <span
                    key={label}
                    className={`pill ${meta.source === "workspace" ? "pill-signal" : meta.priority <= 1 ? "pill-err" : "pill-muted"}`}
                  >
                    {label}: p{meta.priority}
                    {meta.source === "workspace" && (
                      <button
                        type="button"
                        className="ml-1 underline cursor-pointer"
                        onClick={() => {
                          const next = { ...labelOverrides };
                          delete next[label];
                          setLabelOverrides(next);
                        }}
                      >
                        ×
                      </button>
                    )}
                  </span>
                ))}
              </div>
            </div>

            {/* Trigger Rules */}
            <div className="space-y-3 border-t border-[#e4eaf0] pt-4">
              <div className="font-semibold text-[#17212b]">Trigger Rules (fs:inbox, GitHub, GitLab)</div>
              {rules.map((r, idx) => {
                const update = (patch: Partial<RuleDraft>) => {
                  const copy = [...rules];
                  copy[idx] = { ...r, ...patch };
                  setRules(copy);
                };
                return (
                  <div key={`${r.id}-${idx}`} className="border border-[#d0d9e2] bg-white p-3 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input type="checkbox" checked={r.enabled} onChange={(e) => update({ enabled: e.target.checked })} />
                        <strong className="font-mono-tech">{r.id}</strong>
                        <span className="pill pill-signal">{r.source}</span>
                      </label>
                      <label className="flex items-center gap-1.5 text-[11px] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={r.approvalRequired}
                          onChange={(e) => update({ approvalRequired: e.target.checked })}
                        />
                        Require approval
                      </label>
                    </div>
                    <div className="grid gap-2 md:grid-cols-4">
                      <label className="block space-y-0.5">
                        <span className="text-[11px] text-[#4e5e70]">Match JSON</span>
                        <input
                          type="text"
                          value={r.matchText}
                          onChange={(e) => update({ matchText: e.target.value })}
                          className="font-mono-tech w-full border border-[#9fb0c2] px-2 py-1 text-[11px]"
                        />
                      </label>
                      <label className="block space-y-0.5">
                        <span className="text-[11px] text-[#4e5e70]">Cooldown (ms)</span>
                        <input
                          type="number"
                          min={0}
                          value={r.cooldownMs}
                          onChange={(e) => update({ cooldownMs: Number(e.target.value) })}
                          className="font-mono-tech w-full border border-[#9fb0c2] px-2 py-1 text-[11px]"
                        />
                      </label>
                      <label className="block space-y-0.5">
                        <span className="text-[11px] text-[#4e5e70]">Base Priority (0–9)</span>
                        <input
                          type="number"
                          min={0}
                          max={9}
                          value={r.priority}
                          onChange={(e) => update({ priority: Math.min(9, Math.max(0, Number(e.target.value))) })}
                          className="font-mono-tech w-full border border-[#9fb0c2] px-2 py-1 text-[11px]"
                        />
                      </label>
                      <label className="block space-y-0.5">
                        <span className="text-[11px] text-[#4e5e70]">Default Agent</span>
                        <select
                          value={r.defaultAgent}
                          onChange={(e) => update({ defaultAgent: e.target.value })}
                          className="w-full border border-[#9fb0c2] bg-white px-2 py-1 text-[11px]"
                        >
                          {agents.map((a) => (
                            <option key={a.name} value={a.name}>{a.name}</option>
                          ))}
                        </select>
                      </label>
                    </div>
                    {r.source.startsWith("webhook:") && (
                      <div className="space-y-1.5">
                        <span className="text-[11px] text-[#4e5e70]">Prompt Template (with live sample preview)</span>
                        <textarea
                          rows={2}
                          value={r.promptTemplate}
                          onChange={(e) => update({ promptTemplate: e.target.value })}
                          className="font-mono-tech w-full border border-[#9fb0c2] px-2 py-1 text-[11px]"
                        />
                        {r.source === "webhook:github" && r.promptTemplate && (
                          <div className="border border-[#e4eaf0] bg-[#f6f8fa] px-2.5 py-1.5 font-mono-tech text-[11px] text-[#4e5e70] whitespace-pre-wrap">
                            Preview: {renderSampleTemplate(r.promptTemplate)}
                          </div>
                        )}
                        {(r.source === "webhook:github" || r.source === "webhook:gitlab") && (() => {
                          const isGh = r.source === "webhook:github";
                          const label = extractRuleLabel(r.matchText, "agent-ready");
                          const tplText = isGh ? buildGithubIssueTemplate(label) : buildGitlabIssueTemplate(label);
                          const copyKey = `wiz-tpl-${idx}`;
                          return (
                            <details className="border border-[#d0d9e2] bg-[#f6f8fa] px-3 py-2">
                              <summary className="flex flex-wrap items-center justify-between gap-2 cursor-pointer text-[11px] font-medium text-[#17212b]">
                                <span>
                                  {isGh
                                    ? "GitHub Issue Template (.github/ISSUE_TEMPLATE/ldca-task.yml)"
                                    : "GitLab Issue Template (.gitlab/issue_templates/ldca-task.md)"}
                                </span>
                                <button
                                  type="button"
                                  className="btn px-2 py-0.5 text-[11px]"
                                  onClick={async (e) => {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    const ok = await copyToClipboard(tplText);
                                    if (ok) {
                                      setCopiedTplKey(copyKey);
                                      window.setTimeout(() => setCopiedTplKey(null), 1800);
                                    } else {
                                      setErrorMsg("Clipboard unavailable; expand and copy the template manually.");
                                    }
                                  }}
                                >
                                  {copiedTplKey === copyKey ? <Check size={11} /> : <Copy size={11} />}{" "}
                                  {copiedTplKey === copyKey ? "Copied!" : "Copy to Clipboard"}
                                </button>
                              </summary>
                              <pre className="font-mono-tech mt-2 mb-0 max-h-52 overflow-auto border border-[#d0d9e2] bg-[#17212b] p-3 text-[11px] leading-relaxed text-[#e6edf3]">
                                {tplText}
                              </pre>
                              <div className="mt-1.5 text-[10.5px] text-[#4e5e70]">
                                After attaching, open <strong>Start / Hooks → GitHub / GitLab Webhooks</strong> to write this file straight into the repo, set the vault secret, and send a signed test ping.
                              </div>
                            </details>
                          );
                        })()}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {step === 4 && (
          <div className="space-y-4 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="font-semibold text-[#17212b]">Config Format:</span>
                <button
                  type="button"
                  className={`btn px-2.5 py-1 ${format === "yaml" ? "btn-primary" : ""}`}
                  onClick={() => setFormat("yaml")}
                >
                  ldca.yaml
                </button>
                <button
                  type="button"
                  className={`btn px-2.5 py-1 ${format === "json" ? "btn-primary" : ""}`}
                  onClick={() => setFormat("json")}
                >
                  ldca.json
                </button>
              </div>
              <button type="button" className="btn" onClick={() => void runValidate()}>
                Re-Validate
              </button>
            </div>

            {(!inputDir.trim() ||
              (useCustomOutput && !outputDir.trim()) ||
              (useCustomWorkOutput && !workOutputDir.trim())) && (
              <div className="flex flex-wrap items-center justify-between gap-2 border border-[#e4c992] bg-[#fdf5e4] px-3 py-2 text-[#8f5300]">
                <div className="flex items-center gap-2">
                  <AlertTriangle size={14} className="shrink-0" />
                  <span>
                    Cannot write config &amp; attach yet — missing{" "}
                    <strong>
                      {[
                        !inputDir.trim() ? "project folder" : null,
                        useCustomWorkOutput && !workOutputDir.trim() ? "work output folder" : null,
                        useCustomOutput && !outputDir.trim() ? "logs & artifacts folder" : null,
                      ]
                        .filter(Boolean)
                        .join(" and ")}
                    </strong>
                    .
                  </span>
                </div>
                <button type="button" className="btn btn-warn px-2.5 py-1 text-xs" onClick={() => setStep(0)}>
                  Go to Step 1: Folders &amp; Identity
                </button>
              </div>
            )}

            {validation && (
              <>
                {validation.ok ? (
                  <div className="flex items-center gap-2 border border-[#b4dccb] bg-[#e8f5ef] px-3 py-2 text-[#166b4f]">
                    <Check size={14} />{" "}
                    {inputDir.trim() &&
                    (!useCustomOutput || outputDir.trim()) &&
                    (!useCustomWorkOutput || workOutputDir.trim())
                      ? "Valid against strict WorkspaceConfigSchema and daemon ceilings/grants."
                      : "Config syntax is valid, but complete the folder selections on Step 1 before attaching."}
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    <div className="border border-[#e2b0b3] bg-[#fdeeee] px-3 py-2 text-[#a4262c] space-y-1">
                      <div className="font-semibold">Validation errors ({validation.errors.length}):</div>
                      <ul className="m-0 list-disc pl-5 font-mono-tech text-[11px]">
                        {validation.errors.map((e) => (
                          <li key={e}>{e}</li>
                        ))}
                      </ul>
                    </div>
                    <DiagnosticCards
                      compact
                      items={diagnoseLdcaIssue(validation.errors.join("\n"), {
                        workspaceSlug: slug || undefined,
                      })}
                    />
                  </div>
                )}

                {validation.warnings.length > 0 && (
                  <div className="border border-[#e4c992] bg-[#fdf5e4] px-3 py-2 text-[#8f5300]">
                    {validation.warnings.join(" · ")}
                  </div>
                )}

                {validation.capabilities && (
                  <div className="grid gap-2 md:grid-cols-4 border border-[#d0d9e2] bg-[#f6f8fa] p-3 font-mono-tech text-[11px]">
                    <div><span className="text-[#4e5e70]">Egress:</span> {validation.capabilities.egressAllowlist.join(", ") || "none"}</div>
                    <div><span className="text-[#4e5e70]">Adapters:</span> {validation.capabilities.adapters.join(", ") || "none"}</div>
                    <div><span className="text-[#4e5e70]">MCP Origins:</span> {validation.capabilities.mcpOrigins.join(", ") || "none"}</div>
                    <div>
                      <span className="text-[#4e5e70]">Gates:</span>{" "}
                      {validation.capabilities.approvalBypassed ? "auto-approve" : "approval-req"} /{" "}
                      {validation.capabilities.verifyDisabled ? "verify-off" : "verify-on"}
                    </div>
                  </div>
                )}

                <pre className="font-mono-tech max-h-96 overflow-auto border border-[#d0d9e2] bg-[#17212b] p-4 text-[11px] leading-relaxed text-[#e6edf3]">
                  {validation.formatted}
                </pre>
              </>
            )}
          </div>
        )}
      </section>

      {/* Footer Nav */}
      <div className="flex items-center justify-between">
        <button type="button" className="btn" disabled={step === 0} onClick={() => setStep(Math.max(0, step - 1))}>
          <ArrowLeft size={13} /> Back
        </button>
        {step < 4 ? (
          <button
            type="button"
            className="btn btn-primary"
            disabled={
              step === 0 &&
              (!inputDir.trim() ||
                (useCustomOutput && !outputDir.trim()) ||
                (useCustomWorkOutput && !workOutputDir.trim()) ||
                (inspection?.overlapErrors.length ?? 0) > 0)
            }
            onClick={() => setStep(step + 1)}
          >
            Next: {STEPS[step + 1]} <ArrowRight size={13} />
          </button>
        ) : (
          <div className="flex items-center gap-3">
            {!busy &&
              (!inputDir.trim() ||
                (useCustomOutput && !outputDir.trim()) ||
                (useCustomWorkOutput && !workOutputDir.trim())) && (
                <span className="text-[11px] text-[#8f5300]">
                  Select{" "}
                  {[
                    !inputDir.trim() ? "project" : null,
                    useCustomWorkOutput && !workOutputDir.trim() ? "work output" : null,
                    useCustomOutput && !outputDir.trim() ? "logs & artifacts" : null,
                  ]
                    .filter(Boolean)
                    .join(" & ")}{" "}
                  folder in Step 1
                </span>
              )}
            <button
              type="button"
              className="btn btn-primary"
              disabled={
                busy ||
                !validation?.ok ||
                !inputDir.trim() ||
                (useCustomOutput && !outputDir.trim()) ||
                (useCustomWorkOutput && !workOutputDir.trim())
              }
              title={
                !inputDir.trim() ||
                (useCustomOutput && !outputDir.trim()) ||
                (useCustomWorkOutput && !workOutputDir.trim())
                  ? "Complete folder selections on Step 1 first"
                  : !validation?.ok
                    ? "Fix validation errors above first"
                    : undefined
              }
              onClick={() => void handleApply()}
            >
              <Check size={13} />
              {busy ? "Writing & Attaching..." : "Write Config & Attach"}
            </button>
          </div>
        )}
      </div>

      {pickerTarget && (
        <FolderPickerModal
          title={
            pickerTarget === "input"
              ? "Select Project Folder (repo or inbox)"
              : pickerTarget === "workOutput"
                ? "Select Work Output Folder (code & deliverables)"
                : "Select Logs & Artifacts Folder"
          }
          initialPath={
            pickerTarget === "input"
              ? inputDir
              : pickerTarget === "workOutput"
                ? workOutputDir || inputDir
                : outputDir
          }
          onSelect={(chosen) => {
            if (pickerTarget === "input") {
              setInputDir(chosen);
              void inspect(chosen, undefined, true);
            } else if (pickerTarget === "workOutput") {
              setWorkOutputDir(chosen);
              setUseCustomWorkOutput(true);
              void inspect(inputDir, useCustomOutput ? outputDir : undefined, false, chosen);
            } else {
              setOutputDir(chosen);
              setUseCustomOutput(true);
              void inspect(
                inputDir,
                chosen,
                false,
                useCustomWorkOutput ? workOutputDir.trim() || null : null
              );
            }
            setPickerTarget(null);
          }}
          onClose={() => setPickerTarget(null)}
        />
      )}

      {tokenModal && (
        <VaultTokenModal
          mcpName={tokenModal.mcpName}
          scope={tokenModal.scope}
          scopeLabel={tokenModal.scopeLabel}
          helperNote={tokenModal.helperNote}
          cliCommand={tokenModal.cliCommand}
          onSaved={async (summary) => {
            setTokenModal(null);
            setStatusMsg(summary);
            await loadContext();
          }}
          onClose={() => setTokenModal(null)}
        />
      )}
    </div>
  );
}
