import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { buildAgentSessionPlan, QUESTION_HELPER_PATH } from "../packages/agents/src/index.js";
import {
  formatQuestionMarker,
  TaskEnvelopeSchema,
  type ResolvedAgentProfile,
  type ResolvedWorkspaceConfig,
} from "../packages/contracts/src/index.js";
import {
  AuthSessionManager,
  createCoreBrokerApp,
  createMultiWorkspaceHooksApp,
  FactoryDatabase,
  hmacSha256Hex,
} from "../packages/gateway/src/index.js";
import { deliverQuestionNotification } from "../packages/runner/src/notifier.js";
import { executeTask } from "../packages/runner/src/orchestrator.js";
import { LocalBlobStore } from "../packages/storage/src/index.js";
import { buildEnvelopeForRule } from "../packages/triggers/src/core.js";
import { createUiBffApp } from "../packages/ui/server/index.js";

function withTemp(fn: (dir: string) => Promise<void> | void) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ldca-q-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

function makeTestProfile(adapter: ResolvedAgentProfile["adapter"]): ResolvedAgentProfile {
  return {
    name: adapter,
    adapter,
    enabled: true,
    extraArgs: [],
    env: {},
    guardrails: [],
    skills: [],
  };
}

test("migration 004 upgrades an authentic v3 database cleanly and creates task_questions", async () => {
  await withTemp(async (dir) => {
    const dbPath = path.join(dir, "factory.sqlite");
    const seed = new FactoryDatabase(dbPath);
    seed.close();

    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      DROP TABLE IF EXISTS task_questions;
      DELETE FROM schema_migrations WHERE version = 4;
      INSERT INTO workspaces (
        id, slug, input_dir, input_key, output_dir, config_path,
        active_config_hash, approved_caps_json, status, status_detail,
        max_concurrent, weight, vtime
      ) VALUES (
        'ws_v3', 'legacy-v3', '/tmp/v3', '/tmp/v3', '/tmp/v3-out',
        '/tmp/v3/ldca.yaml', NULL, '{}', 'active', NULL, 1, 1, 0
      );
    `);
    raw.close();

    const upgraded = new FactoryDatabase(dbPath);
    try {
      const found = await upgraded.registry.getWorkspace("ws_v3");
      assert.equal(found?.slug, "legacy-v3");
      assert.deepEqual(upgraded.questions.listOpenQuestions("ws_v3"), []);
    } finally {
      upgraded.close();
    }
  });
});

test("buildEnvelopeForRule extracts GitHub and GitLab issueOrigin metadata", () => {
  const ghEnv = buildEnvelopeForRule({
    event: {
      id: "ev_gh",
      source: "webhook:github",
      receivedAt: "2026-12-30T10:00:00.000Z",
      payload: {
        action: "labeled",
        repository: { full_name: "acme/app" },
        issue: {
          number: 42,
          title: "Fix export",
          body: "Details",
          html_url: "https://github.com/acme/app/issues/42",
          user: { login: "octocat" },
          labels: [{ name: "agent-ready" }],
        },
      },
    },
    rule: {
      id: "gh-rule",
      enabled: true,
      source: "webhook:github",
      match: {},
      cooldownMs: 0,
      priority: 3,
      defaultAgent: "claude-code",
      promptTemplate: "Issue #{{issue.number}}",
      approvalRequired: true,
    },
    dedupeKey: "k1",
    nowMs: 1_700_000_000_000,
  });
  assert.deepEqual(ghEnv.metadata.issueOrigin, {
    provider: "github",
    repoOrProject: "acme/app",
    issueNumber: 42,
    creatorLogin: "octocat",
    issueUrl: "https://github.com/acme/app/issues/42",
  });

  const glEnv = buildEnvelopeForRule({
    event: {
      id: "ev_gl",
      source: "webhook:gitlab",
      receivedAt: "2026-12-30T10:00:00.000Z",
      payload: {
        object_kind: "issue",
        user: { username: "tanuki" },
        project: { id: 77, path_with_namespace: "acme/web" },
        object_attributes: {
          iid: 9,
          title: "Dark mode",
          url: "https://gitlab.example.com/acme/web/-/issues/9",
        },
      },
    },
    rule: {
      id: "gl-rule",
      enabled: true,
      source: "webhook:gitlab",
      match: {},
      cooldownMs: 0,
      priority: 3,
      defaultAgent: "claude-code",
      promptTemplate: "GL #{{object_attributes.iid}}",
      approvalRequired: true,
    },
    dedupeKey: "k2",
    nowMs: 1_700_000_000_000,
  });
  assert.deepEqual(glEnv.metadata.issueOrigin, {
    provider: "gitlab",
    repoOrProject: "acme/web",
    issueNumber: 9,
    creatorLogin: "tanuki",
    issueUrl: "https://gitlab.example.com/acme/web/-/issues/9",
    gitlabBaseUrl: "https://gitlab.example.com",
  });
});

test("POST /broker/questions gates secrets, pauses task atomically, delivers GitHub/GitLab/desktop notifications, and resumes on webhook reply", async () => {
  await withTemp(async (dir) => {
    const db = new FactoryDatabase(path.join(dir, "factory.sqlite"));
    const authManager = new AuthSessionManager(db, dir);
    try {
      const wsId = "ws_qtest";
      await db.registry.upsertWorkspace({
        id: wsId,
        slug: "q-app",
        inputDir: dir,
        inputKey: dir.toLowerCase(),
        outputDir: path.join(dir, "out"),
        configPath: path.join(dir, "ldca.yaml"),
        activeConfigHash: null,
        approvedCapsJson: "{}",
        status: "active",
        statusDetail: null,
        maxConcurrent: 1,
        weight: 1,
        vtime: 0,
      });

      const wsStore = db.forWorkspace(wsId);
      const task = await wsStore.enqueueTask(
        TaskEnvelopeSchema.parse({
          id: "task_gh_q1",
          idempotencyKey: "idem_gh_q1",
          title: "Choose format",
          prompt: "Export report",
          trigger: { source: "webhook:github", ruleId: "gh-rule" },
          agent: "claude-code",
          createdAt: "2026-12-30T10:00:00.000Z",
          metadata: {
            issueOrigin: {
              provider: "github",
              repoOrProject: "acme/app",
              issueNumber: 42,
              creatorLogin: "octocat",
              issueUrl: "https://github.com/acme/app/issues/42",
            },
          },
        })
      );
      const leased = await wsStore.claimNextTask("worker");
      assert.ok(leased);
      const token = await wsStore.mintToken(task.id, { attempt: 1, ttlMs: 60_000 });

      // Save outbound GitHub reply token in vault
      authManager.setToken("notify:github", "bearer", "ghp_mock_test_token_value", { scope: wsId });

      const postedCalls: Array<{ url: string; body: string }> = [];
      const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
        postedCalls.push({ url: String(url), body: String(init?.body ?? "") });
        return new Response(
          JSON.stringify({ id: 9001, html_url: "https://github.com/acme/app/issues/42#issuecomment-9001" }),
          { status: 201, headers: { "content-type": "application/json" } }
        );
      }) as typeof fetch;

      const desktopCalls: Array<{ title: string; body: string }> = [];
      const broker = createCoreBrokerApp(wsStore, {
        questionStore: db.questions,
        onQuestionCreated: (q) =>
          deliverQuestionNotification({
            question: q,
            workspaceId: wsId,
            db,
            authManager,
            fetchImpl: mockFetch,
            desktopNotify: async (p) => {
              desktopCalls.push(p);
              return { ok: true };
            },
          }),
      });

      // 1. Unauthorized rejected
      const unauth = await broker.request("http://localhost/broker/questions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "Need help?" }),
      });
      assert.equal(unauth.status, 401);

      // 2. Secret in question rejected (422)
      const leak = await broker.request("http://localhost/broker/questions", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ question: "Is sk-1234567890abcdefghijklmnop the right key?" }),
      });
      assert.equal(leak.status, 422);
      assert.equal(postedCalls.length, 0);

      // 3. Valid question pauses task, mentions @octocat on GitHub
      const askRes = await broker.request("http://localhost/broker/questions", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          question: "Which export format should we use?",
          options: ["CSV", "Parquet"],
          context: "src/export.ts",
        }),
      });
      assert.equal(askRes.status, 201);
      const askJson = (await askRes.json()) as {
        questionId: string;
        channel: string;
        mention: string;
        deliveryStatus: string;
      };
      assert.equal(askJson.channel, "github");
      assert.equal(askJson.mention, "@octocat");
      assert.equal(askJson.deliveryStatus, "sent");
      assert.equal(postedCalls.length, 1);
      assert.equal(postedCalls[0]?.url, "https://api.github.com/repos/acme/app/issues/42/comments");
      assert.ok(postedCalls[0]?.body.includes("@octocat"));
      assert.ok(postedCalls[0]?.body.includes("<!-- ldca-question:"));

      const paused = await wsStore.getTask(task.id);
      assert.equal(paused?.state, "waiting_for_response");
      assert.equal(paused?.leaseOwner, null);

      // 4. Duplicate open question rejected (409)
      const dupAsk = await broker.request("http://localhost/broker/questions", {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ question: "Another question while paused?" }),
      });
      assert.equal(dupAsk.status, 409);

      // 5. Inbound GitHub webhook reply handling
      const secret = "webhook-secret-123";
      const fakeCfg: ResolvedWorkspaceConfig = {
        workspaceId: wsId,
        configPath: "",
        inputDir: dir,
        inboxDir: dir,
        configHash: "h1",
        capabilities: {} as never,
        daemonGuardrailsCount: 0,
        resolved: { rules: [] } as never,
        hooks: { github: { source: "webhook:github", verifier: "github", maxBodyBytes: 1024 * 1024 } },
        sharedMcpRefs: [],
        imageAliases: {},
      };
      const wokeTasks: string[] = [];
      const hooksApp = createMultiWorkspaceHooksApp({
        registry: db.registry,
        forWorkspace: (id) => db.forWorkspace(id),
        resolveWorkspaceConfig: async () => fakeCfg,
        getHookSecret: async () => secret,
        onAccepted: (_ws, tid) => wokeTasks.push(tid),
        onIssueComment: async ({ workspaceId, provider, repoOrProject, issueNumber, commentBody, authorLogin, authorAssociation }) => {
          const openQ = db.questions.findOpenForIssue(workspaceId, provider, repoOrProject, issueNumber);
          if (!openQ) return { answered: false };
          const expectedCreator = openQ.externalRef?.creatorLogin?.toLowerCase();
          const trustedAssoc = provider === "github" && authorAssociation !== null && ["OWNER", "MEMBER", "COLLABORATOR"].includes(authorAssociation.toUpperCase());
          if (expectedCreator && authorLogin?.toLowerCase() !== expectedCreator && !trustedAssoc) {
            return { answered: false, reason: "not creator" };
          }
          const ans = db.questions.answerAndRequeueTask({
            workspaceId,
            taskId: openQ.taskId,
            questionId: openQ.id,
            answer: commentBody,
            answeredBy: authorLogin ? `@${authorLogin}` : provider,
            answerSource: provider,
          });
          return ans ? { answered: true, questionId: ans.id, taskId: ans.taskId } : { answered: false };
        },
      });

      const sendGhHook = async (payload: Record<string, unknown>, deliveryId: string) => {
        const bodyStr = JSON.stringify(payload);
        const sig = `sha256=${await hmacSha256Hex(secret, new TextEncoder().encode(bodyStr))}`;
        return hooksApp.request(`http://localhost/w/${wsId}/hooks/github`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": sig,
            "x-github-delivery": deliveryId,
          },
          body: bodyStr,
        });
      };

      // Self-marker ignored (loop guard)
      const selfRes = await sendGhHook(
        {
          action: "created",
          repository: { full_name: "acme/app" },
          issue: { number: 42 },
          comment: {
            body: `${formatQuestionMarker(askJson.questionId)}\n@octocat please answer`,
            user: { login: "octocat" },
            author_association: "OWNER",
          },
        },
        "d_self"
      );
      assert.equal(selfRes.status, 202);
      assert.equal(((await selfRes.json()) as { accepted: boolean }).accepted, false);

      // Random stranger ignored
      const strangerRes = await sendGhHook(
        {
          action: "created",
          repository: { full_name: "acme/app" },
          issue: { number: 42 },
          comment: {
            body: "Use XML!",
            user: { login: "stranger" },
            author_association: "NONE",
          },
        },
        "d_stranger"
      );
      assert.equal(strangerRes.status, 202);
      assert.equal((await wsStore.getTask(task.id))?.state, "waiting_for_response");

      // Issue creator reply resumes task & bumps max_attempts!
      const replyRes = await sendGhHook(
        {
          action: "created",
          repository: { full_name: "acme/app" },
          issue: { number: 42 },
          comment: {
            body: "2 — Parquet please",
            user: { login: "octocat" },
            author_association: "CONTRIBUTOR",
          },
        },
        "d_reply"
      );
      assert.equal(replyRes.status, 202);
      const replyJson = (await replyRes.json()) as { accepted: boolean; questionAnswered: boolean };
      assert.equal(replyJson.accepted, true);
      assert.equal(replyJson.questionAnswered, true);
      assert.deepEqual(wokeTasks, [task.id]);

      const resumedTask = await wsStore.getTask(task.id);
      assert.equal(resumedTask?.state, "queued");
      assert.ok((resumedTask?.maxAttempts ?? 0) >= 2);

      // Duplicate answer returns null safely
      assert.equal(
        db.questions.answerAndRequeueTask({
          workspaceId: wsId,
          taskId: task.id,
          questionId: askJson.questionId,
          answer: "dup",
          answerSource: "api",
        }),
        null
      );

      // Local task triggers desktop notification when no issue origin
      const localTask = await wsStore.enqueueTask(
        TaskEnvelopeSchema.parse({
          id: "task_local_q",
          idempotencyKey: "idem_local_q",
          title: "Local choice",
          prompt: "Pick DB",
          priority: 0,
          trigger: { source: "fs:inbox", ruleId: "inbox" },
          agent: "claude-code",
          createdAt: "2026-12-30T10:05:00.000Z",
        })
      );
      const localLeased = await wsStore.claimNextTask("worker");
      assert.equal(localLeased?.id, localTask.id);
      const localQ = db.questions.createAndPauseTask({
        workspaceId: wsId,
        taskId: localTask.id,
        attempt: 1,
        question: "SQLite or Postgres?",
        options: ["SQLite", "Postgres"],
        channel: "local",
      });
      assert.equal(localQ.ok, true);
      if (localQ.ok) {
        const delivered = await deliverQuestionNotification({
          question: localQ.record,
          workspaceId: wsId,
          db,
          authManager,
          desktopNotify: async (p) => {
            desktopCalls.push(p);
            return { ok: true };
          },
        });
        assert.equal(delivered.deliveryStatus, "sent");
        assert.equal(desktopCalls.length, 1);
      }

      // Cancelling a waiting_for_response task cancels the open question too
      const cancelled = await wsStore.requestCancel(localTask.id);
      assert.equal(cancelled?.state, "cancelled");
      assert.equal(db.questions.getOpenQuestionForTask(wsId, localTask.id), null);
    } finally {
      db.close();
    }
  });
});

test("buildAgentSessionPlan injects ldca-ask.mjs for LLM adapters and appends human answers on resume", () => {
  const env = TaskEnvelopeSchema.parse({
    id: "t_plan",
    idempotencyKey: "k_plan",
    title: "Plan test",
    prompt: "Implement feature",
    trigger: { source: "api:control", ruleId: "direct" },
    agent: "claude-code",
    createdAt: "2026-12-30T10:00:00.000Z",
  });
  const answered = [
    {
      id: "q_1",
      workspaceId: "ws_1",
      taskId: "t_plan",
      attempt: 1,
      question: "Which theme?",
      options: ["Light", "Dark"],
      context: null,
      status: "answered" as const,
      channel: "github" as const,
      mention: "@octocat",
      externalRef: null,
      deliveryStatus: "sent" as const,
      deliveryError: null,
      answer: "Light",
      answeredBy: "@octocat",
      answerSource: "github" as const,
      createdAt: "2026-12-30T10:01:00.000Z",
      answeredAt: "2026-12-30T10:02:00.000Z",
    },
  ];

  for (const adapter of ["claude-code", "codex-cli", "gemini-cli", "antigravity-cli"] as const) {
    const plan = buildAgentSessionPlan({
      task: env,
      profile: makeTestProfile(adapter),
      questionsEnabled: true,
      answeredQuestions: answered,
    });
    assert.ok(plan.filesToWrite.some((f) => f.path === QUESTION_HELPER_PATH), `${adapter} missing ldca-ask.mjs`);
    assert.ok(plan.stdinPrompt.includes("## Human Answers"), `${adapter} missing resume block`);
    assert.ok(plan.stdinPrompt.includes("Light"), `${adapter} missing answer text`);
  }

  const demo = buildAgentSessionPlan({
    task: env,
    profile: makeTestProfile("demo-builder"),
    questionsEnabled: true,
  });
  assert.equal(demo.filesToWrite.some((f) => f.path === QUESTION_HELPER_PATH), false);
});

test("executeTask preserves waiting_for_response when container exits with an open question and UI BFF answers offline", async () => {
  await withTemp(async (dir) => {
    const ldcaHome = path.join(dir, "home");
    const repoDir = path.join(dir, "repo");
    const outDir = path.join(dir, "out");
    const blobsDir = path.join(ldcaHome, "blobs");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    mkdirSync(blobsDir, { recursive: true });
    writeFileSync(path.join(ldcaHome, "daemon.yaml"), "version: 1\n", "utf8");

    const db = new FactoryDatabase(path.join(ldcaHome, "factory.sqlite"));
    const blobStore = new LocalBlobStore(blobsDir);
    try {
      const wsId = "ws_exec_q";
      await db.registry.upsertWorkspace({
        id: wsId,
        slug: "exec-q",
        inputDir: repoDir,
        inputKey: repoDir.toLowerCase(),
        outputDir: outDir,
        configPath: path.join(repoDir, "ldca.yaml"),
        activeConfigHash: null,
        approvedCapsJson: "{}",
        status: "active",
        statusDetail: null,
        maxConcurrent: 1,
        weight: 1,
        vtime: 0,
      });
      const wsStore = db.forWorkspace(wsId);
      const task = await wsStore.enqueueTask(
        TaskEnvelopeSchema.parse({
          id: "task_exec_q",
          idempotencyKey: "idem_exec_q",
          title: "Needs input",
          prompt: "Build",
          trigger: { source: "fs:inbox", ruleId: "inbox" },
          agent: "demo-builder",
          verify: { kind: "html-artifact", requiredFile: "out.html", requiredTerms: ["X"], visual: false },
          createdAt: "2026-12-30T10:00:00.000Z",
        })
      );
      const leased = await wsStore.claimNextTask("worker");
      assert.ok(leased);

      let verifierRan = false;
      const runtime = {
        probe: async () => ({
          os: process.platform,
          arch: process.arch,
          runtimeBin: "podman" as const,
          runtimeVersion: "5.0",
          rootless: true,
          cgroupVersion: "v2",
          selinuxEnforcing: false,
          gatewayHost: "127.0.0.1",
        }),
        ensureNetwork: async () => {},
        ensureVolume: async () => {},
        buildImage: async () => {},
        runAgentContainer: async () => {
          db.questions.createAndPauseTask({
            workspaceId: wsId,
            taskId: task.id,
            attempt: 1,
            question: "Should headers be uppercase?",
            options: ["Yes", "No"],
            channel: "local",
          });
          return { exitCode: 0, stdout: "asked human", stderr: "", durationMs: 10 };
        },
        runVerifierContainer: async () => {
          verifierRan = true;
          return { passed: true, checks: [], rawLogs: "", durationMs: 0 };
        },
      };

      const res = await executeTask({
        task: leased,
        db,
        blobStore,
        runtime,
        storage: {
          rootDir: repoDir,
          outputDirName: outDir,
          stateDirName: ldcaHome,
          inboxDirName: ".ldca-inbox",
          stateDir: ldcaHome,
          dbPath: path.join(ldcaHome, "factory.sqlite"),
          blobsDir,
          inboxDir: path.join(repoDir, ".ldca-inbox"),
          getOutputBundleDir: (tid: string) => path.join(outDir, tid),
          ensureLocalDirs: async () => {},
        } as never,
        hostProbe: await runtime.probe(),
        image: "localhost/ldca-base:local",
        network: "ldca-net",
        cacheVolume: "",
        gatewayPort: 4312,
        workspaceId: wsId,
      });

      assert.equal(verifierRan, false);
      assert.equal(res.state, "waiting_for_response");
      assert.equal((await wsStore.getTask(task.id))?.state, "waiting_for_response");
    } finally {
      db.close();
    }

    // Verify UI BFF exposes openQuestion on /api/tasks, questions on /api/runs/:id, and CSRF-protected /answer
    const { app, sessionId, csrfToken } = createUiBffApp({
      ldcaHome,
      expectedPort: 4322,
      allowNativePicker: false,
    });

    const tasksRes = await app.request("http://127.0.0.1:4322/api/tasks", {
      headers: { host: "127.0.0.1:4322" },
    });
    const tasksJson = (await tasksRes.json()) as {
      tasks: Array<{ id: string; state: string; openQuestion?: { question: string } }>;
    };
    assert.equal(tasksJson.tasks[0]?.state, "waiting_for_response");
    assert.equal(tasksJson.tasks[0]?.openQuestion?.question, "Should headers be uppercase?");

    const runRes = await app.request("http://127.0.0.1:4322/api/runs/task_exec_q?workspaceId=ws_exec_q", {
      headers: { host: "127.0.0.1:4322" },
    });
    const runJson = (await runRes.json()) as { questions: Array<{ status: string }> };
    assert.equal(runJson.questions[0]?.status, "open");

    const noCsrf = await app.request("http://127.0.0.1:4322/api/runs/task_exec_q/answer?workspaceId=ws_exec_q", {
      method: "POST",
      headers: {
        host: "127.0.0.1:4322",
        origin: "http://127.0.0.1:4322",
        "content-type": "application/json",
      },
      body: JSON.stringify({ answer: "Yes" }),
    });
    assert.equal(noCsrf.status, 403);

    const ansRes = await app.request("http://127.0.0.1:4322/api/runs/task_exec_q/answer?workspaceId=ws_exec_q", {
      method: "POST",
      headers: {
        host: "127.0.0.1:4322",
        origin: "http://127.0.0.1:4322",
        cookie: `ldca_ui_session=${sessionId}`,
        "x-ldca-csrf": csrfToken,
        "content-type": "application/json",
      },
      body: JSON.stringify({ answer: "Yes" }),
    });
    assert.equal(ansRes.status, 200);
    const ansJson = (await ansRes.json()) as { ok: boolean; task: { state: string } };
    assert.equal(ansJson.ok, true);
    assert.equal(ansJson.task.state, "queued");
  });
});
