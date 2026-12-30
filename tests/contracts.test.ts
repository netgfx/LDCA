import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeArtifactFilename, sanitizeArtifactRelPath } from "../packages/contracts/src/index.js";
import { CriteriaEngine } from "../packages/triggers/src/index.js";

class MemoryDedupe {
  private seen = new Map<string, number>();
  getLastSeenMs(key: string) {
    return this.seen.get(key) ?? null;
  }
  markSeen(key: string, nowMs: number) {
    this.seen.set(key, nowMs);
  }
}

test("sanitizeArtifactFilename strips path traversal", () => {
  assert.equal(sanitizeArtifactFilename("../../etc/passwd"), "passwd");
  assert.equal(sanitizeArtifactFilename("..\\dir\\page.html"), "page.html");
  assert.throws(() => sanitizeArtifactFilename(".."));
});

test("sanitizeArtifactRelPath preserves safe nested paths and blocks traversal/device names", () => {
  assert.equal(
    sanitizeArtifactRelPath("uncommitted/docs/PROJECT_SUMMARY.md"),
    "uncommitted/docs/PROJECT_SUMMARY.md"
  );
  assert.equal(
    sanitizeArtifactRelPath("uncommitted\\src\\app\\pets\\[id]\\route.ts"),
    "uncommitted/src/app/pets/[id]/route.ts"
  );
  assert.throws(() => sanitizeArtifactRelPath("../secret.txt"));
  assert.throws(() => sanitizeArtifactRelPath("uncommitted/../../etc/passwd"));
  assert.throws(() => sanitizeArtifactRelPath("/abs/path.txt"));
  assert.throws(() => sanitizeArtifactRelPath("C:\\Windows\\system.ini"));
  assert.throws(() => sanitizeArtifactRelPath("uncommitted/CON.txt"));
  assert.throws(() => sanitizeArtifactRelPath("uncommitted/foo:bar"));
  assert.throws(() => sanitizeArtifactRelPath("uncommitted/file. "));
});

test("CriteriaEngine matches, deduplicates, and enforces cooldown", () => {
  const engine = new CriteriaEngine(
    [
      {
        id: "r1",
        enabled: true,
        source: "webhook:github",
        match: { action: "labeled", label: "agent-ready" },
        dedupeField: "issueId",
        cooldownMs: 60_000,
        priority: 5,
        defaultAgent: "demo-builder",
        approvalRequired: true,
      },
    ],
    new MemoryDedupe()
  );

  const event = {
    id: "e1",
    source: "webhook:github",
    receivedAt: "2026-12-23T10:00:00.000Z",
    payload: { action: "labeled", label: "agent-ready", issueId: "42", title: "Fix bug" },
  };

  const first = engine.evaluate(event, 1000);
  assert.equal(first.matched, true);
  assert.equal(first.envelope?.approvalRequired, true);

  const dup = engine.evaluate(event, 2000);
  assert.equal(dup.matched, false);
  assert.match(dup.reason, /cooldown/);

  const afterCooldown = engine.evaluate(event, 65_000);
  assert.equal(afterCooldown.matched, true);

  const mismatch = engine.evaluate(
    { ...event, id: "e2", payload: { action: "closed", label: "wontfix", issueId: "99" } },
    70_000
  );
  assert.equal(mismatch.matched, false);
});
