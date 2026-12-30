import test from "node:test";
import assert from "node:assert/strict";
import { buildActionDagLayout, type RunEventItem } from "../packages/ui/src/action-dag.js";
import { parseAgentActivity } from "../packages/ui/src/agent-activity.js";

test("buildActionDagLayout arranges spine, branches egress/errors cleanly without overlap, and tracks live tail", () => {
  const events: RunEventItem[] = [
    { ts: "2026-12-28T08:15:34.000Z", source: "gateway", kind: "state", message: 'Enqueued task "Project Summary" for agent "claude-code"' },
    { ts: "2026-12-28T08:15:34.000Z", source: "gateway", kind: "state", message: "Lease claimed by ldca-daemon (epoch=1, attempt=1)" },
    { ts: "2026-12-28T08:15:36.000Z", source: "gateway", kind: "state", message: "Launching localhost/ldca-claude:local via podman" },
    { ts: "2026-12-28T08:15:41.000Z", source: "agent", kind: "info", message: 'Container fetched context for "Project Summary"' },
    { ts: "2026-12-28T08:15:42.000Z", source: "egress", kind: "egress_allow", message: "CONNECT api.anthropic.com:443" },
    { ts: "2026-12-28T08:15:43.000Z", source: "egress", kind: "egress_block", message: "CONNECT example.org:443" },
    { ts: "2026-12-28T08:15:50.000Z", source: "verifier", kind: "verify_pass", message: "Verifier passed" },
  ];

  // Completed run: no synthetic live tail
  const doneDag = buildActionDagLayout(events, "completed");
  assert.equal(doneDag.nodes.length, 7);
  assert.equal(doneDag.stats.upperBranches, 1);
  assert.equal(doneDag.stats.blockedOrFailed, 1);
  assert.equal(doneDag.stats.elapsedSec, 16);
  assert.equal(doneDag.nodes[0]!.deltaLabel, "start");
  assert.equal(doneDag.nodes[2]!.deltaLabel, "+2.0s");
  assert.equal(doneDag.nodes[3]!.deltaLabel, "+5.0s");

  // Upper branch converges into verifier; lower blocked branch terminates
  assert.ok(doneDag.edges.some((e) => e.from === "ev-4" && e.to === "ev-6" && e.kind === "converge"));
  assert.equal(doneDag.edges.some((e) => e.from === "ev-5"), false);

  // Zero bounding-box overlap between any two nodes
  for (let i = 0; i < doneDag.nodes.length; i++) {
    for (let j = i + 1; j < doneDag.nodes.length; j++) {
      const a = doneDag.nodes[i]!;
      const b = doneDag.nodes[j]!;
      const overlaps =
        a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
      assert.equal(overlaps, false, `Nodes ${a.key} and ${b.key} overlap`);
    }
  }

  // Running task adds live tail node when viewing full stream, omits it during partial replay
  const liveDag = buildActionDagLayout(events.slice(0, 4), "running");
  assert.equal(liveDag.nodes.length, 5);
  assert.equal(liveDag.nodes[4]!.eventIndex, null);
  assert.equal(liveDag.nodes[4]!.status, "active");

  const replayDag = buildActionDagLayout(events.slice(0, 4), "running", 2);
  assert.equal(replayDag.nodes.length, 2);
  assert.ok(replayDag.nodes.every((n) => n.eventIndex !== null));
});

test("parseAgentActivity parses stream-json thinking, assistant notes, tool calls/results, errors, and coalesces token deltas", () => {
  const raw = [
    "[bootstrap] Starting task in mode=claude-code",
    JSON.stringify({ type: "system", subtype: "init", model: "claude-opus-5-6", cwd: "/workspace/repo", tools: ["Bash", "Read"] }),
    JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } }),
    JSON.stringify({ type: "system", subtype: "thinking_tokens", estimated_tokens: 50 }),
    JSON.stringify({ type: "system", subtype: "thinking_tokens", estimated_tokens: 210 }),
    JSON.stringify({
      type: "assistant",
      written_at: "2026-12-28T08:15:45.000Z",
      message: {
        content: [
          { type: "thinking", thinking: "Checking repo structure first." },
          { type: "text", text: "I'll inspect the layout." },
          { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "git status", description: "Check git status" } },
        ],
      },
    }),
    JSON.stringify({
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "On branch main\nclean", is_error: false }],
      },
    }),
    "[stderr] [bootstrap] Error: transient test error",
    JSON.stringify({
      type: "result",
      is_error: false,
      num_turns: 4,
      duration_ms: 12000,
      total_cost_usd: 0.42,
      result: "Done.",
    }),
  ].join("\n");

  const { items, totalItems } = parseAgentActivity(raw);
  assert.equal(totalItems, items.length);
  // rate_limit_event ignored; 2 consecutive thinking_tokens collapsed into 1 item
  assert.equal(items.filter((i) => i.kind === "thinking" && i.summary.includes("tokens")).length, 1);
  assert.equal(items.find((i) => i.summary.includes("tokens"))?.summary, "Thinking (~210 tokens)");
  assert.ok(items.some((i) => i.kind === "init" && i.summary.includes("claude-opus-5-6")));
  assert.ok(items.some((i) => i.kind === "thinking" && i.summary.includes("Checking repo structure")));
  assert.ok(items.some((i) => i.kind === "assistant" && i.summary.includes("I'll inspect the layout")));
  assert.ok(items.some((i) => i.kind === "tool_use" && i.label === "Bash" && i.summary === "Check git status"));
  assert.ok(items.some((i) => i.kind === "tool_result" && i.label === "Bash result" && i.summary.includes("2 lines")));
  assert.ok(items.some((i) => i.kind === "error" && i.summary.includes("transient test error")));
  assert.ok(items.some((i) => i.kind === "result" && i.summary.includes("4 turns") && i.summary.includes("$0.42")));
});
