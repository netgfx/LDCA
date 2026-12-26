import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export interface DirEntryInfo {
  name: string;
  path: string;
  isGitRepo: boolean;
  hasConfig: boolean;
  configFile: string | null;
  hasInbox: boolean;
}

export interface ListDirsResult {
  currentPath: string | null;
  parentPath: string | null;
  isRootList: boolean;
  currentMeta: {
    isGitRepo: boolean;
    hasConfig: boolean;
    configFile: string | null;
    hasInbox: boolean;
  } | null;
  entries: DirEntryInfo[];
}

function inspectDir(dirPath: string) {
  let isGitRepo = false;
  let configFile: string | null = null;
  let hasInbox = false;
  try {
    isGitRepo = existsSync(path.join(dirPath, ".git"));
    for (const candidate of ["ldca.yaml", "ldca.yml", "ldca.json"]) {
      if (existsSync(path.join(dirPath, candidate))) {
        configFile = candidate;
        break;
      }
    }
    hasInbox = existsSync(path.join(dirPath, ".ldca-inbox"));
  } catch {
    // ignore permission errors on individual metadata probes
  }
  return {
    isGitRepo,
    hasConfig: configFile !== null,
    configFile,
    hasInbox,
  };
}

function getWindowsDrives(): DirEntryInfo[] {
  const drives: DirEntryInfo[] = [];
  for (let code = 65; code <= 90; code++) {
    const drive = `${String.fromCharCode(code)}:\\`;
    try {
      if (existsSync(drive) && statSync(drive).isDirectory()) {
        drives.push({
          name: drive,
          path: drive,
          isGitRepo: false,
          hasConfig: false,
          configFile: null,
          hasInbox: false,
        });
      }
    } catch {
      // skip inaccessible/empty removable drives
    }
  }
  return drives;
}

export function listDirectories(rawPath?: string): ListDirsResult {
  const trimmed = rawPath?.trim() ?? "";
  if (!trimmed) {
    if (process.platform === "win32") {
      return {
        currentPath: null,
        parentPath: null,
        isRootList: true,
        currentMeta: null,
        entries: getWindowsDrives(),
      };
    }
    const startPath = os.homedir() || "/";
    return listDirectories(startPath);
  }

  const absPath = path.resolve(trimmed);
  if (!existsSync(absPath) || !statSync(absPath).isDirectory()) {
    throw new Error(`Directory does not exist or is not accessible: ${absPath}`);
  }

  const parent = path.dirname(absPath);
  const parentPath = parent === absPath ? (process.platform === "win32" ? "" : null) : parent;

  const entries: DirEntryInfo[] = [];
  const rawEntries = readdirSync(absPath, { withFileTypes: true });
  for (const ent of rawEntries) {
    if (!ent.isDirectory()) continue;
    const full = path.join(absPath, ent.name);
    const meta = inspectDir(full);
    entries.push({
      name: ent.name,
      path: full,
      ...meta,
    });
  }

  entries.sort((a, b) => {
    // Surface LDCA-configured folders and git repos cleanly above generic folders while keeping alphabetical order.
    const aScore = (a.hasConfig ? 2 : 0) + (a.isGitRepo ? 1 : 0);
    const bScore = (b.hasConfig ? 2 : 0) + (b.isGitRepo ? 1 : 0);
    if (aScore !== bScore) return bScore - aScore;
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" });
  });

  return {
    currentPath: absPath,
    parentPath,
    isRootList: false,
    currentMeta: inspectDir(absPath),
    entries: entries.slice(0, 300),
  };
}

function runCommandCapture(bin: string, args: string[], timeoutMs = 120_000): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { shell: false, windowsHide: false, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      reject(new Error("Folder picker timed out"));
    }, timeoutMs);

    child.stdout.on("data", (d) => stdout.push(Buffer.from(d)));
    child.stderr.on("data", (d) => stderr.push(Buffer.from(d)));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString("utf8").trim(),
        stderr: Buffer.concat(stderr).toString("utf8").trim(),
      });
    });
  });
}

export type PickFolderResult =
  | { ok: true; path: string }
  | { ok: false; reason: "cancelled" | "unavailable"; error?: string };

/** Open native OS folder dialog without shell string interpolation. */
export async function pickFolderNative(): Promise<PickFolderResult> {
  try {
    if (process.platform === "win32") {
      const script = [
        "Add-Type -AssemblyName System.Windows.Forms",
        "$owner = New-Object System.Windows.Forms.Form",
        "$owner.TopMost = $true",
        "$dlg = New-Object System.Windows.Forms.FolderBrowserDialog",
        "$dlg.Description = 'Select a folder for LDCA'",
        "$dlg.ShowNewFolderButton = $true",
        "$res = $dlg.ShowDialog($owner)",
        "$owner.Dispose()",
        "if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) { Write-Output $dlg.SelectedPath }",
      ].join("; ");
      const out = await runCommandCapture("powershell.exe", [
        "-NoProfile",
        "-STA",
        "-NonInteractive",
        "-Command",
        script,
      ]);
      if (out.code !== 0) {
        return { ok: false, reason: "unavailable", error: out.stderr || "PowerShell dialog failed" };
      }
      return out.stdout ? { ok: true, path: out.stdout } : { ok: false, reason: "cancelled" };
    }

    if (process.platform === "darwin") {
      const out = await runCommandCapture("osascript", [
        "-e",
        "POSIX path of (choose folder with prompt \"Select a folder for LDCA\")",
      ]);
      if (out.code !== 0) {
        return out.stderr.includes("-128")
          ? { ok: false, reason: "cancelled" }
          : { ok: false, reason: "unavailable", error: out.stderr || "osascript unavailable" };
      }
      return out.stdout ? { ok: true, path: out.stdout } : { ok: false, reason: "cancelled" };
    }

    // Linux: zenity first, then kdialog
    try {
      const out = await runCommandCapture("zenity", [
        "--file-selection",
        "--directory",
        "--title=Select a folder for LDCA",
      ]);
      if (out.code === 0 && out.stdout) return { ok: true, path: out.stdout };
      if (out.code === 1) return { ok: false, reason: "cancelled" };
    } catch {
      // fall through to kdialog
    }

    try {
      const out = await runCommandCapture("kdialog", [
        "--getexistingdirectory",
        os.homedir(),
        "--title",
        "Select a folder for LDCA",
      ]);
      if (out.code === 0 && out.stdout) return { ok: true, path: out.stdout };
      if (out.code === 1) return { ok: false, reason: "cancelled" };
    } catch {
      // fall through
    }

    return {
      ok: false,
      reason: "unavailable",
      error: "No native folder picker found (install zenity or kdialog, or use the inline browser).",
    };
  } catch (err) {
    return {
      ok: false,
      reason: "unavailable",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
