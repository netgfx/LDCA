# LDCA — Locally Deployed Cloud Agents

LDCA turns task prompts, inbox files, and GitHub/GitLab webhooks into isolated AI agent runs inside hardened local Podman containers (with Docker fallback). Every run is verified offline, saved as an immutable output bundle, and any git changes land safely on `refs/ldca/<taskId>` — never touching your working branch.

[![Watch the LDCA Demo Video](docs/assets/ldca-demo-poster.jpg)](docs/assets/ldca-demo.mp4)

**[Watch Demo Video (`docs/assets/ldca-demo.mp4`, 90s)](docs/assets/ldca-demo.mp4)** — overview of local container orchestration, GitHub/GitLab webhooks, live Kanban board, task restart across agents, and shared memory.

## Visual Guides (Start Here)

- **[Process Flow Diagram](docs/flow-diagram.html)** — animated step-by-step view of how a task enters, runs inside `ldca-relay` + Podman, gets verified, and outputs safely.
- **[Architecture Map](docs/ldca-architecture.html)** — simplified one-page interactive map of all 4 ports, 9 packages, security boundaries, and Cloudflare Workers parity.
- **[Persistent Memory Contract & Flow](docs/memory-architecture.html)** — interactive map showing how all harnesses communicate with the common `MemoryStore` / `MemoryProvider` contract, reading/writing flows, and operating conditions.
- *[Early Design Analysis (archive)](docs/ldca-architecture-analysis.html)* — original pre-implementation brainstorm.

## Quick Start (One Command)

**Prerequisites:** Node.js `>= 22.5`, `pnpm`, `git`, and `podman` (or `docker` fallback).

```powershell
pnpm install
pnpm start
```

`pnpm start` automatically rebuilds the container images (`ldca-base` + `ldca-relay`, plus any agent/visual images configured in `~/.ldca/daemon.yaml`), hosts them on Podman (falling back to Docker if Podman is unavailable or stopped), ensures the `ldca-net` network exists, rebuilds the UI bundle, and starts the local Control UI at **http://127.0.0.1:4320**.

Optional flags:
```powershell
pnpm start -- --agents       # also build claude, codex, gemini, antigravity, and copilot images
pnpm start -- --all          # include optional Playwright visual image too
pnpm start -- --with-daemon  # also start the background daemon if not running
pnpm start -- --skip-build   # skip container image rebuild
pnpm build-images            # rebuild images only (supports --agents, --visual, --all)
```

Open **http://127.0.0.1:4320** and the UI walks you through everything:
1. **Dashboard** — start/stop the daemon, monitor attached folders, pause/resume/trust/detach workspaces.
2. **Setup Wizard** — pick your project repo (both **Work Output** and **Logs & Artifacts** stay optional and independent: work stays on a native `git worktree` branch unless you set a custom Work Output folder, and run side-effects like logs/manifests/patches default to `~/.ldca/runs/` unless you set a custom Logs & Artifacts folder), tune agents/guardrails/MCPs/labels, validate live, and write `ldca.yaml`.
3. **Start / Hooks** — launch a task prompt immediately *or* connect GitHub/GitLab issues (with secret vaulting, signed test pings, and copy-paste Cloudflare Tunnel / ngrok instructions).
4. **Runs & Settings** — inspect the **Action DAG**, **Summary** (parsed final output + exported `artifacts/uncommitted/` files + `patch.diff`), logs, sandboxed HTML previews, screenshots, read-only `refs/ldca/<taskId>` diffs, restart runs across agents/configs, and edit `~/.ldca/daemon.yaml`.

## The 4 Ports at a Glance

| Port | Role | Expose publicly? |
| --- | --- | --- |
| `127.0.0.1:4320` | **Control UI & BFF** (browser session cookie + CSRF) | **No** |
| `127.0.0.1:4310` | **Control API** (`control.token`, admin + `POST /workspaces/:id/tasks`) | **No** |
| `127.0.0.1:4311` | **Hooks API** (signed GitHub/GitLab/Slack/generic webhooks) | **Yes — tunnel only this port** |
| Container `:4312` | **Broker API** (ephemeral task token via `ldca-relay`) | **No** |

To receive remote GitHub/GitLab webhooks on your laptop (free, zero router config):

```powershell
# Quick temporary URL (no account needed)
cloudflared tunnel --url http://127.0.0.1:4311
```

## Minimal CLI Cheat Sheet

```powershell
pnpm ldca ui [--port 4320] [--no-open]   # Open the Control UI
pnpm ldca up                             # Run multi-workspace daemon headless
pnpm ldca down                           # Stop daemon gracefully
pnpm ldca init <folder>                  # Create starter ldca.yaml + .ldca-inbox/
pnpm ldca attach <folder> [--work-output <dir>] [--output <dir>] # Register a project folder (separate optional work output vs logs/artifacts)
pnpm ldca list                           # List attached workspaces
pnpm ldca trust <ws>                     # Approve expanded workspace capabilities
pnpm ldca auth status --workspace <ws>   # Check vault token status (never prints secrets)
pnpm ldca memory list --workspace <ws>   # List persistent memories (add/show/promote/archive/share/delete)
```

For quick single-folder smoke tests without the daemon, run `pnpm run-once`.

## Automation & Evaluation API (DeepEval / CI / Benchmarking)

Use the local **Control API** (`http://127.0.0.1:4310`) to run automated regression checks, compare agent harnesses (e.g. `claude-code` vs `codex-cli` vs `gemini-cli` vs `antigravity-cli`), or integrate evaluation frameworks like **DeepEval**.

- **Auth:** `Authorization: Bearer <token>` using the token stored in `~/.ldca/control.token` (do **not** send a browser `Origin` header — it is rejected with `403`).
- **Immutability:** Every restart creates a **new `taskId`**, fresh `idempotencyKey`, fresh output bundle, and fresh `refs/ldca/<taskId>`. The original run is never overwritten.
- **Lineage:** Restarted tasks record `restartedFromTaskId`, `restartRootTaskId`, and `originalTrigger` in `task.envelope.metadata`.

### Key endpoints

| Endpoint | Purpose |
| --- | --- |
| `POST /workspaces/:idOrSlug/tasks` | Enqueue a baseline task (`202 Accepted`) |
| `POST /tasks/:id/restart?workspaceId=<idOrSlug>` | Re-run a task end-to-end as a new immutable run (`202 Accepted`) |
| `GET /tasks/:id?workspaceId=<idOrSlug>` | Poll task `state`, `envelope`, `events`, and `artifacts` |

Optional strict JSON body for `POST /tasks/:id/restart` (all fields optional):

```json
{
  "agent": "codex-cli",
  "priority": 3,
  "approvalRequired": false,
  "useLatestConfig": true,
  "verify": { "kind": "none", "requiredFile": "out.html", "requiredTerms": [], "visual": false },
  "title": "Optional override",
  "prompt": "Optional override",
  "idempotencyKey": "deepeval-run-001",
  "metadata": { "evalSuite": "deepeval-v1", "variant": "codex-cli" }
}
```

### PowerShell example (restart & poll)

```powershell
$token = (Get-Content "$HOME\.ldca\control.token").Trim()
$headers = @{ Authorization = "Bearer $token"; "Content-Type" = "application/json" }

# Restart an existing run with a different agent/harness
$resp = Invoke-RestMethod -Method Post `
  -Uri "http://127.0.0.1:4310/tasks/task_example_001/restart?workspaceId=my-app" `
  -Headers $headers `
  -Body '{"agent":"codex-cli","approvalRequired":false,"useLatestConfig":false,"metadata":{"evalSuite":"deepeval-v1"}}'

$newId = $resp.task.id

# Poll until terminal state
$terminal = @("completed", "awaiting_review", "failed", "cancelled", "dead_letter")
do {
  Start-Sleep -Seconds 5
  $detail = Invoke-RestMethod -Method Get `
    -Uri "http://127.0.0.1:4310/tasks/${newId}?workspaceId=my-app" `
    -Headers @{ Authorization = "Bearer $token" }
} while ($terminal -notcontains $detail.task.state)

$detail.task.state
```

### Python / DeepEval flow

```python
import json, pathlib, time, urllib.request

BASE = "http://127.0.0.1:4310"
TOKEN = (pathlib.Path.home() / ".ldca" / "control.token").read_text().strip()
HEADERS = {"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json"}
TERMINAL = {"completed", "awaiting_review", "failed", "cancelled", "dead_letter"}

def api(method: str, path: str, body: dict | None = None) -> dict:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(f"{BASE}{path}", data=data, headers=HEADERS, method=method)
    with urllib.request.urlopen(req) as resp:
        return json.loads(resp.read().decode())

def wait_for_run(task_id: str, workspace: str) -> dict:
    while True:
        detail = api("GET", f"/tasks/{task_id}?workspaceId={workspace}")
        if detail["task"]["state"] in TERMINAL:
            return detail
        time.sleep(5)

def load_agent_final_output(bundle_dir: pathlib.Path) -> str:
    # For stream-json CLIs (e.g. claude-code), the final answer is in the last {"type":"result"} line.
    for line in reversed((bundle_dir / "logs.txt").read_text(encoding="utf-8", errors="replace").splitlines()):
        line = line.strip()
        if line.startswith("{"):
            try:
                obj = json.loads(line)
                if obj.get("type") == "result" and isinstance(obj.get("result"), str):
                    return obj["result"]
            except json.JSONDecodeError:
                pass
    return (bundle_dir / "summary.md").read_text(encoding="utf-8")

# 1. Re-run the same task across harnesses under the exact same config snapshot
baseline_id = "task_example_001"
workspace = "my-app"
workspace_id_suffix = "abc123"  # last 6 chars of ws_... id (lowercased)
output_root = pathlib.Path(r"/path/to/ldca-output")

results = {}
for agent in ["claude-code", "codex-cli"]:
    restarted = api("POST", f"/tasks/{baseline_id}/restart?workspaceId={workspace}", {
        "agent": agent,
        "approvalRequired": False,
        "useLatestConfig": False,
        "metadata": {"evalSuite": "deepeval-v1", "variant": agent},
    })
    new_id = restarted["task"]["id"]
    detail = wait_for_run(new_id, workspace)
    day = detail["task"]["envelope"]["createdAt"][:10]
    bundle_dir = output_root / f"{workspace}--{workspace_id_suffix}" / day / new_id
    results[agent] = {
        "task_id": new_id,
        "state": detail["task"]["state"],
        "actual_output": load_agent_final_output(bundle_dir),
        "bundle_dir": str(bundle_dir),
    }

# Pass results[agent]["actual_output"] (plus artifacts/uncommitted/* or artifacts/patch.diff)
# into your DeepEval LLMTestCase / custom metrics.
```

### Evaluation & restart guidelines

- **Pin config for fair A/B comparisons:** Set `"useLatestConfig": false` when benchmarking agents/harnesses so every variant runs with the exact same `configHash` and `sandbox` ceilings. Keep `"useLatestConfig": true` (default) when retrying after fixing `ldca.yaml`, guardrails, or agent settings.
- **Evaluate from the output bundle, not container files:** Read results from `<outputDir>/<workspaceSlug>--<id6>/YYYY-MM-DD/<taskId>/` (`manifest.json`, `summary.md`, `events.jsonl`, `logs.txt`, `artifacts/result.bundle`, `artifacts/patch.diff`, `artifacts/uncommitted-manifest.json`, and `artifacts/uncommitted/<relPath>`).
- **Use stable `metadata` tags:** Store suite name, prompt version, and variant labels in `metadata` so comparisons can trace back via `restartRootTaskId`.
- **Use `idempotencyKey` in CI retries:** Passing a deterministic `idempotencyKey` prevents duplicate queued tasks if your eval runner retries a POST request.
- **Keep port `4310` private:** Never expose the Control API through `cloudflared`/ngrok or commit `control.token` to a repository.
- **Verify provider terms:** Set `approvalRequired: false` for unattended evaluation only if your provider plan permits automated runs (`gateway-proxy` supports API-key billing).

## Persistent Memory (Modular, Cross-Session)

LDCA includes a built-in persistent memory system so useful discoveries (decisions & rationale, repo invariants, non-obvious bug root causes, and working commands) accumulate across sessions and remain retrievable by **every** LLM agent harness (`claude-code`, `codex-cli`, `gemini-cli`, `antigravity-cli`).

- **Instruction, not a skill:** `buildAgentSessionPlan()` injects a fixed built-in `## Persistent memory` section **before** skills (containing only a host-computed entry count — never agent-written titles or bodies inside the system prompt) and delivers a zero-dependency helper script (`ldca-memory.mjs`) via `sessionPlan.filesToWrite` at `/tmp/ldca-session/ldca-memory.mjs`. **No container image rebuild is required.**
- **Harness parity:** When memory is enabled, `codex-cli` runs with `sandbox_mode = "danger-full-access"`, `approval_policy = "never"`, and `[shell_environment_policy] ignore_default_excludes = true` (so the isolated container stays the boundary and `LDCA_TASK_TOKEN` reaches shell commands), and `gemini-cli` adds `--approval-mode yolo` unless `extraArgs` sets an approval mode. `demo-builder` and legacy `--config` runs omit memory.
- **Trust & safety:**
  - **Unremovable secret gate:** Rejects private keys, provider tokens, JWTs, credentialed URLs, `password=`/`secret=` assignments, and the live task token (`422`), naming only the pattern type — never logging the match. Best-effort email redaction replaces emails with `[redacted-email]`.
  - **Untrusted trigger quarantine:** Memories saved by webhook-triggered tasks (or `api:restart` runs whose `metadata.originalTrigger` is untrusted) start as `pending` and stay invisible to agents until an operator runs `ldca memory promote`. Approving a task's code does **not** promote its memories.
  - **Strict scope isolation:** Agents write strictly to their own workspace scope and never to `shared`. Reading `shared` requires **both** `memory.allowShared: true` in `~/.ldca/daemon.yaml` and `memory.readShared: true` in `ldca.yaml` (plus `ldca trust` approval of `memoryScopes`).
  - **Caps & curation:** Exact duplicates return the existing ID; same normalized title returns `409` requiring `--supersedes <id>`; `get` increments `useCount`; default limit is `20` writes/archives per task, `4096` byte bodies, and `500` active entries per scope (auto-archiving least-used low-importance agent entries — never operator entries).
  - **Hard delete:** Operators can permanently delete leaked or unwanted entries via CLI or Control API.

### Configuration (`daemon.yaml` & `ldca.yaml`)

```yaml
# ~/.ldca/daemon.yaml (host authority; defaults shown)
memory:
  enabled: true
  provider: "sqlite" # registered via registerMemoryProvider()
  allowShared: false # opt-in shared scope readable across workspaces
  trustedTriggers: ["cli:", "fs:inbox", "api:control"]
  limits:
    maxEntriesPerScope: 500
    maxWritesPerTask: 20
    maxBodyBytes: 4096
    indexLimit: 20
```

```yaml
# project/ldca.yaml (optional; can only narrow daemon policy)
memory:
  enabled: true
  readShared: false # requires daemon memory.allowShared: true + ldca trust
```

### Agent Helper & Broker Endpoints

Inside every agent container, the helper calls `/broker/memory/*` through `ldca-relay` with the ephemeral `LDCA_TASK_TOKEN`:

| Helper command | Broker route | Purpose |
| --- | --- | --- |
| `node /tmp/ldca-session/ldca-memory.mjs index` | `GET /broker/memory/index` | Top relevant titles (no bodies) ranked against task title/prompt |
| `node /tmp/ldca-session/ldca-memory.mjs search "<words>"` | `GET /broker/memory/search?q=` | Progressive-disclosure title search (`--kind`, `--limit`) |
| `node /tmp/ldca-session/ldca-memory.mjs get <id>` | `GET /broker/memory/entries/:id` | Fetch full body and increment `useCount` |
| `node /tmp/ldca-session/ldca-memory.mjs save --kind ... --title "..." <<'EOF'` | `POST /broker/memory/entries` | Save body from stdin (`decision\|gotcha\|fact\|command`, optional `--tags`, `--importance`, `--supersedes`) |
| `node /tmp/ldca-session/ldca-memory.mjs forget <id>` | `DELETE /broker/memory/entries/:id` | Soft-archive an agent entry |

### Operator CLI & Control API

```powershell
pnpm ldca memory list --workspace <ws> [--status pending|active|superseded|archived|all]
pnpm ldca memory show <id> --workspace <ws>
pnpm ldca memory promote <id> --workspace <ws>
pnpm ldca memory share <id> --workspace <ws>
pnpm ldca memory archive <id> --workspace <ws>
pnpm ldca memory delete <id> --workspace <ws>
pnpm ldca memory add --workspace <ws> --kind decision --title "Title" < note.txt
```

Matching bearer-authenticated Control API endpoints live on `:4310`: `GET/POST /workspaces/:id/memories`, `GET/DELETE /workspaces/:id/memories/:memId`, `POST /workspaces/:id/memories/:memId/{promote,archive,share}`, and `GET/DELETE /memories/shared`.

### Swapping or Hooking Backends

The contract in `packages/contracts/src/memory.ts` (`MemoryStore`, `MemoryProvider`, `MemoryHooks`) and policy layer in `packages/gateway/src/memory/` contain zero Node built-ins for Cloudflare Workers parity:

- **Swap storage:** Implement `MemoryProvider` (`forScope(scope) => MemoryStore`) and call `registerMemoryProvider("custom", factory)`, then set `memory.provider: "custom"` in `daemon.yaml`. Run the conformance suite pattern in `tests/memory.test.ts` to verify parity.
- **Add hooks:** Pass `MemoryHooks` (`beforeWrite`, `afterWrite`, `filterResults`) to `MemoryService` — for example, best-effort mirroring to an external knowledge graph like **Cognee** in `afterWrite` (hook errors never fail saves; the secret gate always runs after `beforeWrite` and cannot be bypassed).

## Key Safety Guarantees

- **Strict config split:** `~/.ldca/daemon.yaml` owns ceilings, egress grants, and shared MCPs; project `ldca.yaml` cannot escalate them.
- **Encrypted secrets:** MCP tokens, webhook secrets, and per-harness credentials live AES-256-GCM encrypted in SQLite — never in YAML, never in browser JS, never in container argv.
- **No host mounts:** Agents never see your `~/.claude`, `~/.gemini`, `~/.codex`, `~/.copilot`, or host `.git` directory.
- **Auth note:** Local runs default to `authMode: "subscription"`; verify your providers' subscription terms for unattended automation (`gateway-proxy` is built in for API-key/cloud/custom OpenAI-compatible mode).

## Multi-Harness Setup & Auth Commands

Every CLI harness stores its own encrypted workspace credential via `pnpm ldca auth login`. OAuth JSON files imported with `--from-file` are passed strictly over ephemeral env vars, written to `0600` tmpfs inside the container, and immediately deleted from `process.env`. Host API keys for `claude-code`, `codex-cli`, and `openai-compatible` never enter containers — they stay on the host broker proxy (`/broker/llm/anthropic/*` and `/broker/llm/openai/*`).

### 1. Build Harness Images & Start LDCA

```powershell
pnpm build-images -- --agents            # builds base, relay, claude, codex, gemini, antigravity, copilot
pnpm start -- --with-daemon --agents     # builds images, ensures ldca-net, starts daemon + Control UI
```

### 2. Auth Matrix (Replace `<ws>` with Your Workspace Slug)

| Adapter | Own Plan (`subscription`) | API Key / Custom (`gateway-proxy`) | Notes |
| --- | --- | --- | --- |
| `claude-code` | `pnpm ldca auth login subscription:claude-code --workspace <ws>` | `pnpm ldca auth login apikey:claude-code --workspace <ws>` | Run `claude setup-token` first (or host `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY`). |
| `codex-cli` | `pnpm ldca auth login subscription:codex-cli --workspace <ws> --from-file ~/.codex/auth.json` | `pnpm ldca auth login apikey:codex-cli --workspace <ws>` | Run `codex login` (or `codex login --device-auth`). Optional `baseUrl`. |
| `gemini-cli` | `pnpm ldca auth login subscription:gemini-cli --workspace <ws> --from-file ~/.gemini/oauth_creds.json` | `pnpm ldca auth login apikey:gemini-cli --workspace <ws>` | Optional `subscription:gemini-cli:accounts` for `~/.gemini/google_accounts.json`. |
| `copilot-cli` | `pnpm ldca auth login subscription:copilot-cli --workspace <ws>` | — | Requires a fine-grained `github_pat_...` (*Copilot Requests*) or `gh auth token`; classic `ghp_` PATs are rejected. |
| `antigravity-cli` | Not available in minimal containers | `pnpm ldca auth login apikey:antigravity-cli --workspace <ws>` | Browser OAuth lives in the host OS keyring (`libsecret`/D-Bus). Uses `GEMINI_API_KEY` + `modelProvider: "gemini"`. |
| `openai-compatible` | — | `pnpm ldca auth login apikey:<profile> --workspace <ws>` | Zero key inside container; uses `ldca-base` tool-calling loop via host `/broker/llm/openai/v1/chat/completions`. Loopback Ollama/LM Studio URLs can omit the key. Custom `baseUrl` hosts must be granted in `daemon.yaml` `grants.egressAllowlist`. |

### 3. Copy-Paste Setup Commands per Harness

```powershell
# Claude Code (own plan)
claude setup-token
pnpm ldca auth login subscription:claude-code --workspace <ws>
# Claude Code (API-key host proxy alternative)
pnpm ldca auth login apikey:claude-code --workspace <ws>

# Codex CLI (ChatGPT plan via auth.json)
codex login --device-auth
pnpm ldca auth login subscription:codex-cli --workspace <ws> --from-file ~/.codex/auth.json
# Codex CLI (API-key host proxy alternative)
pnpm ldca auth login apikey:codex-cli --workspace <ws>

# Gemini CLI (Google plan via oauth_creds.json)
gemini
pnpm ldca auth login subscription:gemini-cli --workspace <ws> --from-file ~/.gemini/oauth_creds.json
# Optional if your Gemini setup also needs google_accounts.json:
pnpm ldca auth login subscription:gemini-cli:accounts --workspace <ws> --from-file ~/.gemini/google_accounts.json
# Gemini CLI (API-key alternative)
pnpm ldca auth login apikey:gemini-cli --workspace <ws>

# GitHub Copilot CLI (fine-grained github_pat_... with Copilot Requests, or gh auth token)
gh auth token
pnpm ldca auth login subscription:copilot-cli --workspace <ws>

# Antigravity CLI (container mode requires GEMINI_API_KEY + authMode: "gateway-proxy")
pnpm ldca auth login apikey:antigravity-cli --workspace <ws>

# OpenAI-compatible custom model (OpenRouter, vLLM, Groq; omit for loopback Ollama/LM Studio)
pnpm ldca auth login apikey:<profile> --workspace <ws>
```

### 4. Inspect, Revoke, or Re-Setup Expired Credentials

```powershell
# Inspect cached vault metadata (never prints secret values)
pnpm ldca auth status --workspace <ws>

# Optional: store a credential with an explicit TTL (seconds) so LDCA warns before expiry
pnpm ldca auth login subscription:claude-code --workspace <ws> --expires-in 86400

# Clear a revoked or expired entry, then re-run login above
pnpm ldca auth logout subscription:claude-code --workspace <ws>
pnpm ldca auth logout subscription:codex-cli --workspace <ws>
pnpm ldca auth logout subscription:gemini-cli --workspace <ws>
pnpm ldca auth logout subscription:gemini-cli:accounts --workspace <ws>
pnpm ldca auth logout subscription:copilot-cli --workspace <ws>
pnpm ldca auth logout apikey:antigravity-cli --workspace <ws>
pnpm ldca auth logout apikey:<profile> --workspace <ws>
```

Non-interactive scripting: pipe the secret via `--token-stdin` (or set `$env:LDCA_AUTH_TOKEN` for that single command). You can also paste or rotate tokens directly in the Control UI under **Setup Wizard → Step 2** and **Start Task** (for attached workspaces), and browse the full command table under **Settings → Agent & Harness Auth Setup Reference**.

## Development & Tests

```powershell
pnpm typecheck   # Typecheck root + all 9 packages
pnpm test        # 66 tests covering contracts, config, memory, multi-harness auth, questions, phases 0–5, diagnostics, DAG, Kanban, and UI U1–U4
```

## Status Notes

- All core local features and UI phases (**U1–U4**) are complete, including `ldca-relay` execution wired into `ldca up`.
- Live Podman image builds (`Containerfile.relay`, `claude`, `codex`, `gemini`) and the Cloudflare Durable Objects + Sandbox spike (Phase 6) are not yet executed.
