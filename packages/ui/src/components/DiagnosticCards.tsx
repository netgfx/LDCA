import { useState } from "react";
import { AlertTriangle, Check, Copy, Wrench } from "lucide-react";
import type { DiagnosticItem } from "../diagnostics";
import { copyToClipboard } from "../issue-templates";

interface DiagnosticCardsProps {
  items: DiagnosticItem[];
  compact?: boolean;
}

export function DiagnosticCards({ items, compact = false }: DiagnosticCardsProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  if (items.length === 0) return null;

  const handleCopy = async (key: string, command: string) => {
    const ok = await copyToClipboard(command);
    if (ok) {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1600);
    }
  };

  return (
    <div className="space-y-2.5 text-xs">
      {items.map((item) => {
        const isWarn = item.severity === "warning";
        return (
          <div
            key={item.id}
            className={`border ${compact ? "p-2.5" : "p-3.5"} space-y-2 ${
              isWarn
                ? "border-[#e4c992] bg-[#fdf5e4] text-[#6e4000]"
                : "border-[#e2b0b3] bg-[#fdeeee] text-[#7a1d22]"
            }`}
          >
            <div className="flex items-start gap-2">
              {isWarn ? (
                <AlertTriangle size={14} className="shrink-0 mt-0.5 text-[#8f5300]" />
              ) : (
                <Wrench size={14} className="shrink-0 mt-0.5 text-[#a4262c]" />
              )}
              <div className="min-w-0 flex-1 space-y-1">
                <div className="font-semibold text-[#17212b]">
                  Suggested Fix: {item.title}
                </div>
                <p className="m-0 text-[#4e5e70] leading-relaxed">{item.explanation}</p>
              </div>
            </div>

            {item.commands.length > 0 && (
              <div className="space-y-1.5 pl-5">
                {item.commands.map((cmd, idx) => {
                  const key = `${item.id}-${idx}`;
                  return (
                    <div key={key} className="space-y-0.5">
                      {cmd.label && (
                        <div className="text-[11px] font-medium text-[#17212b]">{cmd.label}</div>
                      )}
                      <div className="flex items-center gap-1.5">
                        <code className="font-mono-tech flex-1 overflow-x-auto border border-[#d0d9e2] bg-[#17212b] px-2.5 py-1.5 text-[11px] text-[#e6edf3]">
                          {cmd.command}
                        </code>
                        <button
                          type="button"
                          className="btn shrink-0 px-2 py-1 text-[11px]"
                          onClick={() => void handleCopy(key, cmd.command)}
                        >
                          {copiedKey === key ? <Check size={11} /> : <Copy size={11} />}
                          {copiedKey === key ? "Copied!" : "Copy"}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {item.note && (
              <p className="m-0 pl-5 text-[11px] text-[#4e5e70] leading-relaxed">{item.note}</p>
            )}
          </div>
        );
      })}
    </div>
  );
}
