import { useState } from "react";
import { AlertTriangle, Check, CheckCircle2, Copy, KeyRound, ShieldAlert } from "lucide-react";
import {
  getAgentAuthSpec,
  resolveAgentAuthStatus,
  type AgentAuthSpec,
  type AuthModeId,
} from "../agent-auth";
import type { AuthSessionMeta } from "../api";
import { copyToClipboard } from "../issue-templates";

interface AgentAuthBannerProps {
  adapter: string;
  profileName: string;
  authMode: AuthModeId;
  workspaceSlug: string;
  workspaceId?: string;
  sessions: AuthSessionMeta[];
  onOpenVaultModal?: (spec: AgentAuthSpec) => void;
  compact?: boolean;
}

function formatExpiryShort(iso: string | null): string {
  if (!iso) return "no expiry";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms).toLocaleString();
}

export function AgentAuthBanner({
  adapter,
  profileName,
  authMode,
  workspaceSlug,
  workspaceId,
  sessions,
  onOpenVaultModal,
  compact = false,
}: AgentAuthBannerProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const spec = getAgentAuthSpec(adapter, profileName, authMode, workspaceSlug);
  if (!spec) return null;

  const status = resolveAgentAuthStatus(spec, sessions, workspaceId, authMode);
  const handleCopy = async (key: string, text: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1600);
    }
  };

  const showSetupDetails =
    status.kind === "expired" ||
    status.kind === "missing" ||
    status.kind === "unsupported_subscription" ||
    (status.kind === "configured" && status.expiresSoon);

  const containerTone =
    status.kind === "expired" || status.kind === "unsupported_subscription"
      ? "border-[#e2b0b3] bg-[#fdeeee]"
      : status.kind === "missing" || (status.kind === "configured" && status.expiresSoon)
        ? "border-[#e4c992] bg-[#fdf5e4]"
        : "border-[#e4eaf0] bg-[#f8fafc]";

  return (
    <div className={`border ${containerTone} ${compact ? "px-2.5 py-2" : "px-3 py-2.5"} text-[11px] space-y-1.5`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="border border-[#d0d9e2] bg-white px-1.5 py-0.5 font-medium text-[#17212b]">
            Auth: {spec.modeLabel}
          </span>

          {status.kind === "configured" && !status.expiresSoon && (
            <span className="inline-flex items-center gap-1 border border-[#b4dccb] bg-[#e8f5ef] px-1.5 py-0.5 font-medium text-[#166b4f]">
              <CheckCircle2 size={11} />
              Configured ({status.matchedKey})
            </span>
          )}
          {status.kind === "configured" && status.expiresSoon && (
            <span className="inline-flex items-center gap-1 border border-[#e4c992] bg-white px-1.5 py-0.5 font-medium text-[#8f5300]">
              <AlertTriangle size={11} />
              Expiring soon ({formatExpiryShort(status.expiresAt)})
            </span>
          )}
          {status.kind === "expired" && (
            <span className="inline-flex items-center gap-1 border border-[#e2b0b3] bg-white px-1.5 py-0.5 font-medium text-[#a4262c]">
              <ShieldAlert size={11} />
              Expired ({status.matchedKey} · {formatExpiryShort(status.expiresAt)}) — Re-setup required
            </span>
          )}
          {status.kind === "missing" && (
            <span className="inline-flex items-center gap-1 border border-[#e4c992] bg-white px-1.5 py-0.5 font-medium text-[#8f5300]">
              <AlertTriangle size={11} />
              {workspaceId
                ? `Not set up in vault${spec.hostEnvFallback ? ` (unless ${spec.hostEnvFallback} is set on host)` : ""}`
                : "Setup command ready"}
            </span>
          )}
          {status.kind === "unsupported_subscription" && (
            <span className="inline-flex items-center gap-1 border border-[#e2b0b3] bg-white px-1.5 py-0.5 font-medium text-[#a4262c]">
              <ShieldAlert size={11} />
              Subscription OAuth unavailable in containers — use gateway-proxy + API key
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {workspaceId && spec.canPasteInUi && onOpenVaultModal && (
            <button
              type="button"
              className="btn px-2 py-0.5 text-[10px]"
              onClick={() => onOpenVaultModal(spec)}
            >
              <KeyRound size={10} />
              {status.kind === "configured" ? "Rotate Token" : status.kind === "expired" ? "Re-save Token" : "Store Token"}
            </button>
          )}
        </div>
      </div>

      {showSetupDetails && (
        <div className="space-y-1">
          {spec.setupCommand && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[#4e5e70]">1.</span>
              <code className="font-mono-tech bg-[#17212b] px-1.5 py-0.5 text-[10px] text-[#e6edf3]">
                {spec.setupCommand}
              </code>
              <button
                type="button"
                className="btn px-1.5 py-0.5 text-[10px]"
                onClick={() => void handleCopy("setup", spec.setupCommand!)}
              >
                {copiedKey === "setup" ? <Check size={10} /> : <Copy size={10} />}
                {copiedKey === "setup" ? "Copied" : "Copy"}
              </button>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[#4e5e70]">{spec.setupCommand ? "2." : "Save:"}</span>
            <code className="font-mono-tech bg-[#17212b] px-1.5 py-0.5 text-[10px] text-[#e6edf3] overflow-x-auto max-w-full">
              {spec.loginCommand}
            </code>
            <button
              type="button"
              className="btn px-1.5 py-0.5 text-[10px]"
              onClick={() => void handleCopy("login", spec.loginCommand)}
            >
              {copiedKey === "login" ? <Check size={10} /> : <Copy size={10} />}
              {copiedKey === "login" ? "Copied" : "Copy"}
            </button>
          </div>
          {status.kind === "expired" && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[#4e5e70]">Clear stale:</span>
              <code className="font-mono-tech bg-white border border-[#d0d9e2] px-1.5 py-0.5 text-[10px] text-[#17212b]">
                {spec.logoutCommand}
              </code>
              <button
                type="button"
                className="btn px-1.5 py-0.5 text-[10px]"
                onClick={() => void handleCopy("logout", spec.logoutCommand)}
              >
                {copiedKey === "logout" ? <Check size={10} /> : <Copy size={10} />}
                {copiedKey === "logout" ? "Copied" : "Copy"}
              </button>
            </div>
          )}
        </div>
      )}

      {!showSetupDetails && (
        <div className="flex flex-wrap items-center gap-1.5 text-[10px] text-[#4e5e70]">
          <span>Re-setup / revoke:</span>
          <code className="font-mono-tech bg-white border border-[#d0d9e2] px-1 py-0.5 text-[#17212b]">
            {spec.loginCommand}
          </code>
          <button
            type="button"
            className="btn px-1.5 py-0.5 text-[10px]"
            onClick={() => void handleCopy("relogin", spec.loginCommand)}
          >
            {copiedKey === "relogin" ? <Check size={10} /> : <Copy size={10} />}
            {copiedKey === "relogin" ? "Copied" : "Copy"}
          </button>
        </div>
      )}

      <div className="text-[10px] text-[#4e5e70]">
        {spec.note}
        {spec.optionalVaultKey && (
          <>
            {" "}
            Optional accounts file key: <code className="font-mono-tech text-[#17212b]">{spec.optionalVaultKey}</code>.
          </>
        )}
      </div>
    </div>
  );
}
