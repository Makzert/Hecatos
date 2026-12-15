<!-- README_SYNC: source=b1754c4; updated=2026-12-08 -->
<p align="center">
  <a href="./README.md">English</a> · 简体中文
</p>

<p align="center">
  <img src="docs/assets/hecatos-logo.svg" alt="Hecatos logo" width="112" />
</p>

<h1 align="center">Hecatos</h1>

<p align="center">
  <em>一智，百臂。</em><br />
  <sub>灵感源自希腊神话中的百臂巨人（Hecatoncheires）。</sub>
</p>

<p align="center">
  <strong>让你的 Agent 住在一整片设备网络里，而不是装在某台电脑上。</strong><br />
  面向多设备开发者与工程团队：把局域网或 Tailscale 里的多台电脑组成一张由 Raft 控制平面统一调度的 Agent 设备网格——每台设备只需一个零外部依赖的 Go 静态二进制。
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-blue.svg" alt="License: Apache-2.0" /></a>
  <img src="https://img.shields.io/badge/Go-1.27%2B-00ADD8.svg" alt="Go 1.27+" />
  <img src="https://img.shields.io/badge/Node.js-22%2B-339933.svg" alt="Node.js 22+" />
  <img src="https://img.shields.io/badge/Platforms-Linux%20%C2%B7%20macOS%20%C2%B7%20Windows-555555.svg" alt="Platforms" />
</p>

> 如果你也在多台 Mac / Linux / Windows 机器之间来回切终端传文件，点亮仓库右上角的 **Star**，方便以后回来，也让更多需要多机协同的开发者看到它。

---

## 为什么选择 Hecatos

在单台电脑上跑 Agent 很容易，但一旦工作流跨了台式机、编译机和远端服务器，通常只剩手写 SSH 脚本和手动拷贝文件。Hecatos 把控制平面与节点执行器拆开：

* **单二进制跨 6 平台执行器**：每台成员机器只运行一个 `node-agent` 静态二进制（支持 Linux / macOS / Windows × amd64 / arm64），无需配置 Python 或 Node 环境。
* **断线、切主与重启可恢复**：`node-agent` 内置 SQLite 命令日志与幂等分级，结合控制平面的 Raft 共识，命令执行与大文件传输在网络抖动或进程重启后可对账续传，避免重复执行或丢失结果。
* **一条邀请码安全入网**：通过 `/onboard invite` 生成临时邀请码，在目标机器执行一行命令即可完成二进制下载、配置写入与回连校验；匿名 `/install` 入口默认关闭（返回 `410 Gone`）。
* **单机与集群共用同一套运行轨**：本地单机模式会自动拉起嵌入式 1 节点 Go `brain-service`；多机高可用场景可切换为 3～5 副本静态 Raft 集群，前端与工具层无需改动。
* **19 个受控节点工具**：覆盖命令执行、持久终端会话、交互式后台任务、保留 ACL/xattr/ADS 的文件操作、节点间分块直传、媒体内联展示与有界子代理。

## 架构总览

Hecatos 把多机协同拆成三层：**操作入口 → 控制平面 → 成员设备**。

<p align="center">
  <img src="docs/assets/architecture.jpg" alt="Hecatos 架构总览" width="860" />
</p>

**关键数据流：**
* **命令与长任务**：控制平面下发命令后，短任务直接同步返回；耗时任务自动转为后台运行，由 `node-agent` 写入 SQLite 日志并在结束后通知控制平面，断线或切主后可对账恢复。
* **跨节点文件传输（`node_transfer`）**：分块在控制平面内存中直接转发（带 SHA-256 校验与断点续传），不在控制端落盘，也不占用大模型上下文。
* **媒体与大输出分离**：图片、视频通过会话围栏代理直接流向 Web UI 内联展示；超长命令输出支持分页按需读取，避免撑爆上下文窗口。

## 快速开始

### 前置条件

* **Go 1.27+**（构建/运行 `brain-service` 与 `node-agent`）
* **Node.js 22+**（运行 `control-plane` 控制平面与 `web` 控制台）
* **模型凭据**：控制平面沿用 `~/.pi/agent/auth.json`（支持 `openai-codex` OAuth、`deepseek` API key 等）与 `~/.pi/agent/models.json`

### 1. 安装依赖并启动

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

### 2. 配置或接纳节点

如果已有手动部署的节点，可写入 `~/.pi/agent/nodes.json`（读取优先级：`$HECATOS_NODES_CONFIG` → `$PI_NODES_CONFIG` → `~/.pi/agent/nodes.json` → 显式开启 `HECATOS_ALLOW_CWD_NODES_CONFIG=1` 时的 `<项目>/.pi/nodes.json`），最小示例见 [`node-agent/nodes.example.json`](node-agent/nodes.example.json)：

```json
{
  "nodes": [
    { "name": "build-mac", "url": "http://100.101.20.30:18789", "token": "<secret>", "transport": "tailscale" }
  ]
}
```

更推荐直接用**邀请码**一键接纳新设备：在 CLI 输入 `/onboard invite`，或在 Web 控制台右侧 **Nodes** 面板点击 **New Invite**（内置端口 `9200`；独立常驻守护进程 `gateway-bootstrap` 默认端口 `8888`）：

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

### 3. 验证运行

```text
/nodes                        # 探测全部节点健康状态（hostname / os/arch / 版本 / uptime）
"用 build-mac 执行 uname -a"   # Agent 自动调用 node_exec
```

## 日常使用

节点上线后，可以直接在终端 CLI 或 Web 控制台用自然语言调度任意设备，也可以用命令行单次执行：

* **指定机器跑命令或构建**：`“在 linux-build 的 ~/repo 下跑一下 cargo test”`
* **跨机器直接传文件**：`“把 linux-build 上的 dist/ 目录同步到 build-mac 的 ~/releases”`
* **长耗时与后台任务**：超时未结束的命令会自动转为后台运行，进度实时折叠展示，完成后自动通知当前会话（断线或切主后可恢复）。
* **多机并行巡检**：`“并行检查所有在线节点的磁盘剩余空间和 Go 版本”`
* **非交互单次执行与 MCP 暴露**：

```bash
# Run one prompt non-interactively and exit
hecatos -p "Check disk usage on all nodes"

# Pick a specific model or resume an existing session
hecatos -m deepseek/deepseek-chat --session <id>

# Expose Gateway MCP (/mcp) without Brain for external MCP clients
hecatos --gateway-only --port 9080
```

单次执行请使用空闲会话。CLI 将已提交的最终回答一次性写入标准输出。断线后若无法核实回答属于本次输入，会以非零状态退出。中断本地等待后，远端任务仍可能运行。

**常用交互式斜杠命令：**
* `/nodes` — 探测并列出所有已配置节点状态
* `/onboard [status|start|stop|invite|revoke <code>]` — 管理节点接入服务与邀请码
* `/models` / `/model <provider/id>` — 查看或切换当前会话模型
* `/sessions` / `/use <id>` / `/new` — 查看、切换或新建会话
* `/mcp [status|on|off]` — 查看或热开关 `/mcp` 端点
* `/steer <text>` / `/abort` — 在流式输出中追加引导或中止当前轮次

## 节点工具一览（共 19 个）

由 `17` 个 `node_*` 工具 + `session_wait` + `subagent` 组成：

| 类别 | 工具 | 说明 |
|---|---|---|
| 执行与任务 | `node_exec` / `node_bg` / `node_session` | 同步执行与自动转后台长任务（支持 `\r` 进度条折叠、`/bg/read` 与 `/bg/write` 交互 I/O、分页读取大输出 `resultRef`）；支持 Unix/Windows 持久 `cwd`/`env` 会话与 `{ program, args }` 无 shell 直通 |
| 会话与编排 | `session_wait` / `subagent` | 当前会话等待后台工具回执或超时；派发 1～4 个隔离上下文子代理执行并行只读调研或单机有界操作 |
| 文件 | `node_read` / `node_write` / `node_edit` / `node_list` / `node_fs` | 读取、原子写、精确编辑、列目录与 `stat`/`rm`/`mv`/`cp`，保留权限与 ACL/xattr/ADS，支持大结果分页与节点侧变更排队 |
| 传输 | `node_upload` / `node_download` / `node_transfer` | 分块校验（SHA-256）与断点续传；目录逐文件提交并跳过未变化文件，中途失败可能保留已完成的变更 |
| 媒体 | `node_image` / `node_video` / `node_image_model` / `node_video_model` | 区分“展示给用户”（经会话围栏代理在 Web UI 内联播放，不占模型上下文）与“传给模型”（视觉附件与元数据） |
| 运维 | `node_status` / `node_update` | 单节点定向或全量健康探测、查看在途队列与后台任务、待核实操作恢复（`operationRef`），以及经 SHA-256 校验的安全自升级 |

## 安全边界

* **默认仅回环监听**：`node-agent` 与 `BrainHostServer` 默认绑定 `127.0.0.1` 并使用 timing-safe Bearer token 校验；未指定 `--token` 时自动生成临时密钥并输出至 `stderr`。
* **传输加密与显式降级**：支持原生 `--tls-cert` / `--tls-key` HTTPS；非回环 Raft 通信默认强制双向 mTLS（fail-closed）；跨机默认要求 HTTPS 或 Tailscale `100.64.0.0/10`，明文 HTTP 必须显式传入 `--legacy-http`。
* **环境变量与并发隔离**：`--allowlist` 模式下默认拒绝调用方传入的环境变量，仅放行 `--allow-env` 白名单键；节点内建 FIFO 变更队列与并发/内存上限保护。
* **会话与 MCP 围栏**：`/nodes` 不返回节点 token，媒体与结果接口校验已提交会话阶段；多副本 Raft 集群配置 `HECATOS_CREDENTIALS_KEY` 后启用 AES-256-GCM 密文凭据同步与单 Leader CAS OAuth 刷新。

完整协议细节与已知限制见 [架构说明](ARCHITECTURE.md)、[功能清单](FEATURES.md) 与 [`node-agent/README.md`](node-agent/README.md)。

## 仓库结构与开发验证

* `control-plane/` — 控制平面核心（`brain/` Raft-first 运行时、`cli/` 终端入口、`gateway/` 节点网关与 工具、`subagents/` 子代理编排）
* `brain-service/` — Go Raft 分布式共识服务（支持单机嵌入式 1 节点与 3～5 副本集群）
* `node-agent/` — 单进程 Go Node Runtime 与 `gateway-bootstrap` 守护进程
* `web/` — Vite + React + `@assistant-ui/react` Web 控制台
* `contracts/` — Go 与 TypeScript 互认的 HTTP 协议契约 fixtures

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
<summary>文档索引</summary>

| 文档 | 内容 |
|---|---|
| [`ARCHITECTURE.md`](ARCHITECTURE.md) | 模块职责、调用链、状态归属与边界 |
| [`FEATURES.md`](FEATURES.md) | 当前版本功能清单、部署前提与已知限制 |
| [`node-agent/README.md`](node-agent/README.md) | 节点全部 HTTP API、幂等性分级与恢复语义 |
| [`docs/SESSION_EVENTS.md`](docs/SESSION_EVENTS.md) | 会话隔离回执、接收确认与 `session_wait` 契约 |
| [`docs/SUBAGENTS_DESIGN.md`](docs/SUBAGENTS_DESIGN.md) | 子代理隔离上下文、单调权限门禁与受管退役状态机 |
| [`docs/BRAIN_RAFT_PROTOCOL.md`](docs/BRAIN_RAFT_PROTOCOL.md) | Brain Raft 协议、网络分区边界与 Host 激活 |
| [`docs/BRAIN_DISTRIBUTED_RUNBOOK.md`](docs/BRAIN_DISTRIBUTED_RUNBOOK.md) | 分布式 Brain 部署、成员管理与验收说明 |
| [`contracts/README.md`](contracts/README.md) | Go / TS 两端互认契约 fixture 机制 |
| [`docs/CI.md`](docs/CI.md) | CI 检查范围与本地复现命令 |

</details>

## 许可证

采用 [Apache-2.0](LICENSE) 许可证开源。

---

如果这个项目解决了你的多设备协同问题，欢迎点一个 **Star** 收藏，也可以开启 **Watch Releases** 或直接提交 **Issue / PR** 参与改进。
