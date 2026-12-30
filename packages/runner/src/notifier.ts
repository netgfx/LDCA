import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  formatIssueQuestionComment,
  type QuestionExternalRef,
  type TaskQuestionRecord,
} from "@ldca/contracts";
import type { AuthSessionManager, FactoryDatabase } from "@ldca/gateway";

const execFileAsync = promisify(execFile);

function escapeXml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function makeDummyMcp(name: string) {
  return {
    name,
    enabled: true,
    mode: "gateway" as const,
    transport: "http" as const,
    headers: {},
    args: [],
    env: {},
    allowedTools: [],
    auth: { strategy: "bearer" as const, refreshSkewSec: 0 },
  };
}

/**
 * Best-effort OS desktop notification (Windows toast, macOS osascript, Linux notify-send).
 * Uses execFile + safe encoding (zero shell interpolation injection).
 * Skipped cleanly when LDCA_DISABLE_NOTIFICATIONS=1.
 */
export async function sendDesktopNotification(params: {
  title: string;
  body: string;
}): Promise<{ ok: boolean; error?: string }> {
  if (process.env.LDCA_DISABLE_NOTIFICATIONS === "1") {
    return { ok: false, error: "notifications disabled" };
  }
  const title = params.title.slice(0, 120);
  const body = params.body.slice(0, 280);

  try {
    if (process.platform === "win32") {
      const xml = `<toast><visual><binding template="ToastText02"><text id="1">${escapeXml(title)}</text><text id="2">${escapeXml(body)}</text></binding></visual></toast>`;
      const psScript = [
        "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
        "[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
        `$xml = New-Object Windows.Data.Xml.Dom.XmlDocument`,
        `$xml.LoadXml('${xml.replace(/'/g, "''")}')`,
        `$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)`,
        `$notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('LDCA Software Factory')`,
        `$notifier.Show($toast)`,
      ].join("; ");
      const encoded = Buffer.from(psScript, "utf16le").toString("base64");
      await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
        { timeout: 8_000, windowsHide: true }
      );
      return { ok: true };
    }

    if (process.platform === "darwin") {
      await execFileAsync(
        "osascript",
        [
          "-e",
          "on run argv\ndisplay notification (item 2 of argv) with title (item 1 of argv)\nend run",
          title,
          body,
        ],
        { timeout: 5_000 }
      );
      return { ok: true };
    }

    await execFileAsync("notify-send", [title, body], { timeout: 5_000 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function postIssueQuestionComment(params: {
  question: TaskQuestionRecord;
  token: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; commentId?: string; commentUrl?: string } | { ok: false; error: string }> {
  const { question, token } = params;
  const doFetch = params.fetchImpl ?? globalThis.fetch;
  const ref = question.externalRef;
  if (!ref) {
    return { ok: false, error: "Missing GitHub/GitLab issue reference on question" };
  }
  const commentBody = formatIssueQuestionComment(question);

  try {
    if (ref.provider === "github") {
      const url = `https://api.github.com/repos/${ref.repoOrProject}/issues/${ref.issueNumber}/comments`;
      const res = await doFetch(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "x-github-api-version": "2022-11-28",
          "content-type": "application/json",
          "user-agent": "ldca-daemon",
        },
        body: JSON.stringify({ body: commentBody }),
        signal: AbortSignal.timeout(15_000),
      });
      const text = await res.text();
      if (!res.ok) {
        return { ok: false, error: `GitHub API ${res.status}: ${text.slice(0, 240)}` };
      }
      let json: Record<string, unknown> = {};
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        json = {};
      }
      return {
        ok: true,
        ...(json.id !== undefined ? { commentId: String(json.id) } : {}),
        ...(typeof json.html_url === "string" ? { commentUrl: json.html_url } : {}),
      };
    }

    // GitLab
    const base = (ref.gitlabBaseUrl || "https://gitlab.com").replace(/\/+$/, "");
    const encodedProject = encodeURIComponent(ref.repoOrProject);
    const url = `${base}/api/v4/projects/${encodedProject}/issues/${ref.issueNumber}/notes`;
    const res = await doFetch(url, {
      method: "POST",
      headers: {
        "private-token": token,
        "content-type": "application/json",
        "user-agent": "ldca-daemon",
      },
      body: JSON.stringify({ body: commentBody }),
      signal: AbortSignal.timeout(15_000),
    });
    const text = await res.text();
    if (!res.ok) {
      return { ok: false, error: `GitLab API ${res.status}: ${text.slice(0, 240)}` };
    }
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = {};
    }
    return {
      ok: true,
      ...(json.id !== undefined ? { commentId: String(json.id) } : {}),
      ...(ref.issueUrl && json.id !== undefined ? { commentUrl: `${ref.issueUrl}#note_${json.id}` } : {}),
    };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function deliverQuestionNotification(params: {
  question: TaskQuestionRecord;
  workspaceId: string;
  db: FactoryDatabase;
  authManager: Pick<AuthSessionManager, "getValidToken">;
  fetchImpl?: typeof fetch;
  desktopNotify?: typeof sendDesktopNotification;
}): Promise<TaskQuestionRecord> {
  const { question, workspaceId, db, authManager } = params;
  const notifyDesktop = params.desktopNotify ?? sendDesktopNotification;
  const preview =
    question.question.length > 140 ? `${question.question.slice(0, 137)}...` : question.question;

  if (question.channel === "github" || question.channel === "gitlab") {
    const provider = question.channel;
    let token: string | null = null;
    for (const keyName of [`notify:${provider}`, provider]) {
      const res = await authManager.getValidToken(makeDummyMcp(keyName), Date.now(), workspaceId);
      if (res?.ok) {
        token = res.token;
        break;
      }
    }

    if (!token) {
      const errMsg = `No ${provider} API reply token saved in vault (add "notify:${provider}" in Webhooks). Falling back to local UI & desktop notification.`;
      await notifyDesktop({
        title: `LDCA: Agent needs input (${provider} reply unavailable)`,
        body: `${question.taskId}: ${preview}`,
      });
      const updated = db.questions.updateDelivery(workspaceId, question.id, {
        deliveryStatus: "failed",
        deliveryError: errMsg,
      });
      await db.forWorkspace(workspaceId).appendEvent(
        {
          ts: new Date().toISOString(),
          taskId: question.taskId,
          source: "gateway",
          kind: "info",
          message: errMsg,
          data: { questionId: question.id, channel: provider },
        },
        { attempt: question.attempt }
      );
      return updated ?? question;
    }

    const posted = await postIssueQuestionComment({
      question,
      token,
      fetchImpl: params.fetchImpl,
    });
    if (posted.ok) {
      const nextRef: QuestionExternalRef | null = question.externalRef
        ? {
            ...question.externalRef,
            ...(posted.commentId ? { commentId: posted.commentId } : {}),
            ...(posted.commentUrl ? { commentUrl: posted.commentUrl } : {}),
          }
        : null;
      const updated = db.questions.updateDelivery(workspaceId, question.id, {
        deliveryStatus: "sent",
        deliveryError: null,
        externalRef: nextRef,
      });
      await db.forWorkspace(workspaceId).appendEvent(
        {
          ts: new Date().toISOString(),
          taskId: question.taskId,
          source: "gateway",
          kind: "info",
          message: `Posted question reply to ${provider} issue ${question.externalRef?.repoOrProject}#${question.externalRef?.issueNumber}${question.mention ? ` mentioning ${question.mention}` : ""}`,
          data: { questionId: question.id, commentUrl: posted.commentUrl ?? null },
        },
        { attempt: question.attempt }
      );
      return updated ?? question;
    }

    await notifyDesktop({
      title: `LDCA: Agent needs input (${provider} post failed)`,
      body: `${question.taskId}: ${preview}`,
    });
    const updated = db.questions.updateDelivery(workspaceId, question.id, {
      deliveryStatus: "failed",
      deliveryError: posted.error,
    });
    await db.forWorkspace(workspaceId).appendEvent(
      {
        ts: new Date().toISOString(),
        taskId: question.taskId,
        source: "gateway",
        kind: "error",
        message: `Failed to post question reply to ${provider}: ${posted.error}`,
        data: { questionId: question.id },
      },
      { attempt: question.attempt }
    );
    return updated ?? question;
  }

  // Local task -> desktop notification + LDCA UI
  const desktopRes = await notifyDesktop({
    title: "LDCA: Agent needs your input",
    body: `${question.taskId}: ${preview}`,
  });
  const updated = db.questions.updateDelivery(workspaceId, question.id, {
    deliveryStatus: desktopRes.ok ? "sent" : "none",
    deliveryError: desktopRes.ok ? null : desktopRes.error ?? null,
  });
  return updated ?? question;
}
