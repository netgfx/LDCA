# LDCA — Locally Deployed Cloud Agents

LDCA is a cross-platform TypeScript / Node.js 22+ software factory (`pnpm` workspace monorepo) that turns task files and GitHub/GitLab/Slack/generic webhooks into isolated agent runs inside hardened local Podman containers (with Docker fallback), verifies output in an offline container plus a headless Chromium visual gate, and publishes immutable, hash-pinned artifact bundles.

The architecture separates a single operator-owned daemon from any number of attached codebase/inbox folders on disk, while keeping pure runtime-agnostic `core` modules (`@ldca/contracts`, `@ldca/triggers/core`, `@ldca/gateway/core`, `llm-proxy`) ready for Cloudflare Workers, Dynamic Workers, Durable Objects, R2, and Cloud Sandboxes.

## Features

- **Single daemon, many arbitrary folders** — Set up `$LDCA_HOME` (default `~/.ldca`) once and attach any number of project repositories with `ldca attach <repo> --output <out>`. Each folder is driven by its own strict `ldca.yaml`, `ldca.yml`, or `ldca.json`.
- **Dual-role repo + inbox folders** — Each attached repository keeps a dedicated watched inbox subfolder (default `.ldca-inbox/`) so normal code edits never trigger tasks. Repositories are snapshotted via `git bundle` and imported back strictly into isolated `refs/ldca/<taskId>` refs (with hooks and `fsmonitor` disabled)—host `.git` and checked-out branches are never bind-mounted or mutated.
- **Fair concurrent scheduling & crash recovery** — Two-step Weighted Fair Queueing (WFQ) across workspaces prevents one noisy project from starving another. Inside each workspace, tasks run by aged priority (`0` highest → `9` lowest) with built-in and overridable `labelPriorities`. Supports heartbeats, `lease_epoch` fencing, side-effect-aware lease recovery, a Podman outage circuit breaker, and graceful shutdown (`ldca down`).
- **Multi-workspace webhooks** — `POST /w/:workspaceId/hooks/:hookId` handles concurrent hooks with streaming body caps, constant-time Web Crypto HMAC/token verification (`github`, `gitlab`, `slack`, `generic`), replay windows, uniform `404` responses, and atomic delivery-ID deduplication.
- **Strict trust boundary** — `.strict()` Zod schemas separate daemon policy (`daemon.yaml`) from workspace config (`ldca.yaml`). Workspaces cannot exceed resource ceilings, widen egress grants, inject host secret env vars, escape their folder via symlinks/junctions/UNC/ADS paths, or run `stdio` MCPs on the host gateway. Capability expansions pause hot-reload as `pending_trust` until `ldca trust <ws>`.
- **Encrypted MCP & hook secret vault** — Credentials are stored AES-256-GCM encrypted in SQLite with `(scope, name, binding_hash)` AAD, single-flight OAuth refresh, version-checked `401` invalidation, and zero fallback from workspace scope to shared scope.
- **Isolated local CLI agent containers** — Pinned Debian-slim Containerfiles for `claude-code`, `codex-cli`, and `gemini-cli`, per-run `HOME`/`CLAUDE_CONFIG_DIR`/`CODEX_HOME` under `/tmp/ldca-session`, stdin prompt delivery (no flag injection or argv length limits), per-run `--internal` egress relay (`containers/relay.mjs`), and a `gateway-proxy` Anthropic API seam (`llm-proxy.ts`) for future cloud/API-key deployments.
- **Sealed verification & visual gate** — Uploaded artifacts are stored in a content-addressed blob store (`<stateDir>/blobs/<workspaceId>/<sha256>`), sealed immediately on agent exit, verified in a `--network=none` container, and checked visually in origin-locked headless Chromium via `playwright-core` before publishing `<output>/<slug>--<id6>/<YYYY-MM-DD>/<taskId>/`.

## Prerequisites

- **Node.js** `>= 22.5.0` (uses built-in `node:sqlite`)
- **pnpm** (`npm install -g --allow-scripts=pnpm pnpm` on Windows if not installed)
- **Podman** (recommended) or **Docker**
- **Git** (for `git bundle` repo isolation)
- **Chrome, Edge, or Chromium** (optional, for the local visual validation gate; override with `LDCA_BROWSER_PATH`)

## Quick Start

```powershell
pnpm install
pnpm doctor

# Build the base deterministic demo image ($0 E2E, no API key needed)
pnpm build-image

# Optional: build the egress relay and real CLI agent images
podman build -t localhost/ldca-relay:local -f containers/Containerfile.relay containers
podman build --build-arg CLAUDE_CODE_VERSION=2.1.358 -t localhost/ldca-claude:local -f containers/Containerfile.claude containers
podman build -t localhost/ldca-codex:local -f containers/Containerfile.codex containers
podman build -t localhost/ldca-gemini:local -f containers/Containerfile.gemini containers
```

### Multi-Workspace Daemon Workflow

```powershell
# 1. Create a starter ldca.yaml and .ldca-inbox/ inside any project folder
pnpm ldca init "E:\Projects\my-app"

# 2. Attach one or more repositories to the daemon (arbitrary input/output paths)
pnpm ldca attach "E:\Projects\my-app" --output "E:\LDCA-Outputs" --name my-app

# 3. Inspect registered workspaces
pnpm ldca list

# 4. Start the daemon (watches all attached .ldca-inbox/ folders + Control & Hooks APIs)
pnpm ldca up

# 5. Stop gracefully (works cleanly on Windows, macOS, and Linux)
pnpm ldca down
```

Other workspace management commands:

```powershell
pnpm ldca reload [ws]                              # Reload configs (expansions pause as pending_trust)
pnpm ldca trust <ws>                               # Approve expanded capabilities for a workspace
pnpm ldca pause <ws> | pnpm ldca resume <ws>       # Pause or resume claiming for a workspace
pnpm ldca attach "<new-dir>" --relocate <ws>       # Preserve workspace ID and history after moving a folder
pnpm ldca detach <ws> [--cancel-running] [--purge] # Drain/detach without deleting user files
```

### Legacy Single-Workspace Mode

For quick local E2E runs using [config/factory.yaml](config/factory.yaml) directly:

```powershell
pnpm ldca config validate
pnpm ldca config show          # Redacted JSON summary (never prints secrets)
pnpm run-once                  # Scan inbox/, drain queued tasks, write output/ bundle, exit
pnpm ldca status
pnpm ldca visual <path.html>   # Run standalone Playwright visual gate
```

Pass `--config <path.yaml|.json>` (or set `LDCA_CONFIG`) to use any YAML or JSON config file.

## Priority & Label Mapping

Lower numeric priority runs first within each workspace (`0` highest, `9` lowest; WFQ `vtime` keeps one workspace's `p0` flood from starving another workspace). When multiple labels match an event (GitHub `labels[].name`/`label.name`, GitLab `labels[].title`/`object_attributes.labels[].title`, or inbox `labels[]`), the **lowest numeric priority wins**.

| Priority | Built-in Labels (case-insensitive) |
| --- | --- |
| `0` | `production-bug`, `prod-bug`, `p0`, `sev0`, `critical`, `outage`, `incident`, `hotfix` |
| `1` | `bug`, `p1`, `sev1`, `security`, `regression`, `blocker` |
| `2` | `high`, `urgent`, `p2`, `performance` |
| `3` | `enhancement`, `feature`, `p3` |
| `5` | Default fallback |
| `7` | `docs`, `documentation`, `refactor`, `chore`, `tech-debt` |
| `9` | `low`, `nice-to-have`, `backlog`, `p4` |

Override or add custom labels per workspace in `ldca.yaml`:

```yaml
labelPriorities:
  bug: 0
  customer-escalation: 0
  flaky-test: 2
```

## Authentication, MCPs & Webhooks

All secrets are encrypted at rest in SQLite (`auth_sessions`) using AES-256-GCM keyed by `LDCA_SECRET_KEY` or auto-generated `$LDCA_HOME/.master.key`. Control-plane routes require the bearer token stored in `$LDCA_HOME/control.token` and reject browser `Origin` headers.

```powershell
# Workspace-scoped MCP token (never falls back to shared)
pnpm ldca auth login github --workspace my-app --expires-in 3600

# Shared daemon-level MCP credential (requires explicit grant per workspace)
pnpm ldca auth login github --shared
pnpm ldca auth grant github --workspace my-app

# Webhook secret (stored per workspace as hook:<hookId>, never in YAML)
pnpm ldca auth login hook:github --workspace my-app --token-stdin

# Inspect or clear cached sessions (never prints secret values)
pnpm ldca auth status --workspace my-app
pnpm ldca auth logout github --workspace my-app
```

**Auth mode note:** Local configs default to `authMode: "subscription"` (managed via vault credentials injected through env inheritance—host `~/.claude`, `~/.gemini`, and `~/.codex` are never bind-mounted). Verify your providers' current subscription terms for automated/unattended runs. For cloud or API-key deployments, `authMode: "gateway-proxy"` routes through the Anthropic LLM proxy seam (`POST /broker/llm/anthropic/*`) so provider keys never enter containers.

**Webhook endpoint:** `POST http://127.0.0.1:4311/w/:workspaceId/hooks/:hookId`

| Verifier | Auth Header | Delivery ID Header |
| --- | --- | --- |
| `github` | `X-Hub-Signature-256: sha256=<hex>` | `X-GitHub-Delivery` |
| `gitlab` | `X-Gitlab-Token: <secret>` | `X-Gitlab-Event-UUID` / `X-Request-Id` |
| `slack` | `X-Slack-Signature: v0=<hex>` + `X-Slack-Request-Timestamp` (±5 min) | `X-Slack-Request-Id` |
| `generic` | `X-LDCA-Signature: sha256=<hex>` (+ optional `X-LDCA-Timestamp` ±5 min) | `X-LDCA-Delivery` |

## Listeners & Security Boundaries

| Listener | Default Bind | Purpose & Auth |
| --- | --- | --- |
| Control | `127.0.0.1:4310` | Admin API (`/health`, `/workspaces`, `/daemon/reload`, `/daemon/shutdown`, `/tasks`, `/config`, `/auth/status`) — requires `control.token`, rejects `Origin`. |
| Hooks | `127.0.0.1:4311` | Multi-workspace webhook intake — per-hook HMAC/token verification over raw bytes. |
| Broker | Container-reachable `:4312` | Container-facing `/broker/*` routes only — ephemeral attempt-scoped `LDCA_TASK_TOKEN` (no control or hook routes mounted). |

## Architecture & Packages

| Package | Role | Cloudflare Equivalent |
| --- | --- | --- |
| `@ldca/contracts` | Pure Zod schemas (`DaemonConfig`, `WorkspaceConfig`, `FactoryConfig`, `TaskEnvelope`, etc.) and async ports | Shared |
| `@ldca/triggers` | `./core` (pure rule matcher, label priority, templates) + Node YAML/JSON loaders & path containment | Dynamic Workers / DO rules |
| `@ldca/gateway` | `./core` (pure Hono routers, hooks, signatures, LLM proxy) + Node SQLite migrations, scoped stores, `AuthSessionManager` | Workers + SQLite Durable Objects + Secrets Store |
| `@ldca/agents` | Agent adapter registry & `buildAgentSessionPlan` (isolated dirs, stdin prompts, instruction files) | Sandbox command builder |
| `@ldca/runtime` | `PodmanRuntimeAdapter` (Docker fallback), internal network/relay/agent args, orphan cleanup, offline verifier | Cloudflare Sandboxes / Containers |
| `@ldca/storage` | `StorageLayout` & `LocalBlobStore` (`<stateDir>/blobs/<workspaceId>/<sha256>`) | R2 prefixes |
| `@ldca/artifacts` | Run bundle writer (`manifest.json`, `events.jsonl`, `logs.txt`, `summary.md`) & origin-locked `playwright-core` visual gate | R2 + Browser Rendering |
| `@ldca/runner` | CLI, `LdcaDaemon`, `WfqScheduler`, `InboxScanner`, `ActiveRunRegistry`, `RuntimeCircuitBreaker`, `git bundle` helpers, workspace registry | Queues + Scheduler DO + Workflow |

## Development & Tests

```powershell
pnpm typecheck   # Root + all 8 workspace packages
pnpm test        # Runs contracts, config, and phase0–phase5 test suites
```

## Current Scope Notes

- `POST /broker/mcp/:name` proxies `transport: "http"` JSON-RPC MCP requests (`stdio` and `sse` configs return `501` if called through the HTTP proxy; workspace `stdio` MCPs are restricted to container `mode: "direct"`).
- `containers/relay.mjs`, per-CLI Containerfiles, `buildRelayRunArgs`, `buildIsolatedAgentRunArgs`, and `createAnthropicLlmProxyApp` are implemented and unit-tested, while live Podman builds and wiring the relay container into `cmdUp`'s default executor are left for local deployment testing.
- See [docs/ldca-architecture-analysis.html](docs/ldca-architecture-analysis.html) and [docs/flow-diagram.html](docs/flow-diagram.html) for interactive diagrams.
- The Cloudflare Durable Objects + Sandbox spike (Phase 6) has not been executed yet.
