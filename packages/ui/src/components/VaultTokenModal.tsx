import { useState } from "react";
import { KeyRound, X } from "lucide-react";
import { api } from "../api";

interface VaultTokenModalProps {
  mcpName: string;
  scope: string;
  scopeLabel: string;
  helperNote?: string;
  cliCommand?: string;
  onSaved: (summary: string) => void;
  onClose: () => void;
}

export function VaultTokenModal({
  mcpName,
  scope,
  scopeLabel,
  helperNote,
  cliCommand,
  onSaved,
  onClose,
}: VaultTokenModalProps) {
  const [strategy, setStrategy] = useState<"bearer" | "api-key">("bearer");
  const [token, setToken] = useState("");
  const [ttlSec, setTtlSec] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSave = async () => {
    if (!token.trim()) {
      setError("Enter a token or API key.");
      return;
    }
    const expiresInSec = ttlSec.trim() ? Number(ttlSec.trim()) : undefined;
    if (expiresInSec !== undefined && (!Number.isFinite(expiresInSec) || expiresInSec <= 0)) {
      setError("TTL must be a positive number of seconds.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await api.saveAuthToken({
        scope,
        name: mcpName,
        strategy,
        token: token.trim(),
        expiresInSec,
      });
      setToken("");
      onSaved(
        `Saved encrypted token for "${res.session.name}" (${scopeLabel}, expires=${res.session.expiresAt ?? "never"}).`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#17212b]/40 p-4">
      <div className="sheet w-full max-w-md">
        <div className="flex items-center justify-between border-b border-[#d0d9e2] px-4 py-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-[#17212b]">
            <KeyRound size={15} className="text-[#0f5c99]" />
            Store Vault Token
          </div>
          <button type="button" className="btn px-2 py-1" onClick={onClose} aria-label="Close">
            <X size={14} />
          </button>
        </div>

        <div className="space-y-3 p-4 text-xs">
          <p className="m-0 text-[#4e5e70]">
            Encrypts the secret with AES-256-GCM inside <code className="font-mono-tech">LDCA_HOME/factory.sqlite</code>. It is never written to <code className="font-mono-tech">ldca.yaml</code> and never displayed again.
          </p>

          <div className="grid grid-cols-2 gap-2 border border-[#e4eaf0] bg-[#f6f8fa] px-3 py-2 font-mono-tech text-[11px]">
            <div>
              <span className="text-[#4e5e70]">Key:</span> <strong>{mcpName}</strong>
            </div>
            <div>
              <span className="text-[#4e5e70]">Scope:</span> <strong>{scopeLabel}</strong>
            </div>
          </div>

          {helperNote && (
            <p className="m-0 border border-[#d0d9e2] bg-[#f6f8fa] px-2.5 py-2 text-[11px] text-[#4e5e70]">
              {helperNote}
            </p>
          )}

          {cliCommand && (
            <div className="space-y-0.5">
              <div className="text-[10px] text-[#4e5e70]">CLI alternative:</div>
              <code className="font-mono-tech block overflow-x-auto border border-[#d0d9e2] bg-[#17212b] px-2 py-1 text-[10px] text-[#e6edf3]">
                {cliCommand}
              </code>
            </div>
          )}

          <label className="block space-y-1">
            <span className="font-medium text-[#17212b]">Auth strategy</span>
            <select
              value={strategy}
              onChange={(e) => setStrategy(e.target.value as "bearer" | "api-key")}
              className="w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5 text-xs"
            >
              <option value="bearer">bearer (Authorization: Bearer ...)</option>
              <option value="api-key">api-key</option>
            </select>
          </label>

          <label className="block space-y-1">
            <span className="font-medium text-[#17212b]">Secret token / API key</span>
            <input
              type="password"
              autoComplete="off"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="Paste token (masked)"
              className="font-mono-tech w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5 text-xs"
            />
          </label>

          <label className="block space-y-1">
            <span className="font-medium text-[#17212b]">Optional TTL (seconds)</span>
            <input
              type="number"
              min={1}
              value={ttlSec}
              onChange={(e) => setTtlSec(e.target.value)}
              placeholder="Leave blank for no expiry"
              className="font-mono-tech w-full border border-[#9fb0c2] bg-white px-2.5 py-1.5 text-xs"
            />
          </label>

          {error && (
            <div className="border border-[#e2b0b3] bg-[#fdeeee] px-3 py-2 text-[#a4262c]">{error}</div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button type="button" className="btn" onClick={onClose}>
              Cancel
            </button>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void handleSave()}>
              {busy ? "Encrypting..." : "Save to Vault"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
