# node-agent — Node Runtime（设备网络成员端）

Hecatos 设备网络的成员端：**大脑（模型、路由、策略）全部在控制平面，本机只运行这一个零外部依赖的 Go 静态二进制。**

源码职责分区见 [架构说明](../ARCHITECTURE.md)，当前版本实际支持的工具、部署前提与限制见 [功能清单](../FEATURES.md)。

```text
┌─ Hecatos（控制平面）────────────┐      ┌─ 成员设备 ────────────────────────┐
│ Hecatos Orchestrator + Gateway  │ HTTP │ Node Runtime（单进程 Go 二进制）   │
│   node_exec / node_read         │ token│   exec / read / write / edit      │
│   node_image / node_video       │──────►   fs / transfer-v2 / media        │
│   node_session / node_bg (+I/O) │      │   sessions / bg / job / health    │
│   node_fs + node_transfer       │      │   SQLite journal + result store   │
│   + /nodes /onboard             │      │                                   │
└─────────────────────────────────┘      └───────────────────────────────────┘
```

## 新机器一行命令接入（邀请码）

控制端（本机）在 Hecatos CLI 里：

```text
/onboard start             # 启动局域网 bootstrap server（默认 :9200）；装了 gateway-bootstrap 可跳过
/onboard invite            # 生成邀请码 → 得到一行命令发给新机器
```

新机器（连上同一局域网或 Tailnet）终端执行 `/onboard invite` 生成的固定指纹命令（默认启用 **HTTPS + SPKI/证书 SHA-256 固定 + 内嵌二进制 SHA-256 校验**）：

```bash
# macOS / Linux（HTTPS + SPKI 指纹固定，LAN 兼容模式）:
curl -fsS -k --pinnedpubkey 'sha256//<SPKI_PIN>' https://192.168.x.x:9200/i/CLAM-XXXXXX | bash -s -- --legacy-http

# Tailscale 模式（节点需已安装并登录 Tailscale）:
curl -fsS -k --pinnedpubkey 'sha256//<SPKI_PIN>' https://100.x.y.z:9200/i/CLAM-XXXXXX | bash -s -- --tailscale
```

```powershell
# Windows（PowerShell 5.1 / 7+，无需管理员；命令中内嵌证书 SHA-256 固定指纹）:
powershell -ExecutionPolicy Bypass -Command "..."   # 由 /onboard invite 或 gateway-bootstrap 启动日志输出
```

> 若仅用于封闭测试环境而确需明文 HTTP 引导，须显式为 `gateway-bootstrap` 传入 `--allow-insecure-http`（或环境变量 `HECATOS_ONBOARD_ALLOW_INSECURE_HTTP=1`）；默认始终开启 HTTPS 并自动在 `nodes.json` 同目录生成与轮换 `onboarding-tls.{crt,key}`（支持 `--tls-cert` / `--tls-key` 或 `HECATOS_ONBOARD_TLS_CERT` / `HECATOS_ONBOARD_TLS_KEY` 自定义证书）。
>
> `install.sh` / `install.ps1` 在写入目标二进制之前会强制校验平台二进制与服务器渲染的 `{{SHA256_*}}` 校验和一致，任何缺失或篡改均 fail-closed 中止。

自动完成：检测 OS/架构 → 下载单个 Go 静态二进制 → token 生成/复用 → 安装自启动（macOS LaunchAgent / Linux systemd / Windows 计划任务）→ 注册到网关并校验连通性 → 桌面环境自动打开欢迎页。**零 Node.js 依赖、零手动配置。**

匿名 `/install` 和 `/install.ps1` 已停用并返回 HTTP `410 Gone`，所有安装与资产下载均必须携带有效邀请码（`/onboard revoke <码>` 可随时吊销）。

## 组件

| 文件 | 位置 | 作用 |
|---|---|---|
| `main.go` + `http_server.go` + 同包模块 | 每台远端机器 | **Go 版执行端（唯一实现）**；构建为 `node-agent-{linux,darwin,windows}-{amd64,arm64}[.exe]` |
| `gateway-bootstrap/` | 控制端常驻 | 独立 Go 引导守护进程（默认 `--port 8888`，可配置端口），支持控制面离线时接纳新设备 |
| `VERSION` + `build-all.sh` + `scripts/sign-update.mjs` | — | 单一基础版本号真源（`//go:embed VERSION`）、原子暂存构建 6 平台二进制并同步生成 `manifest.json`（注入 `-X main.version`/`buildSeq`/`buildStamp`），支持构建期通过 `HECATOS_OFFLINE_SIGNING_KEY_FILE` 离线签发 v3 `.sig` sidecar |
| `install.sh` / `install.ps1` | — | Unix / Windows 一键接入脚本模板 |
| `../control-plane/node-gateway.ts` | `../control-plane/` | Hecatos 网关组合入口，注册 `node_*` 工具、`session_wait`、`/nodes` 与 `/onboard` |
| `nodes.json` | `~/.pi/agent/nodes.json` | 控制平面节点配置（优先级：`$HECATOS_NODES_CONFIG` → `$PI_NODES_CONFIG` → `~/.pi/agent/nodes.json`；仅当显式设置 `HECATOS_ALLOW_CWD_NODES_CONFIG=1` 时才回退读取 `<项目>/.pi/nodes.json`） |

## 快速开始（手工启动）

### 1. 在远端机器启动 `node-agent`

```bash
scp node-agent-linux-amd64 user@host:~/
ssh user@host "chmod +x ~/node-agent-linux-amd64 && ~/node-agent-linux-amd64 --port 18789 --host 0.0.0.0 --token <secret>"

# 启用 HTTPS（可选，支持环境变量 NODE_AGENT_TLS_CERT / NODE_AGENT_TLS_KEY）
ssh user@host "~/node-agent-linux-amd64 --port 18789 --host 0.0.0.0 --token-file /etc/node-agent.token --tls-cert /etc/hecatos/node.pem --tls-key /etc/hecatos/node-key.pem"

# 只允许特定命令（fail-closed，不配默认放行全部；开启 --allowlist 时默认仅允许 argv 模式 program+args，拒绝 shell command 与 /session/*，并默认拒绝所有调用方 env 覆盖；未配合 --root 时自动降级为只读文件模式并在 stderr 输出 WARNING，所有 8 个文件写入/上传端点固定返回 HTTP 403）
ssh user@host "~/node-agent-linux-amd64 --port 18789 --token <secret> --root /srv/app --allowlist '/usr/bin/uname,/usr/bin/sw_vers'"

# 兼容旧脚本：--allow-unrooted-allowlist 可静默上述迁移 WARNING（文件写入/上传端点仍返回 403）
ssh user@host "~/node-agent-linux-amd64 --port 18789 --token <secret> --allowlist '/usr/bin/uname' --allow-unrooted-allowlist"

# 如需兼容传统 shell command 模式与 Unix /session/*，显式加 --allowlist-allow-shell（不推荐，Windows /session/* 与 powershell/pwsh 仍始终禁止）
ssh user@host "~/node-agent-linux-amd64 --port 18789 --token <secret> --root /srv/app --allowlist 'uname,date' --allowlist-allow-shell"

# 如需在 --allowlist 模式下显式放行少量安全环境变量（默认全部拒绝，危险变量如 SHELLOPTS/PS4/LD_PRELOAD/GIT_SSH 始终禁止）
ssh user@host "~/node-agent-linux-amd64 --port 18789 --token <secret> --root /srv/app --allowlist '/usr/bin/uname' --allow-env 'LC_ALL,TZ'"

# 强制校验自更新二进制的 v3 平台+单调防降级/防重放 Ed25519 签名（推荐生产启用，支持 64 位 hex 或 base64 公钥，也支持环境变量 HECATOS_UPDATE_PUBKEY；启用后 /health 通告 update-signature-v3）
ssh user@host "~/node-agent-linux-amd64 --port 18789 --host 0.0.0.0 --token-file /etc/node-agent.token --update-pubkey <hex-or-base64-pubkey>"

# 离线签发 v3 更新签名 sidecar（仅 CI/发布机持有私钥；Gateway 运行期永不持私钥）
node node-agent/scripts/sign-update.mjs --binary node-agent-linux-amd64 --key-file /secure/offline-update.key --os linux --arch amd64 --version 0.4.1 --build-seq 1733500000
# 或在 build-all.sh / deploy.sh 构建期通过 HECATOS_OFFLINE_SIGNING_KEY_FILE 自动生成 .sig sidecar（已有签名产物请用 LOCAL_BIN=./node-agent-linux-amd64 ./deploy.sh 直接部署，避免重编不同 BUILD_SEQ）

# 如需强制所有变更与控制端点携带单调 fencing token（多 Host HA 脑裂隔离）
ssh user@host "~/node-agent-linux-amd64 --port 18789 --token <secret> --require-fence"

# 推荐：钉住权威集群 clusterId（自动隐含 --require-fence，拒绝任何其他集群的 fencing token）
ssh user@host "~/node-agent-linux-amd64 --port 18789 --token <secret> --fence-cluster-id prod-cluster-1"
```

> 不给 `--token` 会在启动时生成一个随机 token 并打印到 stderr（重启会变），生产建议配合 `--token-file` 使用。
>
> **安全提示与迁移说明**：为避免存量仅配置 `--allowlist` / `--allowlist-file` 而尚未配置 `--root` 的节点在升级后启动失败，节点将以只读文件模式正常启动并在 `stderr` 打印 `WARNING`（所有 8 个文件写入/上传端点 `/write`、`/edit`、`/fs/rm`、`/fs/mv`、`/fs/cp`、`/transfer/upload/*` 均 fail-closed 返回 HTTP `403`，直至显式配置 `--root <dir>`；传入兼容参数 `--allow-unrooted-allowlist` 可静默该迁移警告，但写入端点仍返回 `403`）。同时 `--root` 严禁配置为文件系统或共享根目录（如 Unix `/` 或 Windows `C:\`、`\\server\share`），否则在启动期以退出码 `2` fail-closed 退出。另外，`--allowlist` 校验的是可执行文件路径，而非任意命令参数（例如 `git -c ...`、`find -exec ...` 等参数注入仍可触发子命令执行），请勿将通用解释器或支持任意命令执行参数的多功能工具加入 `--allowlist`；若需约束参数，请封装固定参数的专用包装脚本。

### 2. 本机配置 `nodes.json`

```json
{
  "nodes": [
    { "name": "build-mac", "url": "http://100.101.20.30:18789", "token": "<secret>", "approval": false, "transport": "tailscale" }
  ]
}
```

- `approval: true` → `node_exec` 每次执行前弹确认（子代理自动拒绝变更此类节点）
- `transport: "tailscale"` 只接受 Tailscale `100.64.0.0/10`（严格排除 `100.100.100.0/24` 云元数据段）或 `fd7a:115c:a1e0::/48` / `*.ts.net` MagicDNS；引导 `/register` 对所有非标准数字/十六进制/八进制 IPv4、云 IMDS（含 `100.100.100.0/24`）及跨 peer IP 注册实施 fail-closed 拦截，且**环回 peer（`127.0.0.1` / `[::1]`）仅允许注册环回目标**（勿将 `gateway-bootstrap` 或 onboarding 置于未隔离的本机反向代理之后，避免 `127.0.0.1` 代理绕过或被误拒绝），Tailscale 源地址仅允许注册与其源 IP 一致的 Tailscale 地址
- `transport: "https"` 必须使用 `https://`
- 局域网明文 HTTP 必须显式配置 `transport: "legacy-http"`，`/nodes` 与 `node_status` 会持续提示明文风险

### Tailscale ACL 与节点防火墙

建议在 Tailnet policy 中用 tag 显式限定控制端到节点 18789 端口的访问，并配合节点主机防火墙（UFW / nftables / Windows Defender Firewall / pf）拒绝非 Tailscale 接口访问：

```json
{
  "tagOwners": {
    "tag:hecatos-gateway": ["autogroup:admin"],
    "tag:hecatos-node": ["autogroup:admin"]
  },
  "acls": [
    { "action": "accept", "src": ["tag:hecatos-gateway"], "dst": ["tag:hecatos-node:18789"] }
  ]
}
```

## HTTP API

除 `/media` 签名票证访问外，所有端点均要求 `Authorization: Bearer <token>`。状态修改类命令携带 `commandId`、`streamId` 与正整数 `commandSeq`，在 SQLite journal 中严格按序落账。

| 端点 | 请求体 | 返回 |
|---|---|---|
| `GET/POST /health` | — | `{ ok, version, buildSeq, instanceId, binarySha256, journalEpoch, capabilities, hostname, os, arch, exe, uptime, mode, allowlistCount, addresses, mutationLane, runningBgCount, runningBgJobs }` |
| `POST /exec` | `{ command? \| (program?, args?), env?, stdinData?, sessionId?, cwd?, timeout?, jobId?, sourceEncoding?, shellProfile?, mutationLane?, queueWaitMs?, commandId?, commandSessionId?, streamId?, commandSeq? }` | `{ stdout, stderr, exitCode, timedOut, truncated, reason?, jobId?, queuedMs?, error?, resultRef?, commandId?, commandSessionId? }` |
| `POST /read` | `{ path, startLine?, endLine?, tailLines?, maxBytes?, grep?, isRegex?, caseSensitive?, contextLines?, matchOffset?, offset?, limit?, hash?, sourceEncoding?, text? }` | `{ path, bytes, truncated, encoding, content, offset?, nextOffset?, eof?, startLine?, endLine?, totalLines?, nextLine?, lineNumbered?, tailWindowOffset?, matches?, filesScanned?, matchOffset?, hasMore?, nextMatchOffset?, truncationReason?, partialReasons?, sha256? }`（支持流式行号/`tailLines`、文件与目录内置 `grep` 翻页（`grep-pagination-v1`，`matchOffset` 0–100000）及 UTF-8 对齐字节切片） |
| `POST /write` | `{ path, content, encoding?, sourceEncoding?, expectedSha256?, queueWaitMs?, commandId?, commandSessionId?, streamId?, commandSeq? }` | `{ path, bytes, sha256, queuedMs? }`（冲突返回 409） |
| `POST /edit` | `{ path, edits: [{ oldText, newText }], sourceEncoding?, expectedSha256?, queueWaitMs?, commandId?, commandSessionId?, streamId?, commandSeq? }` | `{ path, applied, sha256, queuedMs? }`（oldText 须唯一、edits 不重叠、二进制拒改） |
| `POST /list` | `{ path }` | `{ path, entries: [{ name, type, size }] }` |
| `POST /session/create` | `{ cwd?, env?, queueWaitMs?, commandId?, commandSessionId?, streamId?, commandSeq? }` | `{ sessionId, cwd, env, queuedMs? }` |
| `POST /session/exec` | `{ sessionId, command? \| (program?, args?), env?, stdinData?, cwd?, timeout?, jobId?, sourceEncoding?, shellProfile?, mutationLane?, queueWaitMs?, commandId?, commandSessionId?, streamId?, commandSeq? }` | 同 `/exec`（无显式 `cwd` 覆盖时自动持久更新会话 `cwd`） |
| `POST /session/state` | `{ sessionId }` | `{ sessionId, cwd, env, createdAt, lastUsed }` |
| `POST /session/close` | `{ sessionId, queueWaitMs?, commandId?, commandSessionId?, streamId?, commandSeq? }` | `{ closed, sessionId, queuedMs? }` |
| `POST /session/list` | `{}` | `{ sessions: [...] }` |
| `POST /bg/start` | `{ command? \| (program?, args?), env?, stdinData?, stdin?, sessionId?, cwd?, timeout?, retention?, ownerId?, sourceEncoding?, shellProfile?, mutationLane?, queueWaitMs?, commandId?, commandSessionId?, streamId?, commandSeq? }` | `{ bgId, jobId, osPid, status, mode, command, cwd, stdin, retention, queuedMs? }` |
| `POST /bg/status` | `{ bgId }` | `{ status, exitCode?, runningMs, stdout, stderr, stdoutHead?, stderrHead?, stdoutTextBytes?, stderrTextBytes?, tailTruncated, outputTruncated, stdin, input, finalizing, resultRef?, resultBytes? }`（终态落账完成前不暴露 `resultRef` 且不生成观察行；终态支持 24 KiB 内联 + 4 KiB 不可变头部预览，避免丢失顶部关键信息） |
| `POST /bg/read` | `{ bgId, cursor?, limit? }` | 按游标分页读取实时输出与 stdin 状态快照（32 KiB 响应预算） |
| `POST /bg/write` | `{ bgId, input?, eof?, inputSeq }` | 向启用 `stdin: true` 的后台任务有序写入文本（最多 16 KiB）及可选关闭标准输入（`eof: true`，允许省略 `input`），按 `inputSeq` 幂等防重 |
| `POST /bg/kill` | `{ bgId, commandId?, commandSessionId?, streamId?, commandSeq? }` | `{ killed, status }`（整树 SIGKILL） |
| `POST /bg/list` | `{}` | `{ jobs: [...] }` |
| `POST /job/cancel` | `{ jobId? \| commandId? }` | `{ jobId, commandId, status, reason, canceled: true, finished, osPid, exitCode? }`（幂等整树取消） |
| `POST /job/status` | `{ jobId? \| commandId? }` | 前台或后台任务的统一状态 |
| `POST /fs/stat` | `{ path, hash? }` | `{ exists, type, size, mode, modifiedAt, sha256? }` |
| `POST /fs/rm` | `{ path, recursive?, queueWaitMs?, commandId?, commandSessionId?, streamId?, commandSeq? }` | `{ removed, path, queuedMs?, journalBypassed? }`（拒绝删 `/` 及配置 `--root` 目录；`SQLITE_FULL` 盘满时经只读前置校验提供紧急清理通道，跨盘仍满无法补记日志时返回 `journalBypassed: "disk_full"`） |
| `POST /fs/mv` | `{ src, dst, queueWaitMs?, commandId?, commandSessionId?, streamId?, commandSeq? }` | `{ moved, src, dst, queuedMs? }`（跨设备/跨 root 自动 copy+delete；拒绝移动或覆盖 `--root` 目录） |
| `POST /fs/cp` | `{ src, dst, recursive?, queueWaitMs?, commandId?, commandSessionId?, streamId?, commandSeq? }` | `{ copied, src, dst, queuedMs? }`（保留 ACL/xattr/ADS） |
| `POST /transfer/upload/start` | `{ path, totalBytes, sha256?, commandId?, commandSessionId?, streamId?, commandSeq? }` | `{ uploadId, totalBytes, sha256, receivedTotal, nextOffset }` |
| `POST /transfer/upload/part` | `{ uploadId, offset, data(base64) }` | `{ offset, received, duplicate, receivedTotal, nextOffset }` |
| `POST /transfer/upload/status` | `{ uploadId }` | `{ totalBytes, sha256, receivedTotal, nextOffset, ranges }` |
| `POST /transfer/upload/commit` | `{ uploadId, queueWaitMs?, commandId?, commandSessionId?, streamId?, commandSeq? }` | `{ path, bytes, sha256, queuedMs? }` |
| `POST /transfer/upload/abort` | `{ uploadId }` | `{ aborted }` |
| `POST /transfer/download/start` | `{ path }` | `{ downloadId, totalBytes, sha256, modifiedAt }` |
| `POST /transfer/download/chunk` | `{ downloadId, offset?, size? }` | `{ data, offset, bytes, last }` |
| `POST /transfer/download/close` | `{ downloadId }` | `{ closed }` |
| `POST /command/head` | `{ streamId }` | `{ streamId, headSeq, nextSeq, journalEpoch, blockedBy? }` |
| `POST /command/status` | `{ commandId, streamId?, commandSeq? }` | 持久化的命令记录（含 `operationClass` / `effectiveClass` / `retry`；活跃 `transfer-upload` 额外附带 `uploadId` 与 `native.uploadId`；已过期返回 410） |
| `POST /command/list` | `{ streamId, fromSeq?, toSeq? }` | `{ streamId, headSeq, commands: [...] }` |
| `POST /command/reconcile` | `{ commandId, reconcileStatus: canceled\|failed, expectedStatus?, reason? }` | 人工核对中断命令（禁止伪造 `succeeded`） |
| `POST /result/status` | `{ resultId }` | `{ resultId, state, totalBytes, contentHash, captureComplete, ... }` |
| `POST /result/read` | `{ resultId, section?, offset?, limit? }` 或 `{ resultId, section?, grep, isRegex?, caseSensitive?, contextLines?, matchOffset?, maxBytes? }` | 分页正文含 `nextOffset`；搜索返回 `matches`、`complete`、`hasMore`、`nextMatchOffset`、`partialReasons` 和有界内容 |
| `POST /media/ticket` | `{ path }` | 签发 5 分钟短期票证与本机可访问地址 |
| `GET/HEAD /media?ticket=...` | — | 凭票证流式输出（支持 Range） |
| `POST /update` | `{ path, sha256, targetVersion?, targetBuildSeq?, signature?, queueWaitMs? }` | 校验已上传新二进制（配置 `--update-pubkey`/`HECATOS_UPDATE_PUBKEY` 时强制要求合法 `targetVersion` 与正整数 `targetBuildSeq >= 1`、校验 `"hecatos-node-agent-update-v3\n<sha256>\n<os>/<arch>\n<targetVersion>\n<targetBuildSeq>"` 的 Ed25519 `signature`，并基于 SQLite `update_watermarks` 单调高水位 `(major, minor, patch, build_seq)` 拒绝任何降级或同序号重放，成功后才推进水位；单文件描述符无跟随防符号链接哈希与暂存）并排空后原子替换重启 |
| `POST /uninstall` | `{ dryRun?, queueWaitMs? }` | 排空并卸载服务与二进制（`dryRun: true` 仅返回计划目标，不进入排空） |

## 节点 3 模式读写变更队列、能力通告与 `--allowlist` 环境变量策略

- **3 模式写者优先读写变更队列（`mutation-queue-v1`）与每会话并发流**：
  - **共享并发默认（省略 `mutationLane` 或 `"concurrent"`）**：文件/会话变更端点（`/write`、`/edit`、`/fs/rm|mv|cp`、`/session/create|close`、`/transfer/upload/commit`）与默认命令执行端点（`/exec`、`/session/exec`、`/bg/start`）获取共享读写租约（`AcquireShared`），无独占锁或排队写者时以零等待并行执行；同路径文件写入仍由 `write_lock.go`（`lockWritePath` / `lockTwoWritePaths`）保证原子串行，`/bg/start` 在共享模式下于返回 HTTP 200 前即释放共享租约（不长期占用锁）。Gateway 在默认模式下在线路 JSON 中省略 `mutationLane` 字段，确保与旧版 `node-agent` 滚动升级 100% 兼容，并通过每会话最多 8 路的池化 `streamId`（`node:<name>:session:<sid>` 及 `:w1..:w7`）实现同节点并行派发。
  - **显式节点级独占（`mutationLane: "exclusive"`，或 `/update`、非 dryRun `/uninstall`）**：写者优先独占租约（`Acquire`），等待在途共享操作排空并阻塞后续新到的共享/独占请求以防写者饥饿；释放独占租约时批量唤醒队首全部连续共享等待者（若队首独占等待者超时或取消，同样立即唤醒其后的共享等待者）；`node_exec` 可通过 `exclusive: true`（或兼容参数 `concurrent: false`）按需启用并携带 `leaseHoldMs`。
  - **紧急旁路（`mutationLane: "detached"`）**：`/exec`、`/bg/start`、`/session/exec` 支持 `mutationLane: "detached"`（对应 `node_exec` 的 `concurrent: true`），即使存在活跃 `exclusive` 独占锁也可立即执行独立只读探针；控制面端点（`/bg/kill`、`/job/cancel`、`/bg/status`、`/health`）永不阻塞在变更队列上。
  - 请求可传 `queueWaitMs`（默认 `5000`，上限 `25000`，`0` 表示不等待立即失败）；排队成功后响应附带 `queuedMs`（不污染持久化 journal）。
  - 队列错误契约：等待超限返回 HTTP `409`（`errorCode: "node_mutation_busy"`，含 `holder` 与客户端中立 `hint`）；等待深度满（默认 32）返回 HTTP `429`（`errorCode: "node_mutation_queue_full"`）；停机（`SIGTERM`/`SIGINT`）、`/update` 与 `/uninstall` 排空窗口内（含 `detached` 通道）统一返回 HTTP `409`（`errorCode: "node_draining"`），拒绝写入脏 journal 记录。
  - `/health` 保持兼容契约，实时暴露 `mutationLane`（`busy`/`queueDepth`/`maxQueueDepth`/`holder?`/`draining?`，其中 `busy` 反映独占持锁或排空状态）、`runningBgCount` 与 `runningBgJobs`（含 `holdsMutationLane`）。
- **持久化单调 Fencing Token 与权威集群钉住（`fencing-token-v1`、`x-hecatos-fence`、`--require-fence`、`--fence-cluster-id`）**：
  - `/health` 的 `capabilities` 通告 `fencing-token-v1`；启动日志按模式打印 `fence: required (cluster=<id>)`、`fence: required` 或 `fence: optional`（`--require-fence` 默认 `false` 以保持直连/独立调用兼容）。
  - 配置 `--fence-cluster-id <clusterId>` 会**自动隐含 `--require-fence`**，仅接受属于该权威 `clusterId` 的 `x-hecatos-fence` 请求头；若传入空值或非法 `<clusterId>`，进程在启动期立即 fail-fast 退出（exit code `2`）。
  - 请求头格式为 `x-hecatos-fence: <clusterId>:<term>:<activationIndex>`：其中 `clusterId` 非空、不含 `:` 与空白/控制字符且长度 ≤ 128；`term` 与 `activationIndex` 必须为纯无符号十进制 ASCII 数字，严格落在 `1..9007199254740991`（与 `brain-service` `MaxSafeInteger` 及 SQLite `int64` 对齐）。
  - 所有 **20 个变更与控制端点**（`/exec`、`/write`、`/edit`、`/fs/rm`、`/fs/mv`、`/fs/cp`、`/bg/start`、`/bg/write`、`/bg/kill`、`/job/cancel`、`/session/create`、`/session/exec`、`/session/close`、`/transfer/upload/start`、`/transfer/upload/part`、`/transfer/upload/commit`、`/transfer/upload/abort`、`/command/reconcile`、`/update`、`/uninstall`）均严格按 **Auth → Method (`POST`) → Fence** 顺序校验，在竞争 `mutationQueue`/执行信号量或写入 command journal 之前拦截陈旧或异集群 Host：
    - 缺失请求头且开启 `--require-fence` 或 `--fence-cluster-id` → HTTP `403`（`errorCode: "fencing_token_required"`，`retryable: false`）；
    - 格式非法或数值越界 → HTTP `400`（`errorCode: "invalid_fencing_token"`，`retryable: false`）；
    - 已配置 `--fence-cluster-id` 且请求头 `clusterId` 不匹配 → 在查询或写入 SQLite/内存水位之前即返回 HTTP `403`（`errorCode: "fencing_cluster_mismatch"`，`retryable: false`），不污染水位且响应中不泄露服务端已钉住的 `clusterId`；
    - 同 `clusterId` 的 `(term, activationIndex)` 落后于 SQLite `fence_watermarks` 持久高水位 → HTTP `409`（`errorCode: "fencing_token_stale"`，`retryable: false`，返回 `clusterId`、`seenTerm`、`seenActivationIndex`）；
    - SQLite 持久化不可用 → HTTP `503`（`errorCode: "command_journal_unavailable"`，`retryable: true`，fail-closed）。
  - 全部只读观测端点（`/health`、`/read`、`/list`、`/fs/stat`、`/bg/status`、`/bg/list`、`/bg/read`、`/job/status`、`/session/state`、`/session/list`、`/command/head`、`/command/status`、`/command/list`、`/result/read`、`/result/status`、`/media`、`/media/ticket`、`/transfer/upload/status`、`/transfer/download/*`）不受 fence 阻塞。
- **结构化执行与 Windows PowerShell 能力**：
  - `exec-argv-v1`：支持 `program` + `args` 严格直调，不经过 shell 解释元字符。
  - `pwsh-v1`：Windows 节点启动时异步探测 PowerShell 7.3+（`pwsh.exe` 支持 `$PSNativeCommandArgumentPassing = 'Standard'`），探测通过后在 `/health` 通告 `pwsh-v1`。
- **`--allowlist` 强制配合 `--root`、默认纯 `argv` 与环境变量 fail-closed 策略**：
  - **无 `--root` 降级只读与 `--root` 根目录拒绝**：启用 `--allowlist` / `--allowlist-file` 而未配置 `--root <dir>` 时，进程保持兼容启动并输出 `WARNING` 提示，但所有 8 个文件变更/上传端点（`/write`、`/edit`、`/fs/rm`、`/fs/mv`、`/fs/cp`、`/transfer/upload/start`、`/transfer/upload/part`、`/transfer/upload/commit`）均统一返回 HTTP `403`（`--allow-unrooted-allowlist` 保留用于静默该迁移警告，写入端点仍返回 `403`）；此外 `--root` 会直接拒绝文件系统根目录（Unix `/` 及 Windows `C:\`、`\\server\share`、`\\?\C:\`、`\\?\UNC\server\share` 等）。
  - 开启 `--allowlist` / `--allowlist-file` 时，默认仅允许结构化 **`argv` 模式**（`program` + `args` 精确路径匹配），`/exec` 与 `/bg/start` 的 shell `command` 模式以及全平台 `/session/create`、`/session/exec` 均返回 `403`。
  - 仅在显式传递 `--allowlist-allow-shell` 时才放开传统 shell `command` 模式（受加固元字符过滤约束，Unix 额外拦截 `\ { } * ? [ ] ~ #`）与 Unix `/session/*`；即使开启该兼容开关，Windows `/session/*` 与 `powershell`/`pwsh` shellProfile 仍始终返回 `403`。
  - 所有模式下（包括开放模式），调用方传入的 `env` 键名均强制校验 `^[A-Za-z_][A-Za-z0-9_]*$`（无条件拦截 `BASH_FUNC_*%%` 等畸形键名，返回 `400`）。
  - 开启 `--allowlist` / `--allowlist-file` 时，默认 **fail-closed 拒绝所有调用方 `env` 覆盖（返回 `403`）**，适用于 `/exec`（shell 与 argv）、`/bg/start` 及 `/session/create`。
  - 仅当运维显式通过 `--allow-env KEY1,KEY2` 白名单声明后才允许对应键名覆盖；且 `--allow-env` 与运行时校验双重拒绝已知高危变量（如 `PATH`、`LD_PRELOAD`、`DYLD_INSERT_LIBRARIES`、`SHELLOPTS`、`PS4`、`BASH_ENV`、`ENV`、`GIT_SSH`、`GIT_SSH_COMMAND`、`NODE_OPTIONS`、`PYTHONPATH`、`NODEFAULTCURRENTDIRECTORYINEXEPATH`、`HOME`、`CDPATH`、`TMPDIR`、`PSMODULEPATH`、`COR_PROFILER`、`CORECLR_PROFILER`、`DOTNET_STARTUP_HOOKS` 等）。
  - **Windows `cmd.exe` CWD 劫持与 BatBadBut 防护**：Windows 子进程构建阶段统一在合并 `spec.env` 后强制注入 `NoDefaultCurrentDirectoryInExePath=1`，且 `cmd` profile 使用绝对路径 `"%SystemRoot%\System32\chcp.com"`，阻断当前工作目录中的同名恶意 `.bat`/`.exe` 劫持；`--allowlist` 下的 `argv` 模式直接拒绝 `.bat`/`.cmd`（含尾部点/空格、NTFS ADS 变体及 Windows `LookPath` 解析结果，返回 `403`），防止 `CreateProcess` 隐式转交 `cmd.exe`。
- **`--root` 内核级路径沙箱（Go 1.26 `*os.Root`）**：
  - 配置一个或多个 `--root <dir>` 后，所有文件读写、编辑、列目录、stat/hash、删除、移动、复制、分片传输与 `/media` 流式访问除继续零容忍符号链接/NTFS junction（返回 `403`）外，全部经由内核目录句柄钉住的 Go 1.26 `*os.Root` 执行，且跨平台扩展元数据均采用内核文件描述符/句柄原子操作（macOS ACL 使用纯 Go `fgetattrlist`/`fsetattrlist` + `ATTR_CMN_EXTENDED_SECURITY`，Linux 使用 FD 级 xattr，Windows 使用 Handle 级安全描述符与 NTFS ADS），从内核层面消除 TOCTOU 路径逃逸与符号链接竞态。
- **进程退出管道超时回收（`WaitDelay=5s` 与 `SIGPIPE` 提示）**：
  - `/exec`、`/session/exec` 与 `/bg/start` 均在子进程上设置 `WaitDelay=5s`。当直接子进程已退出、但未重定向输出的分离后台孙进程（例如直接执行 `nohup server &` 而未配合 `>/dev/null 2>&1` 或日志文件重定向）仍持有继承的 `stdout`/`stderr` 管道时，`node-agent` 会在直接子进程退出 `5s` 后主动关闭读端管道，恢复直接子进程的退出码并释放可能持有的变更租约，避免无限挂起。
  - **注意**：管道关闭后，未重定向的分离孙进程后续再次向已继承的 `stdout`/`stderr` 写入数据时可能会收到 `SIGPIPE` 而终止；启动常驻后台服务请务必显式重定向标准输入输出（如 `nohup server >/path/to/server.log 2>&1 </dev/null &` 或 `>/dev/null 2>&1`）。

## 幂等性分级与恢复边界（`idempotency-class-v1`）

每条状态修改命令在 SQLite journal 中记录静态 `operationClass` 与动态 `effectiveClass`，返回机器可读的 `retry` 策略：

| 分级 | 涵盖操作 | 恢复方式 |
|---|---|---|
| `read-only` | `/read`、`/list`、`/fs/stat`、`/session/state\|list`、`/bg/status\|list\|read`、`/command/*`、`/result/*` | `autoRetry: true` — 可直接重试 |
| `idempotent-mutation` | `/write`、`/edit`、`/fs/cp`、`/transfer/upload/commit` | `queryRecover: true` — 响应丢失先查 `/command/status`；同 `commandId`+请求哈希命中终态直接回放（`replayed: true`），绝不重复执行 |
| `at-most-once` | `/exec`、`/session/exec\|create\|close`、`/bg/start\|kill`、`/fs/rm\|mv` | `reconcileOnly: true` — 禁止盲目重试；经 `/command/reconcile` 显式核对为 `canceled` 或 `failed` |
| `unknown-after-crash` | 节点重启时处于 `accepted`/`running` 的任意命令 | `reconcileOnly: true` — 状态置为 `unknown`，必须核对后才推进流 |

同 `commandId` 若携带不同请求体（`requestHash` 不一致），统一返回 HTTP `409 request_hash_mismatch`，绝不静默复用旧结果。

## 持久结果与按需搜索、分页（`persistent-results-v1`、`result-grep-v1`、`grep-pagination-v1`）

- 所有命令输出从采集源头同步落盘至 SQLite `result_objects`/`result_chunks`，内存预览采用全局 64 MiB `bgTailBytes` 预算 + 4 KiB 不可变 `headPreview` + 24 KiB 终态内联窗口，并在截断时内联展示 `resultRef` 分页指引。
- `result-grep-v1` 在既有持久结果分块上按请求 Context 扫描。每批分块有界读取并在匹配前释放 SQLite rows，初始 section 长度固定；collecting、incomplete 和缺失分块均返回 partial 状态，不会把断开的末行当完整结果。Gateway 在 `node_read({ resultRef, grep })` 通过 capability 门控搜索，旧节点提示按游标分页。
- `grep-pagination-v1` 为 `/read` 与 `/result/read` 的 `grep` 搜索提供按匹配序号续读的 `matchOffset`（`0..100000`）与 `hasMore`/`nextMatchOffset` 游标，支持原子前文上下文回滚、单条匹配重试以及零进展/上限防死循环保护；普通切片读取（`startLine`/`endLine`/`tailLines`/`offset`/`limit`）的 `truncated` 仅反映实际截断（完整返回请求窗口时不误报 `truncated: true`）。
- `read-completeness-v1` 通告目录 grep 解码、文件访问和输出截断的部分结果原因；旧节点的完整性保持 unknown。
- Unix 默认执行环境：open 模式（未启用 `--allowlist`）在进程默认 `PATH` 中追加合法绝对路径的 `$HOME/.local/bin`（剥离空段防止当前目录注入；`--allowlist` 模式不追加用户目录）；当进程继承与调用方显式 `env` 均未设置 `LC_ALL`/`LC_CTYPE`/`LANG` 时自动回退可用 UTF-8 locale（macOS 探测 `C.UTF-8`/`UTF-8`，Linux 探测 `C.utf8`/`C.UTF-8`），避免 BSD `ps` 等工具在 LaunchAgent 环境下输出 `vis(3)` 字节转义乱码。
- Gateway 强制 32 KiB 模型上下文预算；超出部分返回 `resultMode: "reference"` 与稳定 `resultRef: { id }`（同时在头尾预览不超预算时内联呈现头尾摘要 + `resultRef` 指引），按需通过 `/result/read` 分页拉取。
- 按完成顺序保留前台 512 条、BG 256 条、观察 256 条，独立总字节预算 `--result-budget-bytes`（默认 1 GiB），每分钟与发布时自动回收旧终态分块（保留 `expired` 元信息，返回 `410 result_expired`，不删除命令身份）。
- `journal-epoch-v1` 在 `/health` 与命令查询中通告稳定 `journalEpoch`（同库重启不变，换库变更），恢复请求通过 `x-hecatos-journal-epoch` 请求头防跨库误派。

## systemd 示例（Linux）

```ini
# /etc/systemd/system/node-agent.service
[Unit]
Description=node-agent for Hecatos
After=network-online.target

[Service]
ExecStart=/home/user/node-agent-linux-amd64 --port 18789 --host 0.0.0.0 --token-file /etc/node-agent.token
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now node-agent
```
