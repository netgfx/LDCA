import type { Hono } from "hono";
import {
  extractIssueOrigin,
  normalizeMention,
  TaskQuestionCreateInputSchema,
  type QuestionChannel,
  type QuestionExternalRef,
  type StoredTaskRecord,
  type TaskQuestionRecord,
} from "@ldca/contracts";
import { detectSecretPattern } from "../memory/service.js";
import { PayloadTooLargeError, readBodyWithLimit } from "../signatures.js";

/**
 * Pure Web-standard Hono broker route for agent human-in-the-loop questions (`POST /broker/questions`).
 * Authenticated via ephemeral LDCA_TASK_TOKEN; runs identically on Node.js and Cloudflare Workers.
 */

export interface BrokerQuestionStorePort {
  createAndPauseTask(params: {
    workspaceId: string;
    taskId: string;
    attempt: number;
    question: string;
    options: string[];
    context?: string | null;
    channel: QuestionChannel;
    mention?: string | null;
    externalRef?: QuestionExternalRef | null;
    nowMs?: number;
  }): { ok: true; record: TaskQuestionRecord } | { ok: false; reason: "already_open" | "not_running" };
  listQuestionsForTask(workspaceId: string, taskId: string): TaskQuestionRecord[];
}

export function mountQuestionBrokerRoutes(params: {
  app: Hono;
  questionStore: BrokerQuestionStorePort;
  resolveTask: (authHeader: string | undefined) => Promise<{
    auth: { taskId: string; workspaceId: string; attempt: number };
    task: StoredTaskRecord;
  } | null>;
  onQuestionCreated?: (
    question: TaskQuestionRecord,
    task: StoredTaskRecord
  ) => Promise<TaskQuestionRecord | null | void> | TaskQuestionRecord | null | void;
  maxRequestBytes?: number;
}): void {
  const { app, questionStore, resolveTask, onQuestionCreated } = params;
  const maxRequestBytes = params.maxRequestBytes ?? 16 * 1024;

  app.get("/broker/questions", async (c) => {
    const resolved = await resolveTask(c.req.header("authorization"));
    if (!resolved) return c.json({ error: "Unauthorized task token" }, 401);
    const items = questionStore.listQuestionsForTask(
      resolved.auth.workspaceId,
      resolved.auth.taskId
    );
    return c.json({ questions: items });
  });

  app.post("/broker/questions", async (c) => {
    const resolved = await resolveTask(c.req.header("authorization"));
    if (!resolved) return c.json({ error: "Unauthorized task token" }, 401);

    let rawBytes: Uint8Array;
    try {
      rawBytes = await readBodyWithLimit(c.req.raw, maxRequestBytes);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        return c.json({ error: err.message }, 413);
      }
      return c.json({ error: "Failed to read request body" }, 400);
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(new TextDecoder().decode(rawBytes));
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const parsed = TaskQuestionCreateInputSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return c.json(
        { error: parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ") },
        400
      );
    }

    const { question, options, context } = parsed.data;

    // Never allow secret material to leak to public GitHub/GitLab issue replies or desktop toasts.
    const combined = [question, ...options, context ?? ""].join("\n");
    const secretHit = detectSecretPattern(combined);
    if (secretHit) {
      return c.json(
        { error: `Refused question containing potential secret material (${secretHit})` },
        422
      );
    }

    const origin = extractIssueOrigin(resolved.task.envelope.metadata);
    const channel: QuestionChannel = origin ? origin.provider : "local";
    const mention = origin ? normalizeMention(origin.creatorLogin) : null;

    const created = questionStore.createAndPauseTask({
      workspaceId: resolved.auth.workspaceId,
      taskId: resolved.auth.taskId,
      attempt: resolved.auth.attempt,
      question,
      options,
      context: context || null,
      channel,
      mention,
      externalRef: origin ? { ...origin } : null,
    });

    if (!created.ok) {
      return c.json(
        {
          error:
            created.reason === "already_open"
              ? "This task already has an open question awaiting a response"
              : "Task is not currently running and cannot pause for a question",
        },
        409
      );
    }

    let finalRecord = created.record;
    if (onQuestionCreated) {
      try {
        const updated = await onQuestionCreated(created.record, resolved.task);
        if (updated) finalRecord = updated;
      } catch {
        // Outbound notification errors never fail pausing the task.
      }
    }

    return c.json(
      {
        ok: true,
        questionId: finalRecord.id,
        status: finalRecord.status,
        channel: finalRecord.channel,
        mention: finalRecord.mention,
        deliveryStatus: finalRecord.deliveryStatus,
        deliveryError: finalRecord.deliveryError,
      },
      201
    );
  });
}
