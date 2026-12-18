<!-- README_SYNC: source=b1754c4; updated=2026-12-08 -->
<p align="center">
  English · <a href="./README_CN.md">简体中文</a>
</p>

<p align="center">
  <img src="docs/assets/hecatos-logo.svg" alt="Hecatos logo" width="112" />
</p>

<h1 align="center">Hecatos</h1>

<p align="center">
  <em>One Mind. A Hundred Hands.</em><br />
  <sub>Inspired by the hundred-handed giants of Greek mythology.</sub>
</p>

<p align="center">
  <strong>Let your agent live across a mesh of your own machines—not trapped inside a single computer.</strong><br />
  Built for developers and engineering teams working across multiple devices: unify Linux, macOS, and Windows machines over LAN or Tailscale under a Raft-first control plane, with just one zero-dependency Go binary per node.
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-blue.svg" alt="License: Apache-2.0" /></a>
  <img src="https://img.shields.io/badge/Go-1.27%2B-00ADD8.svg" alt="Go 1.27+" />
  <img src="https://img.shields.io/badge/Node.js-22%2B-339933.svg" alt="Node.js 22+" />
  <img src="https://img.shields.io/badge/Platforms-Linux%20%C2%B7%20macOS%20%C2%B7%20Windows-555555.svg" alt="Platforms" />
</p>

> Tired of juggling SSH tabs and manual `scp` between your workstation, build server, and test boxes? Drop a **Star** at the top right to bookmark Hecatos and help other multi-machine builders find it.

---

## Why Hecatos

Running an agent on a single laptop is easy. Once your workflow spans a desktop, a Linux build box, and a Windows test machine, you are usually back to glue scripts and manual file copies. Hecatos separates the control plane from the node runtime:

* **One Static Binary Across 6 Targets**: Every member machine runs a single `node-agent` Go binary (`linux` / `darwin` / `windows` × `amd64` / `arm64`) with zero runtime dependencies.
* **Crash-Safe & Resumable Execution**: `node-agent` persists a SQLite command journal with idempotency classification, while the control plane runs on Raft—surviving network blips, leader failovers, and process restarts without duplicating side effects.
* **One-Command Invite Onboarding**: Generate a short-lived invite via `/onboard invite`, run one command on the target host to download, register, and verify connectivity. Anonymous `/install` endpoints are disabled by default (`410 Gone`).
* **Single-Node & HA Cluster on the Same Codepath**: Local mode automatically spawns an embedded 1-node Go `brain-service`; production setups can run a static 3–5 node Raft cluster with no client or tool changes.
* **19 Controlled Node Tools**: Covers foreground/background execution, persistent shell sessions, interactive background I/O, ACL/xattr/ADS-preserving file ops, chunked resumable cross-node transfers, inline media, and bounded subagents.

## Architecture

Hecatos splits multi-machine orchestration into three layers: **Clients → Control Plane → Member Devices**.

<p align="center">
  <img src="docs/assets/architecture-en.jpg" alt="Hecatos Architecture Overview" width="860" />
</p>

**Key Flows:**
* **Foreground & Long-Running Jobs**: Short commands return inline; long-running jobs automatically promote to background execution backed by `node-agent`'s SQLite journal, surviving disconnects or Raft leader failovers.
* **Cross-Node File Sync (`node_transfer`)**: Chunks stream through control-plane memory with SHA-256 verification and resume support—never staged on controller disk and never bloating model context.
* **Media & Large Output Isolation**: Images and videos stream directly to the Web UI via a session-fenced proxy; oversized command outputs are paged on demand instead of flooding the prompt.

## Quick Start

### Prerequisites

* **Go 1.27+** (for `brain-service` and `node-agent`)
* **Node.js 22+** (for `control-plane` control plane and `web` UI)
* **Model credentials**: Reuses `~/.pi/agent/auth.json` (`openai-codex` OAuth, `deepseek` API key, etc.) and `~/.pi/agent/models.json`

### 1. Install & Run

```bash
# Install control plane & Web UI dependencies
(cd control-plane && npm ci)
(cd web && npm ci)

# Optional: link the `hecatos` CLI globally (or run `node control-plane/bin/hecatos.mjs` directly)
(cd control-plane && npm link)

# Option A: Local Terminal CLI (auto-starts embedded 1-node Go brain-service)
hecatos

# Option B: Local Brain Host + Web Console
(cd control-plane && npm run brain:host:local)   # http://127.0.0.1:9080
(cd web && npm run dev)                          # http://localhost:5173

# Option C: Multi-replica Raft cluster (see docs/BRAIN_DISTRIBUTED_RUNBOOK.md)
hecatos --url http://127.0.0.1:9080 --token "$BRAIN_HOST_TOKEN"
```

### 2. Configure or Onboard Nodes

If you already have nodes running, add them to `~/.pi/agent/nodes.json` (lookup order: `$HECATOS_NODES_CONFIG` → `$PI_NODES_CONFIG` → `~/.pi/agent/nodes.json` → `<cwd>/.pi/nodes.json` when `HECATOS_ALLOW_CWD_NODES_CONFIG=1`). See [`node-agent/nodes.example.json`](node-agent/nodes.example.json):

```json
{
  "nodes": [
    { "name": "build-mac", "url": "http://100.101.20.30:18789", "token": "<secret>", "transport": "tailscale" }
  ]
}
```

Or onboard a new machine with an **invite code**: run `/onboard invite` in the CLI or click **New Invite** in the Web **Nodes** drawer (built-in port `9200`, or `8888` via standalone `gateway-bootstrap`):

```bash
# Linux / macOS (Tailscale)
curl -fsSL http://100.x.y.z:9200/i/CLAM-XXXXXX | bash -s -- --tailscale

# Linux / macOS (LAN plaintext HTTP)
curl -fsSL http://192.168.x.x:9200/i/CLAM-XXXXXX | bash -s -- --legacy-http
```

```powershell
# Windows (PowerShell, no admin required)
powershell -ExecutionPolicy Bypass -Command "iwr -UseBasicParsing http://192.168.x.x:9200/i/CLAM-XXXXXX.ps1 -OutFile $env:TEMP\install.ps1; powershell -ExecutionPolicy Bypass -File $env:TEMP\install.ps1 --legacy-http"
```

### 3. Verify

```text
/nodes                        # Probe health across all nodes (hostname / os/arch / version / uptime)
"Run uname -a on build-mac"   # Agent invokes node_exec automatically
```

## Usage

Once your nodes are online, interact with them in natural language from the CLI or Web console, or run single-shot commands:

* **Run commands & builds on a specific machine**: `"Run cargo test in ~/repo on linux-build"`
* **Sync files directly between machines**: `"Copy dist/ from linux-build to ~/releases on build-mac"`
* **Long-running & interactive jobs**: Commands exceeding the foreground window automatically promote to background tasks; Hecatos streams progress and notifies you on completion (even across disconnects).
* **Fleet-wide checks via subagents**: `"Check disk usage and Go version across all online nodes"`
* **Single-shot CLI mode & model selection**:

```bash
# Run one prompt non-interactively and exit
hecatos -p "Check disk usage on all nodes"

# Pick a specific model or resume an existing session
hecatos -m deepseek/deepseek-chat --session <id>

# Expose Gateway MCP (/mcp) without Brain for external MCP clients
hecatos --gateway-only --port 9080
```

In single-shot mode, use an idle session. The CLI writes the committed final answer once to stdout. If it cannot tie the answer to this input after a disconnect, it exits with a nonzero status. Interrupting the local wait does not confirm that remote work has stopped.

**Common Interactive CLI Commands:**
* `/nodes` — Probe and list all configured nodes
* `/onboard [status|start|stop|invite|revoke <code>]` — Manage node onboarding & invite codes
* `/models` / `/model <provider/id>` — List or switch the active model
* `/sessions` / `/use <id>` / `/new` — Manage and switch sessions
* `/mcp [status|on|off]` — Inspect or toggle the `/mcp` endpoint
* `/steer <text>` / `/abort` — Steer or abort an active streaming turn
* `/compact [focus]` — Manually compact an idle session's context (with optional focus instructions)

## Node Tools (19 Total)

Composed of `17` `node_*` tools + `session_wait` + `subagent`:

| Category | Tools | Capabilities |
|---|---|---|
| Execution | `node_exec` / `node_bg` / `node_session` | Foreground execution with automatic background promotion (`\r` progress folding, interactive `/bg/read` & `/bg/write` I/O, paged `resultRef` output), persistent Unix/Windows `cwd`/`env` sessions, and shell-free `{ program, args }` invocation |
| Orchestration | `session_wait` / `subagent` | Wait on background tool receipts or timeout; spawn 1–4 isolated-context subagents for parallel read-only research or bounded per-node execution |
| Files | `node_read` / `node_write` / `node_edit` / `node_list` / `node_fs` | Read, atomic write, surgical edit, directory listing, and `stat`/`rm`/`mv`/`cp` preserving permissions and ACL/xattr/ADS, with paged results and FIFO mutation queuing |
| Transfers | `node_upload` / `node_download` / `node_transfer` | Chunked transfers with SHA-256 verification and resume; per-file directory copies skip unchanged files and may leave earlier changes in place on failure |
| Media | `node_image` / `node_video` / `node_image_model` / `node_video_model` | Separates user-facing inline media (served via session-fenced proxy to Web UI without bloating model context) from model-facing visual attachments |
| Operations | `node_status` / `node_update` | Targeted or fleet-wide health probes, in-flight queue & background job inspection, `operationRef` recovery, and SHA-256 verified self-updates |

## Security Boundaries

* **Loopback by Default**: Both `node-agent` and `BrainHostServer` bind to `127.0.0.1` by default and verify Bearer tokens in constant time; if `--token` is omitted, an ephemeral token is generated and printed to `stderr`.
* **Transport & mTLS**: Supports native HTTPS (`--tls-cert` / `--tls-key`); non-loopback Raft peers require mutual TLS (`raftTls`) fail-closed by default; remote node links require HTTPS or Tailscale `100.64.0.0/10` unless `--legacy-http` is explicitly enabled.
* **Environment & Concurrency Guards**: `--allowlist` mode denies caller-supplied environment variables by default unless explicitly whitelisted via `--allow-env`; nodes enforce FIFO mutation queuing, concurrency caps, and memory budgets.
* **Session & Credential Fencing**: `/nodes` never exposes node tokens, media/result endpoints validate committed session stages, and multi-replica Raft clusters support client-side AES-256-GCM encrypted credential sync (`HECATOS_CREDENTIALS_KEY`) with single-leader CAS OAuth refresh.

For full protocol details and known limitations, see [`ARCHITECTURE.md`](ARCHITECTURE.md), [`FEATURES.md`](FEATURES.md), and [`node-agent/README.md`](node-agent/README.md).

## Repository Layout & Verification

* `control-plane/` — Control plane core (`brain/` Raft-first runtime, `cli/` terminal client, `gateway/` node gateway & tools, `subagents/` orchestration)
* `brain-service/` — Go Raft consensus service (embedded 1-node or static 3–5 node cluster)
* `node-agent/` — Single-binary Go Node Runtime and `gateway-bootstrap` daemon
* `web/` — Vite + React + `@assistant-ui/react` Web console
* `contracts/` — Shared Go / TypeScript HTTP contract fixtures

```bash
# Brain Raft consensus service
cd brain-service && go vet ./... && go test -race -count=1 ./...

# Node Runtime & gateway-bootstrap
cd node-agent && go vet ./... && go test -race -count=1 ./...
./build-all.sh   # Cross-compile 6 static binaries (linux/darwin/windows x amd64/arm64)

# Control plane & 3-node Raft integration tests
cd control-plane && npm ci && npm run typecheck && npm test && npm run test:brain:integration

# Web console
cd web && npm ci && npm test && npm run build
```

<details>
<summary>Documentation Index</summary>

| Document | Topic |
|---|---|
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | Module responsibilities, call chains, and state ownership |
| [`FEATURES.md`](FEATURES.md) | Feature inventory, prerequisites, and known limitations |
| [`node-agent/README.md`](node-agent/README.md) | Full Node HTTP API, idempotency tiers, and recovery semantics |
| [`docs/SESSION_EVENTS.md`](docs/SESSION_EVENTS.md) | Session-isolated receipts, acks, and `session_wait` contract |
| [`docs/SUBAGENTS_DESIGN.md`](docs/SUBAGENTS_DESIGN.md) | Subagent context isolation, monotonic gates, and retirement |
| [`docs/BRAIN_RAFT_PROTOCOL.md`](docs/BRAIN_RAFT_PROTOCOL.md) | Brain Raft protocol, partitions, and Host activation |
| [`docs/BRAIN_DISTRIBUTED_RUNBOOK.md`](docs/BRAIN_DISTRIBUTED_RUNBOOK.md) | Distributed Brain deployment, membership, and verification |
| [`contracts/README.md`](contracts/README.md) | Cross-language Go / TS contract fixtures |
| [`docs/CI.md`](docs/CI.md) | CI scope and local reproduction commands |

</details>

## License

Released under the [Apache-2.0](LICENSE) License.

---

If Hecatos simplifies your multi-machine workflow, consider giving it a **Star** to bookmark it, **Watch Releases** for updates, or open an **Issue / PR** to help shape what comes next.
