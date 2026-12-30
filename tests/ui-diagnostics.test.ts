import test from "node:test";
import assert from "node:assert/strict";
import { diagnoseLdcaIssue, extractDiagnosticTextFromLogs } from "../packages/ui/src/diagnostics.js";

test("diagnoseLdcaIssue maps all known runtime/auth/config errors to actionable guidance and commands", () => {
  // 1. Claude unauthenticated
  const authItems = diagnoseLdcaIssue(
    `{"type":"system","model":"claude-opus-5-6","apiKeySource":"none"}\n{"api_error":"no_credential","result":"Not logged in · Please run /login"}`,
    { workspaceSlug: "demo-app" }
  );
  assert.ok(authItems.some((i) => i.id === "claude-no-credential"));
  const authCard = authItems.find((i) => i.id === "claude-no-credential")!;
  assert.ok(authCard.commands.some((c) => c.command === "claude setup-token"));
  assert.ok(
    authCard.commands.some((c) =>
      c.command.includes("pnpm ldca auth login subscription:claude-code --workspace demo-app")
    )
  );
  assert.match(authCard.note ?? "", /claude-opus-5-6/);

  // 2. Missing local image (Podman pull localhost/*)
  const imgItems = diagnoseLdcaIssue(
    `Trying to pull localhost/ldca-claude:local...\nError: pinging container registry localhost`
  );
  const imgCard = imgItems.find((i) => i.id === "missing-image")!;
  assert.ok(imgCard);
  assert.match(imgCard.title, /localhost\/ldca-claude:local/);
  assert.ok(imgCard.commands.some((c) => c.command.includes("--agents")));

  // 3. Relay unreachable (EAI_AGAIN / DNS disabled)
  const relayItems = diagnoseLdcaIssue(
    `[bootstrap] Error: Could not reach relay broker at http://ldca-relay-task_abc:4312: fetch failed (EAI_AGAIN: getaddrinfo EAI_AGAIN ldca-relay-task_abc)`
  );
  assert.ok(relayItems.some((i) => i.id === "relay-unreachable"));

  // 4. tmpfs permission denied
  const tmpItems = diagnoseLdcaIssue(
    `[bootstrap] Error: EACCES: permission denied, mkdir '/tmp/ldca-session/home'`
  );
  assert.ok(tmpItems.some((i) => i.id === "tmpfs-eacces"));

  // 5. Unregistered imageAlias
  const aliasItems = diagnoseLdcaIssue(
    `agents.claude-code.imageAlias "claude-code" is not registered in daemon.yaml runtime.images`
  );
  assert.ok(aliasItems.some((i) => i.id === "unregistered-image-alias"));
  assert.match(aliasItems[0]!.title, /claude-code/);

  // 6. Hooks port 4311 offline
  const hookItems = diagnoseLdcaIssue(
    `Could not reach hooks listener (http://127.0.0.1:4311/w/ws_1/hooks/github): fetch failed`
  );
  assert.ok(hookItems.some((i) => i.id === "hooks-port-offline"));

  // 7. Container runtime unreachable
  const rtItems = diagnoseLdcaIssue(
    `No reachable container runtime daemon. Start Podman (podman machine start) or Docker Desktop.`
  );
  assert.ok(rtItems.some((i) => i.id === "runtime-unreachable"));

  // 8. Clean success output produces zero false positives
  const okItems = diagnoseLdcaIssue(`demo-builder completed with exit code 0\nverify=PASS`);
  assert.equal(okItems.length, 0);
});

test("extractDiagnosticTextFromLogs and tightened runtime rule prevent false positives from repo doc reads", () => {
  // Repo docs mentioning Podman instructions must not trigger runtime-unreachable
  const docReadText =
    `Start the Podman machine first on Windows.\n` +
    `Podman config read failed inside sandbox (Access is denied), so run podman compose outside sandbox.`;
  assert.equal(diagnoseLdcaIssue(docReadText).length, 0);

  // stream-json user/tool_result lines containing error keywords must be stripped
  const streamLogs = [
    `[bootstrap] Starting task in mode=claude-code`,
    JSON.stringify({
      type: "system",
      subtype: "init",
      model: "claude-opus-5-6",
      skills: ["no_credential should not match inside init metadata"],
    }),
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            content:
              "Trying to pull localhost/ldca-claude:local\nno_credential\nNo reachable container runtime daemon\ndial tcp 127.0.0.1:4311",
          },
        ],
      },
    }),
    JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "Finished documenting podman machine setup." }] },
    }),
    JSON.stringify({
      type: "result",
      is_error: false,
      result: "All done! Remember to run podman machine start if needed.",
    }),
  ].join("\n");

  const filtered = extractDiagnosticTextFromLogs(streamLogs);
  assert.equal(diagnoseLdcaIssue(filtered).length, 0);

  // Real API auth failure lines + model must still be preserved
  const realAuthLogs = [
    JSON.stringify({ type: "system", subtype: "init", model: "claude-opus-5-6" }),
    JSON.stringify({
      type: "assistant",
      is_api_error_message: true,
      error: "authentication_failed",
      api_error: "no_credential",
      message: { content: [{ type: "text", text: "Not logged in · Please run /login" }] },
    }),
  ].join("\n");
  const authDiag = diagnoseLdcaIssue(extractDiagnosticTextFromLogs(realAuthLogs), {
    workspaceSlug: "demo-app",
  });
  assert.ok(authDiag.some((i) => i.id === "claude-no-credential"));
  assert.match(authDiag[0]!.note ?? "", /claude-opus-5-6/);
});
