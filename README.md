# LDCA — Locally Deployed Cloud Agents

LDCA turns task prompts, inbox files, and GitHub/GitLab webhooks into isolated AI agent runs inside hardened local Podman containers (with Docker fallback). Every run is verified offline, saved as an immutable output bundle, and any git changes land safely on `refs/ldca/<taskId>` — never touching your working branch.

## Visual Guides (Start Here)

- **[Process Flow Diagram](docs/flow-diagram.html)** — animated step-by-step view of how a task enters, runs inside `ldca-relay` + Podman, gets verified, and outputs safely.
- **[Architecture Map](docs/ldca-architecture.html)** — simplified one-page interactive map of all 4 ports, 9 packages, security boundaries, and Cloudflare Workers parity.
- *[Early Design Analysis (archive)](docs/ldca-architecture-analysis.html)* — original pre-implementation brainstorm.

## Quick Start (4 Steps)

**Prerequisites:** Node.js `>= 22.5`, `pnpm`, `git`, and `podman` (or `docker`).

```powershell
pnpm install
pnpm build-image
podman build -t localhost/ldca-relay:local -f containers/Containerfile.relay containers
pnpm ldca ui
```

Open **http://127.0.0.1:4320** and the UI walks you through everything:
1. **Dashboard** — start/stop the daemon, monitor attached folders, pause/resume/trust/detach workspaces.
2. **Setup Wizard** — pick your input repo and output folder, tune agents/guardrails/MCPs/labels, validate live, and write `ldca.yaml`.
3. **Start / Hooks** — launch a task prompt immediately *or* connect GitHub/GitLab issues (with secret vaulting, signed test pings, and copy-paste Cloudflare Tunnel / ngrok instructions).
4. **Runs & Settings** — inspect live logs, sandboxed HTML previews, screenshots, read-only `refs/ldca/<taskId>` diffs, and edit `~/.ldca/daemon.yaml`.

> **Optional CLI agent images:**
> ```powershell
> podman build --build-arg CLAUDE_CODE_VERSION=2.1.358 -t localhost/ldca-claude:local -f containers/Containerfile.claude containers
> podman build -t localhost/ldca-codex:local -f containers/Containerfile.codex containers
> podman build -t localhost/ldca-gemini:local -f containers/Containerfile.gemini containers
> ```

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
pnpm ldca attach <folder> --output <dir> # Register a project folder
pnpm ldca list                           # List attached workspaces
pnpm ldca trust <ws>                     # Approve expanded workspace capabilities
pnpm ldca auth status --workspace <ws>   # Check vault token status (never prints secrets)
```

For quick single-folder smoke tests without the daemon, run `pnpm run-once`.

## Key Safety Guarantees

- **Strict config split:** `~/.ldca/daemon.yaml` owns ceilings, egress grants, and shared MCPs; project `ldca.yaml` cannot escalate them.
- **Encrypted secrets:** MCP tokens and webhook secrets live AES-256-GCM encrypted in SQLite — never in YAML, never in browser JS, never in container argv.
- **No host mounts:** Agents never see your `~/.claude`, `~/.gemini`, `~/.codex`, or host `.git` directory.
- **Auth note:** Local runs default to `authMode: "subscription"`; verify your providers' subscription terms for unattended automation (`gateway-proxy` is built in for API-key/cloud mode).

## Development & Tests

```powershell
pnpm typecheck   # Typecheck root + all 9 packages
pnpm test        # 33 tests covering contracts, config, phases 0–5, and UI U1–U4
```

## Status Notes

- All core local features and UI phases (**U1–U4**) are complete, including `ldca-relay` execution wired into `ldca up`.
- Live Podman image builds (`Containerfile.relay`, `claude`, `codex`, `gemini`) and the Cloudflare Durable Objects + Sandbox spike (Phase 6) are not yet executed.
