import { z } from "zod";

/**
 * Pure Web-standard contracts for agent human-in-the-loop questions (zero Node built-ins).
 * Shared across local SQLite, Broker API, Hooks API, Control API, UI, and Cloudflare Workers.
 */

export const QUESTION_STATUSES = ["open", "answered", "cancelled"] as const;
export const QuestionStatusSchema = z.enum(QUESTION_STATUSES);
export type QuestionStatus = z.infer<typeof QuestionStatusSchema>;

export const QUESTION_CHANNELS = ["local", "github", "gitlab"] as const;
export const QuestionChannelSchema = z.enum(QUESTION_CHANNELS);
export type QuestionChannel = z.infer<typeof QuestionChannelSchema>;

export const QUESTION_DELIVERY_STATUSES = ["none", "sent", "failed"] as const;
export const QuestionDeliveryStatusSchema = z.enum(QUESTION_DELIVERY_STATUSES);
export type QuestionDeliveryStatus = z.infer<typeof QuestionDeliveryStatusSchema>;

export const QUESTION_ANSWER_SOURCES = ["ui", "api", "github", "gitlab"] as const;
export const QuestionAnswerSourceSchema = z.enum(QUESTION_ANSWER_SOURCES);
export type QuestionAnswerSource = z.infer<typeof QuestionAnswerSourceSchema>;

export const LDCA_QUESTION_MARKER_PREFIX = "<!-- ldca-question:";

export const IssueOriginSchema = z.object({
  provider: z.enum(["github", "gitlab"]),
  repoOrProject: z.string().min(1),
  issueNumber: z.number().int().positive(),
  creatorLogin: z.string().min(1).optional(),
  issueUrl: z.string().optional(),
  gitlabBaseUrl: z.string().optional(),
});
export type IssueOrigin = z.infer<typeof IssueOriginSchema>;

export interface QuestionExternalRef extends IssueOrigin {
  commentId?: string;
  commentUrl?: string;
}

export interface TaskQuestionRecord {
  id: string;
  workspaceId: string;
  taskId: string;
  attempt: number;
  question: string;
  options: string[];
  context: string | null;
  status: QuestionStatus;
  channel: QuestionChannel;
  mention: string | null;
  externalRef: QuestionExternalRef | null;
  deliveryStatus: QuestionDeliveryStatus;
  deliveryError: string | null;
  answer: string | null;
  answeredBy: string | null;
  answerSource: QuestionAnswerSource | null;
  createdAt: string;
  answeredAt: string | null;
}

export const TaskQuestionCreateInputSchema = z
  .object({
    question: z.string().trim().min(5).max(2000),
    options: z.array(z.string().trim().min(1).max(200)).max(6).default([]),
    context: z.string().trim().max(2000).optional(),
  })
  .strict();
export type TaskQuestionCreateInput = z.infer<typeof TaskQuestionCreateInputSchema>;

export const TaskQuestionAnswerInputSchema = z
  .object({
    answer: z.string().trim().min(1).max(4000),
    questionId: z.string().trim().min(1).max(128).optional(),
    answeredBy: z.string().trim().min(1).max(100).optional(),
  })
  .strict();
export type TaskQuestionAnswerInput = z.infer<typeof TaskQuestionAnswerInputSchema>;

/** Safely extract GitHub/GitLab issue origin metadata from a TaskEnvelope. */
export function extractIssueOrigin(metadata: Record<string, unknown> | undefined): IssueOrigin | null {
  if (!metadata || typeof metadata !== "object") return null;
  const raw = metadata.issueOrigin;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const parsed = IssueOriginSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function normalizeMention(login: string | undefined): string | null {
  if (!login) return null;
  const clean = login.trim().replace(/^@+/, "");
  if (!/^[a-zA-Z0-9._-]+$/.test(clean)) return null;
  return `@${clean}`;
}

export function formatQuestionMarker(questionId: string): string {
  return `${LDCA_QUESTION_MARKER_PREFIX}${questionId} -->`;
}

export function hasQuestionMarker(text: string): boolean {
  return text.includes(LDCA_QUESTION_MARKER_PREFIX);
}

/** Build the Markdown reply posted to a GitHub or GitLab issue when the agent asks a question. */
export function formatIssueQuestionComment(q: {
  id: string;
  taskId: string;
  question: string;
  options: string[];
  context?: string | null;
  mention?: string | null;
}): string {
  const lines: string[] = [formatQuestionMarker(q.id)];
  const greeting = q.mention ? `${q.mention} — **LDCA needs your input to continue:**` : "**LDCA needs your input to continue:**";
  lines.push(greeting, "", q.question.trim());

  if (q.context?.trim()) {
    lines.push("", `> ${q.context.trim().replace(/\r?\n/g, "\n> ")}`);
  }
  if (q.options.length > 0) {
    lines.push("", "**Options:**");
    q.options.forEach((opt, i) => {
      lines.push(`${i + 1}. ${opt}`);
    });
  }
  lines.push(
    "",
    `Reply directly to this issue (e.g. an option number/label or your answer), or answer inside the LDCA UI. Task \`${q.taskId}\` is paused in **Waiting for Response** and will resume automatically once answered.`
  );
  return lines.join("\n");
}

/** Append durable human Q&A history to the agent's stdin prompt on resume. */
export function buildQuestionsResumePrompt(questions: readonly TaskQuestionRecord[]): string {
  const answered = questions.filter((q) => q.status === "answered" && q.answer);
  if (answered.length === 0) return "";
  const blocks: string[] = [
    "## Human Answers (Resume & Continue)",
    "The host paused this task while waiting for human input. Use the answers below to continue and finish the task without re-asking answered questions.",
  ];
  answered.forEach((q, idx) => {
    const who = q.answeredBy ? `${q.answeredBy} via ${q.answerSource ?? "ui"}` : q.answerSource ?? "operator";
    blocks.push("", `### Question ${idx + 1}`, q.question);
    if (q.options.length > 0) {
      blocks.push(`Options offered: ${q.options.map((o, i) => `${i + 1}) ${o}`).join(" · ")}`);
    }
    blocks.push(`**Answer (${who}):** ${q.answer}`);
  });
  return blocks.join("\n");
}
