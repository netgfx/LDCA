export type AgentActivityKind =
  | "init"
  | "thinking"
  | "assistant"
  | "tool_use"
  | "tool_result"
  | "result"
  | "error"
  | "log";

export interface AgentActivityItem {
  id: string;
  kind: AgentActivityKind;
  label: string;
  summary: string;
  detail?: string;
  toolName?: string;
  ts?: string;
  isError?: boolean;
}

export interface AgentActivityFeed {
  isLive: boolean;
  source: "live.log" | "logs.txt" | null;
  bytes: number;
  totalItems: number;
  items: AgentActivityItem[];
}

const DEFAULT_MAX_ITEMS = 120;
const DEFAULT_MAX_DETAIL = 2000;

function clip(text: string, maxLen: number): string {
  const clean = text.trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen)}…`;
}

function oneLine(text: string, maxLen = 140): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

function summarizeToolInput(name: string, input: Record<string, unknown>): {
  summary: string;
  detail: string;
} {
  let summary = "";
  if (typeof input.description === "string" && input.description.trim()) {
    summary = input.description.trim();
  } else if (typeof input.file_path === "string" && input.file_path.trim()) {
    summary = input.file_path.trim();
  } else if (typeof input.path === "string" && input.path.trim()) {
    summary = input.path.trim();
  } else if (typeof input.pattern === "string" && input.pattern.trim()) {
    summary = input.pattern.trim();
  } else if (typeof input.command === "string" && input.command.trim()) {
    summary = oneLine(input.command, 140);
  } else if (typeof input.query === "string" && input.query.trim()) {
    summary = input.query.trim();
  } else {
    summary = oneLine(JSON.stringify(input), 120);
  }

  let detail: string;
  if (typeof input.command === "string") {
    detail = clip(input.command, DEFAULT_MAX_DETAIL);
  } else if (typeof input.content === "string" && typeof input.file_path === "string") {
    detail = clip(`${input.file_path}\n---\n${input.content}`, DEFAULT_MAX_DETAIL);
  } else {
    detail = clip(JSON.stringify(input, null, 2), DEFAULT_MAX_DETAIL);
  }
  return { summary: oneLine(summary || name, 140), detail };
}

function extractToolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const p of content) {
      if (typeof p === "string") parts.push(p);
      else if (p && typeof p === "object" && typeof (p as Record<string, unknown>).text === "string") {
        parts.push((p as Record<string, unknown>).text as string);
      }
    }
    return parts.join("\n");
  }
  if (content && typeof content === "object") {
    return JSON.stringify(content, null, 2);
  }
  return "";
}

/**
 * Parses raw container output (Claude Code stream-json or plain CLI logs)
 * into a compact, readable timeline of thinking, assistant text, tool uses,
 * tool results, errors, and final result summaries.
 */
export function parseAgentActivity(
  raw: string,
  opts: { maxItems?: number } = {}
): { items: AgentActivityItem[]; totalItems: number } {
  const maxItems = opts.maxItems ?? DEFAULT_MAX_ITEMS;
  if (!raw || !raw.trim()) {
    return { items: [], totalItems: 0 };
  }

  const items: AgentActivityItem[] = [];
  const toolNamesById = new Map<string, string>();
  let seq = 0;
  let inStderrSection = false;
  let pendingThinkingTokens: number | null = null;
  let pendingThinkingIdx: number | null = null;

  const push = (item: Omit<AgentActivityItem, "id">) => {
    const next: AgentActivityItem = { id: `act-${++seq}`, ...item };
    items.push(next);
    return items.length - 1;
  };
  const resetThinkingCounter = () => {
    pendingThinkingTokens = null;
    pendingThinkingIdx = null;
  };

  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (trimmed === "[stderr]") {
      inStderrSection = true;
      continue;
    }
    if (trimmed.startsWith("=== ") && trimmed.endsWith(" ===")) {
      inStderrSection = false;
      resetThinkingCounter();
      push({
        kind: "log",
        label: "Stage",
        summary: oneLine(trimmed.replace(/^=== | ===$/g, ""), 140),
      });
      continue;
    }

    const isPrefixedStderr = trimmed.startsWith("[stderr] ");
    const line = isPrefixedStderr ? trimmed.slice("[stderr] ".length).trim() : trimmed;
    if (!line) continue;

    if (!isPrefixedStderr && line.startsWith("{")) {
      let obj: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          obj = parsed as Record<string, unknown>;
        }
      } catch {
        obj = null;
      }

      if (obj && typeof obj.type === "string") {
        const ts = typeof obj.written_at === "string"
          ? obj.written_at
          : typeof obj.timestamp === "string"
            ? obj.timestamp
            : undefined;

        if (obj.type === "rate_limit_event") {
          continue;
        }

        if (obj.type === "system" && obj.subtype === "thinking_tokens") {
          const est = typeof obj.estimated_tokens === "number" ? obj.estimated_tokens : null;
          if (est !== null && pendingThinkingIdx !== null && pendingThinkingTokens !== null) {
            pendingThinkingTokens = est;
            items[pendingThinkingIdx] = {
              ...items[pendingThinkingIdx]!,
              summary: `Thinking (~${est} tokens)`,
              ...(ts ? { ts } : {}),
            };
          } else {
            pendingThinkingTokens = est ?? 0;
            pendingThinkingIdx = push({
              kind: "thinking",
              label: "Thinking",
              summary: est !== null ? `Thinking (~${est} tokens)` : "Thinking…",
              ...(ts ? { ts } : {}),
            });
          }
          continue;
        }

        if (obj.type === "system" && obj.subtype === "init") {
          resetThinkingCounter();
          const model = typeof obj.model === "string" ? obj.model : "unknown";
          const cwd = typeof obj.cwd === "string" ? obj.cwd : "/workspace";
          const toolsCount = Array.isArray(obj.tools) ? obj.tools.length : 0;
          push({
            kind: "init",
            label: "Session",
            summary: `Started · model=${model} · cwd=${cwd}${toolsCount ? ` · ${toolsCount} tools` : ""}`,
            ...(ts ? { ts } : {}),
          });
          continue;
        }

        if (obj.type === "assistant") {
          const isErr =
            obj.is_api_error_message === true || Boolean(obj.error) || Boolean(obj.api_error);
          const msg = obj.message as Record<string, unknown> | undefined;
          const blocks = Array.isArray(msg?.content) ? msg.content : [];
          for (const rawBlock of blocks) {
            if (!rawBlock || typeof rawBlock !== "object") continue;
            const block = rawBlock as Record<string, unknown>;
            if (block.type === "thinking") {
              const text = typeof block.thinking === "string" ? block.thinking.trim() : "";
              if (text) {
                resetThinkingCounter();
                push({
                  kind: "thinking",
                  label: "Thinking",
                  summary: oneLine(text, 160),
                  detail: text.length > 160 ? clip(text, DEFAULT_MAX_DETAIL) : undefined,
                  ...(ts ? { ts } : {}),
                });
              }
            } else if (block.type === "text") {
              const text = typeof block.text === "string" ? block.text.trim() : "";
              if (!text) continue;
              resetThinkingCounter();
              push({
                kind: isErr ? "error" : "assistant",
                label: isErr ? "API Error" : "Agent",
                summary: oneLine(text, 180),
                detail: text.length > 180 ? clip(text, DEFAULT_MAX_DETAIL) : undefined,
                isError: isErr || undefined,
                ...(ts ? { ts } : {}),
              });
            } else if (block.type === "tool_use") {
              resetThinkingCounter();
              const toolName = typeof block.name === "string" ? block.name : "tool";
              const toolId = typeof block.id === "string" ? block.id : "";
              if (toolId) toolNamesById.set(toolId, toolName);
              const inp =
                block.input && typeof block.input === "object" && !Array.isArray(block.input)
                  ? (block.input as Record<string, unknown>)
                  : {};
              const { summary, detail } = summarizeToolInput(toolName, inp);
              push({
                kind: "tool_use",
                label: toolName,
                toolName,
                summary,
                detail,
                ...(ts ? { ts } : {}),
              });
            }
          }
          continue;
        }

        if (obj.type === "user") {
          resetThinkingCounter();
          const msg = obj.message as Record<string, unknown> | undefined;
          const blocks = Array.isArray(msg?.content) ? msg.content : [];
          for (const rawBlock of blocks) {
            if (!rawBlock || typeof rawBlock !== "object") continue;
            const block = rawBlock as Record<string, unknown>;
            if (block.type === "tool_result") {
              const toolUseId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
              const matchedTool = toolNamesById.get(toolUseId);
              const isErr = Boolean(block.is_error);
              const text = extractToolResultText(block.content);
              const lineCount = text ? text.split(/\r?\n/).length : 0;
              const preview = text
                ? oneLine(text, 140)
                : isErr
                  ? "(tool returned error)"
                  : "(empty output)";
              push({
                kind: isErr ? "error" : "tool_result",
                label: matchedTool ? `${matchedTool} result` : "Result",
                toolName: matchedTool,
                summary: lineCount > 1 ? `${preview} (${lineCount} lines)` : preview,
                detail: text ? clip(text, DEFAULT_MAX_DETAIL) : undefined,
                isError: isErr || undefined,
                ...(ts ? { ts } : {}),
              });
            }
          }
          continue;
        }

        if (obj.type === "result") {
          resetThinkingCounter();
          const isErr = Boolean(obj.is_error);
          const text = typeof obj.result === "string" ? obj.result : "";
          const metaParts: string[] = [];
          if (typeof obj.num_turns === "number") metaParts.push(`${obj.num_turns} turns`);
          if (typeof obj.duration_ms === "number") metaParts.push(`${(obj.duration_ms / 1000).toFixed(1)}s`);
          if (typeof obj.total_cost_usd === "number") metaParts.push(`$${obj.total_cost_usd.toFixed(2)}`);
          push({
            kind: isErr ? "error" : "result",
            label: isErr ? "Run Failed" : "Final Result",
            summary: `${metaParts.length ? `${metaParts.join(" · ")} — ` : ""}${oneLine(text || "(no result text)", 150)}`,
            detail: text ? clip(text, DEFAULT_MAX_DETAIL) : undefined,
            isError: isErr || undefined,
            ...(ts ? { ts } : {}),
          });
          continue;
        }

        // Skip unrecognized structured JSON frames rather than dumping raw JSON blobs.
        continue;
      }
    }

    // Plain stdout/stderr lines (bootstrap, demo-builder, codex/gemini/antigravity, git clone).
    const looksError =
      /^(?:\[bootstrap\] Error:|Error:|fatal:|EACCES|EAI_AGAIN|Trying to pull localhost\/)/i.test(line);
    if (
      inStderrSection &&
      /^(?:To |You can |If you |Or undo |Turn off |git switch )/.test(line)
    ) {
      continue;
    }
    resetThinkingCounter();
    push({
      kind: looksError ? "error" : "log",
      label: isPrefixedStderr || inStderrSection ? "stderr" : line.startsWith("[bootstrap]") ? "bootstrap" : "output",
      summary: oneLine(line, 180),
      detail: line.length > 180 ? clip(line, DEFAULT_MAX_DETAIL) : undefined,
      isError: looksError || undefined,
    });
  }

  const totalItems = items.length;
  return {
    items: totalItems > maxItems ? items.slice(totalItems - maxItems) : items,
    totalItems,
  };
}
