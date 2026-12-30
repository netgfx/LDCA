import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDaemonControlApp, FactoryDatabase } from "../packages/gateway/src/index.js";
import { createUiBffApp } from "../packages/ui/server/index.js";

test("daemon control API enforces Origin and Bearer token on extended routes", async () => {
  const app = createDaemonControlApp({
    controlToken: "secret-control-token-xyz",
    getHealth: () => ({ ok: true, service: "ldca-daemon" }),
    listWorkspaces: async () => [],
    enqueueTask: async (wsId, body) => ({
      ok: true,
      status: 202,
      body: { accepted: true, wsId, title: body.title },
    }),
    restartTask: async (wsId, taskId, body) => ({
      ok: true,
      status: 202,
      body: { accepted: true, wsId, restartedFromTaskId: taskId, agent: body.agent ?? null },
    }),
    reloadAll: async () => {},
    requestShutdown: () => {},
  });

  // /health stays unauthenticated
  const healthRes = await app.request("http://127.0.0.1:4310/health");
  assert.equal(healthRes.status, 200);

  // Origin header rejected on mutating + read endpoints
  const originRes = await app.request("http://127.0.0.1:4310/workspaces/ws_1/tasks", {
    method: "POST",
    headers: {
      origin: "http://127.0.0.1:4320",
      authorization: "Bearer secret-control-token-xyz",
      "content-type": "application/json",
    },
    body: JSON.stringify({ title: "t", prompt: "p" }),
  });
  assert.equal(originRes.status, 403);

  // Missing / wrong token rejected
  const unauthRes = await app.request("http://127.0.0.1:4310/workspaces/ws_1/tasks", {
    method: "POST",
    headers: {
      authorization: "Bearer wrong-token",
      "content-type": "application/json",
    },
    body: JSON.stringify({ title: "t", prompt: "p" }),
  });
  assert.equal(unauthRes.status, 401);

  // Valid bearer call without Origin accepted
  const okRes = await app.request("http://127.0.0.1:4310/workspaces/ws_1/tasks", {
    method: "POST",
    headers: {
      authorization: "Bearer secret-control-token-xyz",
      "content-type": "application/json",
    },
    body: JSON.stringify({ title: "Fix login", prompt: "Investigate 500" }),
  });
  assert.equal(okRes.status, 202);
  const okJson = (await okRes.json()) as { accepted: boolean; wsId: string; title: string };
  assert.equal(okJson.accepted, true);
  assert.equal(okJson.wsId, "ws_1");
  assert.equal(okJson.title, "Fix login");

  // /tasks/:id/restart enforces Origin + Bearer token and forwards overrides
  const restartUnauth = await app.request("http://127.0.0.1:4310/tasks/task_1/restart", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ agent: "codex-cli" }),
  });
  assert.equal(restartUnauth.status, 401);

  const restartOrigin = await app.request("http://127.0.0.1:4310/tasks/task_1/restart", {
    method: "POST",
    headers: {
      origin: "http://127.0.0.1:4320",
      authorization: "Bearer secret-control-token-xyz",
      "content-type": "application/json",
    },
    body: JSON.stringify({ agent: "codex-cli" }),
  });
  assert.equal(restartOrigin.status, 403);

  const restartOk = await app.request("http://127.0.0.1:4310/tasks/task_1/restart?workspaceId=ws_1", {
    method: "POST",
    headers: {
      authorization: "Bearer secret-control-token-xyz",
      "content-type": "application/json",
    },
    body: JSON.stringify({ agent: "codex-cli" }),
  });
  assert.equal(restartOk.status, 202);
  const restartJson = (await restartOk.json()) as {
    accepted: boolean;
    restartedFromTaskId: string;
    agent: string;
  };
  assert.equal(restartJson.accepted, true);
  assert.equal(restartJson.restartedFromTaskId, "task_1");
  assert.equal(restartJson.agent, "codex-cli");
});

test("UI BFF enforces loopback Host, Origin, HttpOnly session cookie, CSRF, and never leaks control.token", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "ldca-ui-u1-"));
  const distDir = path.join(tmp, "dist");
  const wsDir = path.join(tmp, "sample-project");
  const outDir = path.join(tmp, "sample-out");
  mkdirSync(distDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  writeFileSync(path.join(distDir, "index.html"), "<!doctype html><html><body>LDCA UI</body></html>");

  const secretControlToken = "SUPER_SECRET_CONTROL_TOKEN_987654321";
  writeFileSync(path.join(tmp, "control.token"), `${secretControlToken}\n`, "utf8");

  const db = new FactoryDatabase(path.join(tmp, "factory.sqlite"));
  await db.registry.upsertWorkspace({
    id: "ws_test000001",
    slug: "demo-app",
    inputDir: wsDir,
    inputKey: wsDir.toLowerCase(),
    outputDir: outDir,
    configPath: path.join(wsDir, "ldca.yaml"),
    activeConfigHash: null,
    approvedCapsJson: "{}",
    status: "active",
    statusDetail: null,
    maxConcurrent: 1,
    weight: 1,
    vtime: 0,
  });
  db.close();

  try {
    const { app, sessionId, csrfToken } = createUiBffApp({
      ldcaHome: tmp,
      distDir,
      expectedPort: 4320,
      allowNativePicker: false,
    });

    // DNS rebinding Host header rejected
    const badHost = await app.request("http://evil.example:4320/api/session", {
      headers: { host: "evil.example:4320" },
    });
    assert.equal(badHost.status, 403);

    // GET /api/session issues HttpOnly SameSite=Strict cookie without leaking control.token
    const sessRes = await app.request("http://127.0.0.1:4320/api/session", {
      headers: { host: "127.0.0.1:4320" },
    });
    assert.equal(sessRes.status, 200);
    const setCookie = sessRes.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    const sessBody = await sessRes.text();
    assert.equal(sessBody.includes(secretControlToken), false);

    // Cross-origin POST rejected (403)
    const crossOrigin = await app.request("http://127.0.0.1:4320/api/workspaces/demo-app/pause", {
      method: "POST",
      headers: {
        host: "127.0.0.1:4320",
        origin: "https://evil.example",
        cookie: `ldca_ui_session=${sessionId}`,
        "x-ldca-csrf": csrfToken,
      },
    });
    assert.equal(crossOrigin.status, 403);

    // Missing CSRF header rejected (403)
    const noCsrf = await app.request("http://127.0.0.1:4320/api/workspaces/demo-app/pause", {
      method: "POST",
      headers: {
        host: "127.0.0.1:4320",
        origin: "http://127.0.0.1:4320",
        cookie: `ldca_ui_session=${sessionId}`,
      },
    });
    assert.equal(noCsrf.status, 403);

    // Missing session cookie rejected (403)
    const noCookie = await app.request("http://127.0.0.1:4320/api/workspaces/demo-app/pause", {
      method: "POST",
      headers: {
        host: "127.0.0.1:4320",
        origin: "http://127.0.0.1:4320",
        "x-ldca-csrf": csrfToken,
      },
    });
    assert.equal(noCookie.status, 403);

    // Verify token never leaks across read endpoints or HTML
    for (const p of ["/", "/api/daemon", "/api/workspaces", "/api/tasks"]) {
      const r = await app.request(`http://127.0.0.1:4320${p}`, {
        headers: { host: "127.0.0.1:4320" },
      });
      assert.equal(r.status, 200);
      const text = await r.text();
      assert.equal(text.includes(secretControlToken), false, `control.token leaked on ${p}`);
    }

    // Path traversal blocked from reading control.token outside distDir
    const travRes = await app.request("http://127.0.0.1:4320/%2e%2e/control.token", {
      headers: { host: "127.0.0.1:4320" },
    });
    const travText = await travRes.text();
    assert.equal(travText.includes(secretControlToken), false);

    // Valid pause + resume offline flow works
    const pauseRes = await app.request("http://127.0.0.1:4320/api/workspaces/demo-app/pause", {
      method: "POST",
      headers: {
        host: "127.0.0.1:4320",
        origin: "http://127.0.0.1:4320",
        cookie: `ldca_ui_session=${sessionId}`,
        "x-ldca-csrf": csrfToken,
      },
    });
    assert.equal(pauseRes.status, 200);
    const paused = (await pauseRes.json()) as { workspace: { status: string } };
    assert.equal(paused.workspace.status, "paused");

    const resumeRes = await app.request("http://127.0.0.1:4320/api/workspaces/demo-app/resume", {
      method: "POST",
      headers: {
        host: "127.0.0.1:4320",
        origin: "http://127.0.0.1:4320",
        cookie: `ldca_ui_session=${sessionId}`,
        "x-ldca-csrf": csrfToken,
      },
    });
    assert.equal(resumeRes.status, 200);
    const resumed = (await resumeRes.json()) as { workspace: { status: string } };
    assert.equal(resumed.workspace.status, "active");

    // Directory listing works and rejects missing path
    const listOk = await app.request(
      `http://127.0.0.1:4320/api/system/list-dirs?path=${encodeURIComponent(tmp)}`,
      { headers: { host: "127.0.0.1:4320" } }
    );
    assert.equal(listOk.status, 200);
    const listData = (await listOk.json()) as { entries: Array<{ name: string }> };
    assert.ok(listData.entries.some((e) => e.name === "sample-project"));

    const listBad = await app.request(
      `http://127.0.0.1:4320/api/system/list-dirs?path=${encodeURIComponent(path.join(tmp, "nope"))}`,
      { headers: { host: "127.0.0.1:4320" } }
    );
    assert.equal(listBad.status, 400);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
