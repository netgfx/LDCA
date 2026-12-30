import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
  QuestionAnswerSource,
  QuestionChannel,
  QuestionDeliveryStatus,
  QuestionExternalRef,
  QuestionStatus,
  TaskQuestionRecord,
} from "@ldca/contracts";
import type { SqliteTxRunner } from "./sqlite.js";

interface QuestionRow {
  id: string;
  workspace_id: string;
  task_id: string;
  attempt: number;
  question: string;
  options_json: string;
  context: string | null;
  status: QuestionStatus;
  channel: QuestionChannel;
  mention: string | null;
  external_ref_json: string | null;
  delivery_status: QuestionDeliveryStatus;
  delivery_error: string | null;
  answer: string | null;
  answered_by: string | null;
  answer_source: QuestionAnswerSource | null;
  created_at: string;
  answered_at: string | null;
}

function mapQuestionRow(row: QuestionRow): TaskQuestionRecord {
  let options: string[] = [];
  try {
    const parsed = JSON.parse(row.options_json) as unknown;
    if (Array.isArray(parsed)) options = parsed.map(String);
  } catch {
    options = [];
  }
  let externalRef: QuestionExternalRef | null = null;
  if (row.external_ref_json) {
    try {
      externalRef = JSON.parse(row.external_ref_json) as QuestionExternalRef;
    } catch {
      externalRef = null;
    }
  }
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    taskId: row.task_id,
    attempt: row.attempt,
    question: row.question,
    options,
    context: row.context,
    status: row.status,
    channel: row.channel,
    mention: row.mention,
    externalRef,
    deliveryStatus: row.delivery_status,
    deliveryError: row.delivery_error,
    answer: row.answer,
    answeredBy: row.answered_by,
    answerSource: row.answer_source,
    createdAt: row.created_at,
    answeredAt: row.answered_at,
  };
}

const QUESTION_INTERNALS = new WeakMap<
  SqliteTaskQuestionStore,
  { db: DatabaseSync; tx: SqliteTxRunner }
>();

function getQuestionState(store: SqliteTaskQuestionStore) {
  return QUESTION_INTERNALS.get(store)!;
}

export class SqliteTaskQuestionStore {
  constructor(db: DatabaseSync, tx: SqliteTxRunner) {
    QUESTION_INTERNALS.set(this, { db, tx });
  }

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
  }): { ok: true; record: TaskQuestionRecord } | { ok: false; reason: "already_open" | "not_running" } {
    const nowMs = params.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const id = `q_${nowMs.toString(36)}_${randomBytes(4).toString("hex")}`;

    const { db, tx } = getQuestionState(this);
    return tx.runSync(() => {
      const existingOpen = db
        .prepare(
          "SELECT id FROM task_questions WHERE workspace_id = ? AND task_id = ? AND status = 'open' LIMIT 1"
        )
        .get(params.workspaceId, params.taskId) as { id: string } | undefined;
      if (existingOpen) {
        return { ok: false as const, reason: "already_open" as const };
      }

      const taskRow = db
        .prepare("SELECT state, lease_epoch FROM tasks WHERE workspace_id = ? AND id = ?")
        .get(params.workspaceId, params.taskId) as { state: string; lease_epoch: number } | undefined;
      if (!taskRow || !["provisioning", "running", "verifying"].includes(taskRow.state)) {
        return { ok: false as const, reason: "not_running" as const };
      }

      db
        .prepare(
          `INSERT INTO task_questions (
            id, workspace_id, task_id, attempt, question, options_json, context,
            status, channel, mention, external_ref_json, delivery_status, delivery_error,
            answer, answered_by, answer_source, created_at, answered_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, 'none', NULL, NULL, NULL, NULL, ?, NULL)`
        )
        .run(
          id,
          params.workspaceId,
          params.taskId,
          params.attempt,
          params.question,
          JSON.stringify(params.options),
          params.context ?? null,
          params.channel,
          params.mention ?? null,
          params.externalRef ? JSON.stringify(params.externalRef) : null,
          nowIso
        );

      // Pause task into waiting_for_response and clear lease so worker slots are freed cleanly.
      db
        .prepare(
          `UPDATE tasks
           SET state = 'waiting_for_response',
               lease_owner = NULL,
               lease_expires_ms = NULL,
               updated_at = ?
           WHERE workspace_id = ? AND id = ? AND state IN ('provisioning', 'running', 'verifying')`
        )
        .run(nowIso, params.workspaceId, params.taskId);

      db
        .prepare(
          `INSERT INTO events (workspace_id, task_id, attempt, ts, source, kind, message, data_json)
           VALUES (?, ?, ?, ?, 'gateway', 'question_asked', ?, ?)`
        )
        .run(
          params.workspaceId,
          params.taskId,
          params.attempt,
          nowIso,
          `Agent asked a question (${params.channel}): ${params.question.slice(0, 140)}`,
          JSON.stringify({
            questionId: id,
            channel: params.channel,
            mention: params.mention ?? null,
            optionCount: params.options.length,
          })
        );

      const created = db
        .prepare("SELECT * FROM task_questions WHERE id = ?")
        .get(id) as unknown as QuestionRow;
      return { ok: true as const, record: mapQuestionRow(created) };
    });
  }

  getQuestion(workspaceId: string, questionId: string): TaskQuestionRecord | null {
    const row = getQuestionState(this).db
      .prepare("SELECT * FROM task_questions WHERE workspace_id = ? AND id = ?")
      .get(workspaceId, questionId) as unknown as QuestionRow | undefined;
    return row ? mapQuestionRow(row) : null;
  }

  getOpenQuestionForTask(workspaceId: string, taskId: string): TaskQuestionRecord | null {
    const row = getQuestionState(this).db
      .prepare(
        "SELECT * FROM task_questions WHERE workspace_id = ? AND task_id = ? AND status = 'open' ORDER BY created_at DESC LIMIT 1"
      )
      .get(workspaceId, taskId) as unknown as QuestionRow | undefined;
    return row ? mapQuestionRow(row) : null;
  }

  listQuestionsForTask(workspaceId: string, taskId: string): TaskQuestionRecord[] {
    const rows = getQuestionState(this).db
      .prepare(
        "SELECT * FROM task_questions WHERE workspace_id = ? AND task_id = ? ORDER BY created_at ASC"
      )
      .all(workspaceId, taskId) as unknown as QuestionRow[];
    return rows.map(mapQuestionRow);
  }

  listOpenQuestions(workspaceId?: string): TaskQuestionRecord[] {
    const { db } = getQuestionState(this);
    const rows = workspaceId
      ? (db
          .prepare(
            "SELECT * FROM task_questions WHERE workspace_id = ? AND status = 'open' ORDER BY created_at DESC"
          )
          .all(workspaceId) as unknown as QuestionRow[])
      : (db
          .prepare("SELECT * FROM task_questions WHERE status = 'open' ORDER BY created_at DESC")
          .all() as unknown as QuestionRow[]);
    return rows.map(mapQuestionRow);
  }

  updateDelivery(
    workspaceId: string,
    questionId: string,
    update: {
      deliveryStatus: QuestionDeliveryStatus;
      deliveryError?: string | null;
      externalRef?: QuestionExternalRef | null;
    }
  ): TaskQuestionRecord | null {
    getQuestionState(this).db
      .prepare(
        `UPDATE task_questions
         SET delivery_status = ?,
             delivery_error = ?,
             external_ref_json = COALESCE(?, external_ref_json)
         WHERE workspace_id = ? AND id = ?`
      )
      .run(
        update.deliveryStatus,
        update.deliveryError ?? null,
        update.externalRef ? JSON.stringify(update.externalRef) : null,
        workspaceId,
        questionId
      );
    return this.getQuestion(workspaceId, questionId);
  }

  findOpenForIssue(
    workspaceId: string,
    provider: "github" | "gitlab",
    repoOrProject: string,
    issueNumber: number
  ): TaskQuestionRecord | null {
    const rows = getQuestionState(this).db
      .prepare(
        `SELECT * FROM task_questions
         WHERE workspace_id = ? AND status = 'open' AND channel = ?
         ORDER BY created_at DESC`
      )
      .all(workspaceId, provider) as unknown as QuestionRow[];
    const needle = repoOrProject.trim().toLowerCase();
    for (const row of rows) {
      const q = mapQuestionRow(row);
      if (
        q.externalRef &&
        q.externalRef.provider === provider &&
        q.externalRef.issueNumber === issueNumber &&
        q.externalRef.repoOrProject.trim().toLowerCase() === needle
      ) {
        return q;
      }
    }
    return null;
  }

  /**
   * Atomically record human answer and requeue task so the agent resumes immediately.
   * Bumps `max_attempts` so answering questions never exhausts the retry budget while
   * keeping each attempt's artifacts/events isolated.
   */
  answerAndRequeueTask(params: {
    workspaceId: string;
    taskId: string;
    questionId?: string;
    answer: string;
    answeredBy?: string | null;
    answerSource: QuestionAnswerSource;
    nowMs?: number;
  }): TaskQuestionRecord | null {
    const nowMs = params.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const { db, tx } = getQuestionState(this);

    return tx.runSync(() => {
      const row = params.questionId
        ? (db
            .prepare(
              "SELECT * FROM task_questions WHERE workspace_id = ? AND task_id = ? AND id = ? AND status = 'open'"
            )
            .get(params.workspaceId, params.taskId, params.questionId) as unknown as QuestionRow | undefined)
        : (db
            .prepare(
              "SELECT * FROM task_questions WHERE workspace_id = ? AND task_id = ? AND status = 'open' ORDER BY created_at DESC LIMIT 1"
            )
            .get(params.workspaceId, params.taskId) as unknown as QuestionRow | undefined);
      if (!row) return null;

      const taskRow = db
        .prepare("SELECT state, attempts FROM tasks WHERE workspace_id = ? AND id = ?")
        .get(params.workspaceId, params.taskId) as { state: string; attempts: number } | undefined;
      if (!taskRow || taskRow.state !== "waiting_for_response") {
        return null;
      }

      const upd = db
        .prepare(
          `UPDATE task_questions
           SET status = 'answered',
               answer = ?,
               answered_by = ?,
               answer_source = ?,
               answered_at = ?
           WHERE id = ? AND status = 'open'`
        )
        .run(
          params.answer,
          params.answeredBy ?? null,
          params.answerSource,
          nowIso,
          row.id
        );
      if (Number(upd.changes) === 0) return null;

      db
        .prepare(
          `UPDATE tasks
           SET state = 'queued',
               lease_owner = NULL,
               lease_expires_ms = NULL,
               not_before_ms = ?,
               max_attempts = CASE WHEN max_attempts <= attempts THEN attempts + 1 ELSE max_attempts END,
               updated_at = ?
           WHERE workspace_id = ? AND id = ? AND state = 'waiting_for_response'`
        )
        .run(nowMs, nowIso, params.workspaceId, params.taskId);

      const who = params.answeredBy ? `${params.answeredBy} via ${params.answerSource}` : params.answerSource;
      db
        .prepare(
          `INSERT INTO events (workspace_id, task_id, attempt, ts, source, kind, message, data_json)
           VALUES (?, ?, ?, ?, 'gateway', 'question_answered', ?, ?)`
        )
        .run(
          params.workspaceId,
          params.taskId,
          taskRow.attempts,
          nowIso,
          `Question answered by ${who}; task requeued to resume`,
          JSON.stringify({
            questionId: row.id,
            answerSource: params.answerSource,
            answeredBy: params.answeredBy ?? null,
          })
        );

      const updated = db
        .prepare("SELECT * FROM task_questions WHERE id = ?")
        .get(row.id) as unknown as QuestionRow;
      return mapQuestionRow(updated);
    });
  }

  cancelOpenQuestionsForTask(workspaceId: string, taskId: string, nowIso = new Date().toISOString()): number {
    const res = getQuestionState(this).db
      .prepare(
        `UPDATE task_questions
         SET status = 'cancelled', answered_at = COALESCE(answered_at, ?)
         WHERE workspace_id = ? AND task_id = ? AND status = 'open'`
      )
      .run(nowIso, workspaceId, taskId);
    return Number(res.changes);
  }
}
