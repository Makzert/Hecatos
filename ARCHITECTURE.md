# Hecatos 架构说明

本文描述当前代码基线的模块职责、关键调用链与状态归属。对应功能边界与限制见 [功能清单](FEATURES.md)。

## 1. 运行架构

```text
Thin Clients (shared AG-UI REST + SSE protocol)
  ├─ control-plane/bin/ + cli/         极简原生终端 CLI（bin/hecatos.mjs + hecatos-cli.ts + cli-args.ts + cli-commands.ts）
  └─ web/                              Vite + React + @assistant-ui/react 极薄 Web 控制台
                                         │ HTTP + AG-UI SSE
                                         ▼
Control Plane (control-plane/ — Native Raft-first, 0 Pi SDK patches)
  ├─ runtime/tool-contract.ts          独立工具契约 HecatosToolDefinition / HecatosToolRegistry / HecatosToolContext
  ├─ hecatos-context.ts                 注入 Hecatos 设备网格身份词汇与回执规则
  ├─ brain/                            原生 Raft-first 运行时、阶段提交协议与 HTTP/AG-UI 服务
  │    ├─ llm-provider.ts              LlmProvider 接口 + 无补丁 @earendil-works/pi-ai 适配
  │    ├─ credentials/                 AES-256-GCM 凭据加解密（crypto.ts）、本地文件锁凭据（file-store.ts）与 Raft 复制凭据（raft-store.ts）
  │    ├─ brain-session.ts             原生 Raft-first BrainSession（配合 untrusted-tags.ts / context-compaction.ts / history-messages.ts）
  │    ├─ host.ts + host-*.ts          ManagedBrainHost（lifecycle / recovery / subagents / nodes / credentials）+ host-server.ts
  │    ├─ ag-ui.ts                     Brain 事件 → AG-UI 规范事件翻译器
  │    ├─ embedded-brain.ts            单机嵌入式 1 节点 Go brain-service 启动与生命周期管理
  │    ├─ http-stage-store.ts          统一 HttpStageStore（对接单机/集群 Go brain-service Raft v2）
  │    └─ replica-runtime.ts / stage-coordinator.ts / committed-projection.ts / applied-feed.ts
  ├─ subagents/                        1~4 隔离上下文有界子代理（readonly / act）
  │    ├─ tool.ts / policy.ts / gate.ts / types.ts / semaphore.ts / utf8.ts / detached-context.ts
  │    └─ managed-runner.ts + managed-reconcile.ts
  └─ node-gateway.ts                   单实例服务装配、会话生命周期、工具注册
       ├─ gateway/runtime.ts           组合 commands / watchers / media / onboarding / execution
       ├─ gateway/tools/               17 个 node_* 工具 + session_wait（加 subagent 共 19 个）
       ├─ gateway/command-lanes.ts     每节点双优先级车道（4:1 公平+express 保底）、journal 序号、早释放与 409 槽位结算屏障
       ├─ gateway/execution.ts         exec / session / bg（含 /bg/read、/bg/write、exec-argv-v1、pwsh-v1）与自动转后台
       ├─ gateway/transfer.ts          transfer-v2 分块上传/下载与节点间直传（/start 早释放+提交排队）
       ├─ gateway/recovery.ts + transfer-recovery.ts  已确认未验证操作的观察与恢复
       ├─ gateway/watchers/            纯内存 BG watcher（经 Raft stage 确定性恢复）、格式化与按会话隔离投递链
       ├─ gateway/onboarding/          内嵌 HTTP 引导服务、配置事务锁与邀请码签名
       └─ gateway/node-client.ts       传输校验（https/tailscale/legacy-http）→ 错误分类与纯只读重试 → Bearer HTTP

                                         │ HTTP + Bearer Token
                                         ▼

Node Runtime (node-agent/ — 单进程 Go 静态二进制，零外部依赖)
  main.go + runtime_state.go           配置、单实例 instance.lock、结构化 nodeRuntimeState 容器、journal/GC 初始化、HTTP 监听与退出
    └─ http_server.go + http_contract.go + auth.go（重型执行路由 32 并发信号量保护）
         ├─ exec_runtime.go + exec_cmd.go + managed_command.go + job.go
         ├─ session.go / background.go + bg_output.go + bg_io.go
         ├─ fs_handlers.go + atomic_write.go + write_lock.go + text_encoding.go + text_file_budget.go
         ├─ transfer.go + transfer_upload.go + transfer_download.go + transfer_budget.go
         ├─ journal.go + journal_queries.go + journal_http.go
         ├─ result_store.go + result_capture.go + result_capture_session.go + result_http.go
         └─ node_lifecycle.go / media.go / uninstall.go
              └─ 平台适配：shell_* / acl_* / xattr_* / atomic_write_* / runtime_lock_*

独立接入守护进程：node-agent/gateway-bootstrap/（main.go + config.go + handlers.go）
分布式共识服务：brain-service/（Go Raft v2，静态 1/3/5 投票副本，单一权威 FSM + 持久日志/快照）
跨语言契约基线：contracts/（fixtures/ 响应探针 + ssrf-vectors.json + onboarding-vectors.json 双端安全与引导契约）
```

控制平面决定“在哪台设备做什么、何时恢复”；成员设备只负责单机执行、原子文件操作、本地命令日志与持久化结果存储。单机与多副本集群共用同一套 `ManagedBrainHost` + `BrainSession` + `StageCoordinator` + `HttpStageStore` + Go `brain-service` 执行管道（单机 `--local` 模式由 `embedded-brain.ts` 自动拉起嵌入式 1 节点 Go Raft）。

## 2. Go 模块职责

### 2.1 `node-agent/`（同一 `package main`，按职责分文件）

| 文件 | 职责 |
|---|---|
| `main.go` / `runtime_state.go` | CLI 参数解析、单实例 `instance.lock`、实例级 `nodeRuntimeState`（路径写锁、字节预算池、上传/下载注册表与 shell 会话注册表）、SQLite journal 与结果 GC 协程、HTTP 启动与优雅退出（树杀在途任务） |
| `http_server.go` / `http_contract.go` / `auth.go` / `mutation_queue.go` | 路由注册、节点 FIFO 独占变更队列（`mutation-queue-v1`、`queueWaitMs`/`queuedMs`、停机/升级排空）、32 槽位重型执行并发上限、Bearer token timing-safe 校验、`--allowlist` 与 fail-closed `--allow-env` 校验 |
| `exec_runtime.go` / `exec_cmd.go` / `managed_command.go` | shell / 严格 argv 模式解析、命令构造、管道管理、同步执行与输出采集 |
| `job.go` | 前台与后台共享的统一任务索引、状态查询、整树取消与终态回收 |
| `session.go` | 持久化 cwd/env 会话（一次性 shell + meta 标记回传） |
| `background.go` / `bg_output.go` / `bg_io.go` | 后台任务注册、UTF-8/多编码环形输出缓冲、`/bg/read` 游标分页、`/bg/write` 有序标准输入写入、终态落账与 256 条热缓存驱逐 |
| `fs_handlers.go` / `atomic_write.go` / `write_lock.go` | 路径归一化、哈希冲突检查、`read/write/edit/list/stat/rm/mv/cp`、私有临时文件 + fsync + 原子替换、路径级写锁 |
| `text_encoding.go` / `text_file_budget.go` / `shell_profile.go` | 多源编码转码（`auto` / `utf8` / `utf16le` / `utf16be` / `gbk` / `gb18030`）、文本读取预算与 Windows UTF-8 shell profile |
| `transfer.go` / `transfer_upload.go` / `transfer_download.go` / `transfer_budget.go` | transfer-v2 分块随机读写、范围合并、断点续传、并发配额、30 分钟空闲过期清理与 journal 对账 |
| `journal.go` / `journal_queries.go` / `journal_http.go` | SQLite 命令日志（`commands.sqlite3`）、操作幂等分级（`idempotency-class-v1`）、顺序校验、replay/resume/reconcile 与 epoch 围栏 |
| `result_store.go` / `result_capture.go` / `result_capture_session.go` / `result_http.go` | 32 KiB 模型预算信封、大结果流式落盘分块、`/result/status` & `/result/read` 按字节分页与默认 1 GiB 容量 GC |
| `node_lifecycle.go` / `media.go` / `uninstall.go` | `/health` 能力通告、SHA-256 自升级替换与重启、5 分钟签名媒体票证 Range 流、卸载计划与执行 |
| 平台后缀文件 | Unix/Windows 进程树（`setsid` / Job Object）、原子替换、ACL/xattr/ADS 保留、单实例文件锁 |

### 2.2 `node-agent/gateway-bootstrap/`

| 文件 | 职责 |
|---|---|
| `main.go` | 守护进程入口与参数解析（`:8888`） |
| `config.go` | `nodes.json` 读写、零端口平台原生 OS 锁事务（Linux 抽象 socket / Windows 命名管道 / macOS `link(2)` 活体探针）、传输策略校验 |
| `handlers.go` | 邀请码严格有界限流（4096 上限 + `__overflow__` 桶）、`/i/<invite>` 安装脚本渲染、流式 `/binary/` 下载（`http.ServeContent`）与 `/register` IPv6/HMAC 自动回验 |

### 2.3 `brain-service/`

| 文件 | 职责 |
|---|---|
| `cmd/brain-service/main.go` / `bootstrap.go` / `service.go` / `http.go` | 静态 1/3/5 节点 Raft 副本启动（支持单机 `:0` 零端口绑定与 HTTP TLS/mTLS）、HTTP API（阶段提交、恢复视图、applied 增量流、归档回收、节点注册表、只读成员查询） |
| `fsm.go` / `types.go` / `canonical.go` / `clone.go` | 确定性状态机、CoW 浅拷贝分支与免长锁流式 `FSM.Snapshot()`、`LastEventIndex` 心跳游标 |
| `activation.go` / `command_slots.go` / `stage_preconditions.go` / `compaction.go` | 进程专属 Host activation、Leader 单调授时逻辑租约与 3 分支 CAS 自愈、$O(1)$ 全局命令槽与增量 `preconditionIndex`、确定性 5 规则 `compact_history`（含 `RetiredHostTerms`、`runtime:mcp-exec:*` 与 `runtime:mcp-ctrl:*` 回收） |
| `nodes.go` / `credentials.go` / `tls.go` | Raft 复制节点清单与邀请码（`NodesMigrated` 防复活）、Raft 复制加密模型凭据注册表（`credentials-registry-v1`，不透明密文 + 上限保护）、`tlsRaftStreamLayer`（5 秒握手超时 + 非回环 fail-closed 校验）与 HTTP TLS/mTLS 配置构建 |
| `cluster_config.go` / `replica_status.go` | 静态成员目录、真实配置提交索引、能力通告与副本同步状态 |

## 3. TypeScript 控制平面与前端职责

| 路径 | 职责 |
|---|---|
| `control-plane/runtime/tool-contract.ts` | 框架无关的工具契约（`HecatosToolDefinition` / `HecatosToolRegistry` / 扁平 `HecatosToolContext`） |
| `control-plane/brain/llm-provider.ts` + `credentials/` | `LlmProvider` 抽象 + 无补丁 `@earendil-works/pi-ai` 适配；`credentials/` 提供 AES-256-GCM 加解密、OS 原生文件锁凭据库与 Raft 复制凭据库 |
| `control-plane/brain/brain-session.ts` + `untrusted-tags.ts` / `context-compaction.ts` / `history-messages.ts` | 原生 Raft-first `BrainSession`、未授信远端标签消毒、双块防洗白上下文压缩与历史消息转换 |
| `control-plane/brain/host.ts` + `host-{lifecycle,recovery,subagents,nodes,credentials,server}.ts` + `ag-ui.ts` | `ManagedBrainHost`（Raft 节点注册表与凭据同步投影、AppliedFeed 事实消费、定期 `compact_history`、MCP 槽位对账）、AG-UI SSE、`/nodes`、`/onboard/*`、`/mcp` 与 `/sessions/:id/media` |
| `control-plane/brain/mcp-fencing.ts` + `tls-fetch.ts` | 集群 `/mcp` `runtime:mcp-exec:<node>`（及受 `mcp-ctrl-compaction-v1` 门控的 `runtime:mcp-ctrl:<node>`）Raft 槽位围栏、可取消 `withMcpNodeLock`（与 `node_exec` 轮询解耦严守 55s MCP 契约）与自动对账器；基于 `node:https` 的私有 CA 信任 `fetch` |
| `control-plane/brain/embedded-brain.ts` / `http-stage-store.ts` / `replica-runtime.ts` | 单机嵌入式 1 节点 Go `brain-service` 启动器、统一 `HttpStageStore`、`ReplicaRuntime` 自动续租（4s/15s TTL）与失活租约自愈接管 |
| `control-plane/bin/hecatos.mjs` + `cli/` (`hecatos-cli.ts` / `cli-args.ts` / `cli-commands.ts`) | 极简原生终端 CLI（跨平台 `hecatos` 二进制入口、参数解析、单机内置 Host + 集群切主重连 + 交互斜杠命令） |
| `control-plane/node-gateway.ts` + `gateway/` | 单实例服务图、18 个网关工具、command-lanes、transfer-v2、恢复编排、BG watcher 与 onboarding |
| `control-plane/subagents/` | `subagent` 工具、单调权限门禁（含受限 `allowedNodes` 拦截无参数 `node_status({})`）、隔离上下文与无模型快速对账/接管 |
| `web/` | Vite + React + `@assistant-ui/react` 极薄 Web 控制台（`ExternalStoreRuntime` + 可信 `allowedPeerOrigins` 故障切换） |

架构约束由 `gateway/architecture.test.ts` 自动化守卫：
- 所有 `gateway/` 生产模块禁止反向导入 `node-gateway.ts`
- `gateway/` 内禁止循环依赖
- 工具注册清单与顺序固定为 17 个 `node_*` + `session_wait`（加 `subagent` 共 19 个）

## 4. 关键调用链

### 4.1 普通命令（自动转后台）
1. `node_exec` 解析目标节点并检查能力。
2. 无 `sessionId` 时通过 `/bg/start` 启动一次任务（受管模式下先提交 `node_request` stage 至 Raft），在同步等待预算内轮询 `/bg/status`。
3. 预算内完成则同步返回结果并抑制重复通知；超出预算则交由 `watchers.bg` 持续观察，终态经 `postEvent` 按原会话隔离投递。
4. 在子代理会话中，`node_exec` 强制同步自清理模式，超时或中断时经脱离 ALS 的 `/job/cancel` 终止远端任务，不留存后台 watcher。

### 4.2 文件变更与大文件传输
`工具 → command-lanes → node-client → HTTP/journal → fs_handlers 或 transfer-v2 → 临时文件/SHA-256/ACL·xattr·ADS → 原子替换`。

### 4.3 受管 Brain 恢复
每次副作用请求前先通过 `StageCoordinator` 提交精确的 `node_request`（含目标 URL、路径、序列化请求体与 `journalEpoch`）。网络中断或切主导致结果未知时，会话进入恢复态，模型先通过 `node_status({ operationRef })` 只读核实，再决定 `adopt` / `retry`（原字节+原 epoch）或 `cancel`，绝不盲目重放。

## 5. 状态归属与恢复边界

| 状态 | 所在位置 | 恢复边界 |
|---|---|---|
| 节点清单与接入配置 | 受管 Brain 模式下由 `brain-service` Raft 唯一权威复制（通过同步投影缓存喂给 `nodes-config.ts`，`NodesMigrated` 防删光复活）；独立 `--gateway-only` 与独立 `gateway-bootstrap` 使用本地 `nodes.json` | 切主后新 Leader Host 在开执行门前从 Raft 预热节点清单与邀请码，并通过 `AppliedFeed` 增量同步；本地模式由零端口平台原生 OS 锁协调写入 |
| BG watcher 与 pendingStarts | 控制平面进程内存（由 Raft `node_request`/`tool_result` 重建） | 崩溃/切主后由 `watchers.restoreConfirmed()` 从 Raft 阶段确定性还原轮询与抑制集 |
| 命令日志与持久结果 | 节点 `--state-dir/commands.sqlite3` | 重启将未完成命令标为 `unknown`，不伪造成功；已完成结果保留供分页查询 |
| Brain 会话历史与队列 | `brain-service` Raft 日志与快照（单机嵌入式 1 节点与集群同源） | 唯一权威持久化 FSM；切主后由新 Leader Host 热接管完整历史并还原确认状态 |
| shell 会话、job 索引、传输句柄 | 节点进程内存 | 不跨节点进程重启存活；历史事实与中断状态从 SQLite journal 查询 |

## 6. 回归验证命令

```sh
(cd brain-service && go vet ./... && go test -race -count=1 ./...)
(cd node-agent && go vet ./... && go test -race -count=1 ./...)
(cd control-plane && npm run typecheck && npm test && npm run test:brain:integration)
(cd web && npm test && npm run build)
```
