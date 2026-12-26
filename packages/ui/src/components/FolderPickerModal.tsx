import { useCallback, useEffect, useState } from "react";
import { ArrowUp, Folder, FolderGit2, FileCode2, Inbox, HardDrive, X } from "lucide-react";
import { api, type ListDirsResult } from "../api";

interface FolderPickerModalProps {
  title: string;
  initialPath?: string;
  onSelect: (folderPath: string) => void;
  onClose: () => void;
}

export function FolderPickerModal({
  title,
  initialPath = "",
  onSelect,
  onClose,
}: FolderPickerModalProps) {
  const [manualPath, setManualPath] = useState(initialPath);
  const [listing, setListing] = useState<ListDirsResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [nativeBusy, setNativeBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadPath = useCallback(async (target?: string) => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listDirs(target);
      setListing(res);
      setManualPath(res.currentPath ?? "");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadPath(initialPath || undefined);
  }, [initialPath, loadPath]);

  const handleNativePick = async () => {
    setNativeBusy(true);
    setError(null);
    try {
      const res = await api.pickFolderNative();
      if (res.ok && res.path) {
        onSelect(res.path);
      } else if (res.reason === "unavailable") {
        setError(res.error ?? "Native dialog unavailable; use the inline folder browser below.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setNativeBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#17212b]/40 p-4">
      <div className="sheet w-full max-w-2xl">
        <div className="flex items-center justify-between border-b border-[#d0d9e2] px-4 py-3">
          <div>
            <h2 className="m-0 text-sm font-semibold text-[#17212b]">{title}</h2>
            <p className="m-0 text-xs text-[#4e5e70]">
              Choose via native OS dialog or browse directories directly.
            </p>
          </div>
          <button type="button" className="btn px-2 py-1" onClick={onClose} aria-label="Close">
            <X size={14} />
          </button>
        </div>

        <div className="space-y-3 p-4">
          <div className="flex flex-wrap gap-2">
            <input
              type="text"
              value={manualPath}
              onChange={(e) => setManualPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void loadPath(manualPath);
              }}
              placeholder="C:\path\to\project or /path/to/project"
              className="font-mono-tech min-w-[240px] flex-1 border border-[#9fb0c2] bg-white px-2.5 py-1.5 text-xs text-[#17212b]"
            />
            <button type="button" className="btn" onClick={() => void loadPath(manualPath)} disabled={loading}>
              Go
            </button>
            <button type="button" className="btn btn-primary" onClick={() => void handleNativePick()} disabled={nativeBusy}>
              <Folder size={13} />
              {nativeBusy ? "Opening Dialog..." : "Native OS Dialog"}
            </button>
          </div>

          {error && (
            <div className="border border-[#e2b0b3] bg-[#fdeeee] px-3 py-2 text-xs text-[#a4262c]">
              {error}
            </div>
          )}

          <div className="border border-[#d0d9e2] bg-[#f6f8fa]">
            <div className="flex items-center justify-between border-b border-[#d0d9e2] px-3 py-1.5">
              <div className="flex items-center gap-2 text-xs text-[#4e5e70]">
                <button
                  type="button"
                  className="btn px-1.5 py-0.5 text-xs"
                  disabled={!listing || listing.parentPath === null}
                  onClick={() => void loadPath(listing?.parentPath ?? "")}
                >
                  <ArrowUp size={12} /> Up
                </button>
                <span className="font-mono-tech truncate text-[#17212b]">
                  {listing?.currentPath ?? "Select drive"}
                </span>
              </div>
              {listing?.currentMeta && (
                <div className="flex items-center gap-1.5">
                  {listing.currentMeta.isGitRepo && <span className="pill pill-signal">git</span>}
                  {listing.currentMeta.hasConfig && (
                    <span className="pill pill-ok">{listing.currentMeta.configFile}</span>
                  )}
                  {listing.currentMeta.hasInbox && <span className="pill pill-muted">.ldca-inbox</span>}
                </div>
              )}
            </div>

            <div className="max-h-72 overflow-y-auto divide-y divide-[#e4eaf0] bg-white">
              {loading && (
                <div className="px-3 py-6 text-center text-xs text-[#4e5e70]">Loading directories...</div>
              )}
              {!loading && listing?.entries.length === 0 && (
                <div className="px-3 py-6 text-center text-xs text-[#4e5e70]">No subdirectories found.</div>
              )}
              {!loading &&
                listing?.entries.map((entry) => (
                  <button
                    key={entry.path}
                    type="button"
                    onClick={() => void loadPath(entry.path)}
                    className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-xs hover:bg-[#e9f2f9]/60 cursor-pointer"
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      {listing.isRootList ? (
                        <HardDrive size={14} className="shrink-0 text-[#4e5e70]" />
                      ) : entry.isGitRepo ? (
                        <FolderGit2 size={14} className="shrink-0 text-[#0f5c99]" />
                      ) : (
                        <Folder size={14} className="shrink-0 text-[#4e5e70]" />
                      )}
                      <span className="font-mono-tech truncate text-[#17212b]">{entry.name}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      {entry.hasConfig && (
                        <span className="pill pill-ok">
                          <FileCode2 size={10} /> {entry.configFile}
                        </span>
                      )}
                      {entry.isGitRepo && <span className="pill pill-signal">git</span>}
                      {entry.hasInbox && (
                        <span className="pill pill-muted">
                          <Inbox size={10} /> inbox
                        </span>
                      )}
                    </span>
                  </button>
                ))}
            </div>
          </div>

          <div className="flex items-center justify-between pt-1">
            <span className="font-mono-tech truncate text-[11px] text-[#4e5e70]">
              {listing?.currentPath ? `Selected: ${listing.currentPath}` : "Browse to a directory to select it"}
            </span>
            <div className="flex gap-2">
              <button type="button" className="btn" onClick={onClose}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={!listing?.currentPath}
                onClick={() => {
                  if (listing?.currentPath) onSelect(listing.currentPath);
                }}
              >
                Use This Folder
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
