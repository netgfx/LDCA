import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createMultiWorkspaceHooksApp,
  FactoryDatabase,
  hmacSha256Hex,
} from "../packages/gateway/src/index.js";
import { attachWorkspace } from "../packages/runner/src/workspaces.js";
import type { ResolvedWorkspaceConfig } from "../packages/contracts/src/index.js";
import { loadDaemonConfig } from "../packages/triggers/src/index.js";

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ldca-p4-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("200 simultaneous hooks across 5 workspaces isolate cleanly with zero crossover", async () => {
  await withTempDir(async (dir) => {
    const ldcaHome = path.join(dir, "home");
    const outRoot = path.join(dir, "out");
    await mkdir(ldcaHome, { recursive: true });
    await mkdir(outRoot, { recursive: true });
    const daemon = await loadDaemonConfig(ldcaHome);
    const db = new FactoryDatabase(path.join(ldcaHome, "factory.sqlite"));

    const configs = new Map<string, ResolvedWorkspaceConfig>();
    const secrets = new Map<string, string>();
    const wsIds: string[] = [];

    try {
      for (let i = 0; i < 5; i++) {
        const repo = path.join(dir, `repo-${i}`);
        await mkdir(repo, { recursive: true });
        await writeFile(
          path.join(repo, "ldca.yaml"),
          `
version: 1
name: "ws-${i}"
inboxDir: ".ldca-inbox"
defaults:
  agent: "demo-builder"
  authMode: "subscription"
  priority: 5
rules:
  - id: gh-issue
    source: "webhook:github"
    match:
      action: "labeled"
      label.name: "agent-ready"
    dedupeField: "issue.number"
    cooldownMs: 300000
    priority: 4
    defaultAgent: "demo-builder"
    promptTemplate: "WS${i} #{{issue.number}}: {{issue.title}}"
    approvalRequired: true
  - id: gl-issue
    source: "webhook:gitlab"
    match:
      object_kind: "issue"
      object_attributes.action: "open"
    dedupeField: "object_attributes.iid"
    cooldownMs: 300000
    priority: 5
    defaultAgent: "demo-builder"
    promptTemplate: "GL${i} #{{object_attributes.iid}}: {{object_attributes.title}}"
    approvalRequired: true
hooks:
  github:
    source: "webhook:github"
    verifier: "github"
    maxBodyBytes: 4096
  gitlab:
    source: "webhook:gitlab"
    verifier: "gitlab"
    maxBodyBytes: 4096
`
        );
        const att = await attachWorkspace({
          db,
          daemon,
          inputDir: repo,
          outputDir: outRoot,
          slug: `ws-${i}`,
        });
        wsIds.push(att.workspace.id);
        configs.set(att.workspace.id, att.config);
        secrets.set(`${att.workspace.id}:github`, `gh-secret-${i}`);
        secrets.set(`${att.workspace.id}:gitlab`, `gl-secret-${i}`);
      }

      let draining = false;
      const app = createMultiWorkspaceHooksApp({
        registry: db.registry,
        forWorkspace: (id) => db.forWorkspace(id),
        resolveWorkspaceConfig: async (id) => configs.get(id) ?? null,
        getHookSecret: async (wsId, hookId) => secrets.get(`${wsId}:${hookId}`) ?? null,
        isDraining: () => draining,
      });

      // Fire 200 concurrent hooks (40 per workspace: 20 GitHub + 20 GitLab)
      const calls: Array<Response | Promise<Response>> = [];
      for (let w = 0; w < 5; w++) {
        const wsId = wsIds[w]!;
        for (let n = 0; n < 20; n++) {
          const ghBody = JSON.stringify({
            action: "labeled",
            label: { name: "agent-ready" },
            labels: n === 0 ? [{ name: "production-bug" }] : [{ name: "docs" }],
            issue: { number: n + 1, title: `GH issue ${n + 1} for ws-${w}` },
          });
          const ghSig = `sha256=${await hmacSha256Hex(`gh-secret-${w}`, new TextEncoder().encode(ghBody))}`;
          calls.push(
            app.request(`/w/${wsId}/hooks/github`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-hub-signature-256": ghSig,
                "x-github-delivery": `gh-${w}-${n}`,
              },
              body: ghBody,
            })
          );

          const glBody = JSON.stringify({
            object_kind: "issue",
            object_attributes: {
              iid: 100 + n,
              action: "open",
              title: `GL issue ${n} for ws-${w}`,
              labels: n === 0 ? [{ title: "production-bug" }] : [{ title: "bug" }],
            },
          });
          calls.push(
            app.request(`/w/${wsId}/hooks/gitlab`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-gitlab-token": `gl-secret-${w}`,
                "x-gitlab-event-uuid": `gl-${w}-${n}`,
              },
              body: glBody,
            })
          );
        }
      }

      const responses = await Promise.all(calls);
      assert.equal(responses.length, 200);
      for (const r of responses) {
        assert.equal(r.status, 202);
      }

      // Verify zero cross-workspace bleed and exact GitHub/GitLab priority resolution
      for (let w = 0; w < 5; w++) {
        const tasks = await db.forWorkspace(wsIds[w]!).listTasks({ limit: 100 });
        assert.equal(tasks.length, 40);
        for (const t of tasks) {
          assert.equal(t.workspaceId, wsIds[w]);
          assert.match(t.envelope.prompt, new RegExp(`^(WS|GL)${w} `));
          assert.equal(t.envelope.approvalRequired, true);
        }
        const prodGh = tasks.find((t) => t.envelope.prompt.startsWith(`WS${w} #1:`));
        const docsGh = tasks.find((t) => t.envelope.prompt.startsWith(`WS${w} #2:`));
        const prodGl = tasks.find((t) => t.envelope.prompt.startsWith(`GL${w} #100:`));
        const bugGl = tasks.find((t) => t.envelope.prompt.startsWith(`GL${w} #101:`));
        assert.equal(prodGh?.priority, 0);
        assert.equal(docsGh?.priority, 4); // rule priority 4 beats docs label 7
        assert.equal(prodGl?.priority, 0);
        assert.equal(bugGl?.priority, 1);
      }

      // Replayed delivery returns HTTP 200 with original taskId
      const replayBody = JSON.stringify({
        action: "labeled",
        label: { name: "agent-ready" },
        issue: { number: 1, title: "Replay" },
      });
      const replaySig = `sha256=${await hmacSha256Hex("gh-secret-0", new TextEncoder().encode(replayBody))}`;
      const replayResp = await app.request(`/w/${wsIds[0]}/hooks/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": replaySig,
          "x-github-delivery": "gh-0-0",
        },
        body: replayBody,
      });
      assert.equal(replayResp.status, 200);
      const replayJson = (await replayResp.json()) as { duplicate: boolean; taskId: string };
      assert.equal(replayJson.duplicate, true);
      assert.ok(replayJson.taskId);

      // Bad signature -> 401
      const badSigResp = await app.request(`/w/${wsIds[0]}/hooks/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": "sha256=deadbeef",
        },
        body: replayBody,
      });
      assert.equal(badSigResp.status, 401);

      // Oversize body -> 413
      const hugeBody = JSON.stringify({ pad: "x".repeat(5000) });
      const hugeResp = await app.request(`/w/${wsIds[0]}/hooks/github`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: hugeBody,
      });
      assert.equal(hugeResp.status, 413);

      // Unknown workspace and unknown hook return identical 404 body (no enumeration)
      const unkWs = await app.request("/w/ws_missing/hooks/github", { method: "POST", body: "{}" });
      const unkHook = await app.request(`/w/${wsIds[0]}/hooks/nope`, { method: "POST", body: "{}" });
      assert.equal(unkWs.status, 404);
      assert.equal(unkHook.status, 404);
      assert.equal(await unkWs.text(), await unkHook.text());

      // Draining -> 503
      draining = true;
      const drainResp = await app.request(`/w/${wsIds[0]}/hooks/github`, { method: "POST", body: "{}" });
      assert.equal(drainResp.status, 503);
    } finally {
      db.close();
    }
  });
});

test("Slack and generic HMAC replay windows reject stale timestamps", async () => {
  await withTempDir(async (dir) => {
    const { verifyHookSignature } = await import("../packages/gateway/src/signatures.js");
    const raw = new TextEncoder().encode('{"hello":"world"}');
    const nowMs = 1_700_000_000_000;
    const staleTs = String(Math.floor(nowMs / 1000) - 600);
    const freshTs = String(Math.floor(nowMs / 1000) - 10);

    const slackStaleSig = `v0=${await hmacSha256Hex("s", new TextEncoder().encode(`v0:${staleTs}:{"hello":"world"}`))}`;
    const slackFreshSig = `v0=${await hmacSha256Hex("s", new TextEncoder().encode(`v0:${freshTs}:{"hello":"world"}`))}`;

    assert.equal(
      (await verifyHookSignature({
        verifier: "slack",
        secret: "s",
        rawBody: raw,
        headers: new Headers({ "x-slack-signature": slackStaleSig, "x-slack-request-timestamp": staleTs }),
        nowMs,
      })).ok,
      false
    );
    assert.equal(
      (await verifyHookSignature({
        verifier: "slack",
        secret: "s",
        rawBody: raw,
        headers: new Headers({ "x-slack-signature": slackFreshSig, "x-slack-request-timestamp": freshTs }),
        nowMs,
      })).ok,
      true
    );

    const genSig = `sha256=${await hmacSha256Hex("g", new TextEncoder().encode(`${freshTs}.{"hello":"world"}`))}`;
    assert.equal(
      (await verifyHookSignature({
        verifier: "generic",
        secret: "g",
        rawBody: raw,
        headers: new Headers({ "x-ldca-signature": genSig, "x-ldca-timestamp": freshTs }),
        nowMs,
      })).ok,
      true
    );
  });
});
