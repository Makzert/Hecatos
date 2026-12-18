# 当前版本功能清单

本文按当前源码列出已有能力、部署前提与保证边界；模块分工见 [架构说明](ARCHITECTURE.md)。

| 组件 | 当前标识 |
|---|---|
| Node Runtime (`node-agent`) | 基础版本号单一真源 `node-agent/VERSION`（默认 `0.4.0`，`//go:embed VERSION`）；`build-all.sh` 注入 `version`/`buildSeq`/`buildStamp` 并原子生成 6 平台产物与 `manifest.json`，无外部运行时依赖 |
| 控制平面运行时 (`control-plane`) | `@hecatos/control-plane 0.2.0`（原生 Raft-first `BrainSession`，**0 Pi SDK 补丁**，运行时仅依赖无补丁 `@earendil-works/pi-ai 1.10.0`、`typebox` 与 `tsx`） |
| 终端 CLI (`hecatos` / `control-plane/bin/hecatos.mjs`) | 极简原生 `readline` + ANSI CLI，单机自动启动嵌入式 1 节点 Go `brain-service`，集群自动切主重连。`-p` 要求空闲会话，核实提交记录与输入的关联后一次性输出最终回答 |
| Web 控制台 (`web/`) | `@hecatos/web 0.2.0`（Vite + React + `@assistant-ui/react`，消费 AG-UI REST/SSE） |
| `gateway-bootstrap` | `0.1.0`（独立 Go 常驻引导守护进程） |
| `brain-service` | Go Raft v2 分布式共识服务（静态 1/3/5 投票副本） |

## 1. 默认提供的 19 个工具（17 个节点工具 + `session_wait` + `subagent`）

| 工具 | 当前能力 | 使用边界 |
|---|---|---|
| `subagent` | 派生 1～4 个上下文隔离的子代理会话（`readonly` 只读调研/独立审查，或显式节点白名单互斥的 `act` 有界同步执行），支持模型与思考等级覆盖 | 禁止递归调用与新建常驻后台资源（`node_bg start`、`node_session start`）；`node_exec` 在子代理内采用同步自清理执行 |
| `node_exec` | 远程命令（shell 或 `exec-argv-v1` 直通 `{ program, args }`）；支持一次性 `stdin`（上限 256 KiB，默认自动发送 EOF，配合 `keepStdin: true` 保持管道开启）与 `sessionId` 一等公民支持（`exec-session-stdin-v1`：继承持久 `cwd`/`env`、支持单次 `cwd`/`env` 覆盖、`program + args`、`stdin`、`1–600s` 超时与 `waitTimeout` 自动转后台）；默认同步等待 30 秒（MCP 默认 25 秒、上限 55 秒），随后自动转后台 watcher；24 KiB 终态内联 + 4 KiB 不可变头部预览 + `\r` 进度条折叠 + `resultRef` 分页；支持节点侧独占变更锁（`exclusive: true`）与紧急旁路（`concurrent: true`）；Windows `open` 节点自动 `pwsh-v1` 优先，其次加固 PowerShell 5.1 | 不是等待超时就重跑；对尚未升级 `exec-session-stdin-v1` 的旧节点，纯 `sessionId + command` 自动回退 `/session/exec`（MCP 下回退路径受 55 秒预算约束） |
| `node_bg` | `status` / `read` / `write` / `kill` / `list`（运行时兼容 `start` / `cancel`），支持结构化状态头（含 `status`/`exitCode`/`runningMs`/`osPid`/`bgId`/`resultRef` 及 `[finalizing]`/`[journal pending]` 标记）、游标分页读输出、有序标准输入写入（支持 `eof: true` 关闭标准输入，允许省略 `input`）与进程树取消；空 `stdout` 且非空 `stderr` 时显式保留 `[stderr]`/`stdout: (empty)` 标注并严格遵守 32 KiB 预算 | `cancel` 在 BrainSession 中抑制尚未投递的最终回执（MCP 下等价于 `kill`）；最多 64 个并行后台任务 + 64 MiB 全局尾部内存预算 |
| `node_session` | `start` / `state` / `close` / `list`，在 Unix 与 Windows（POSIX / PowerShell / `cmd` 旁路元数据临时文件，零 `stdout` 污染）上保存持久 `cwd` 和创建时 `env`；同 `sessionId` 并发调用按有界会话租约串行（忙时返回 `409 session_busy`） | 每条命令仍在新进程内执行；显式传入的单次 `cwd`/`env` 覆盖不会改写会话持久状态；不保存交互式 PTY 状态，不跨节点重启持久化 |
| `session_wait` | 等待本会话任意后台工具结果、已接受的用户 steer 或超时；等待期间不发起主 Agent 模型请求 | 必须单独占用工具批次；`timeoutMs` 为 `1–86400000` 毫秒；超时或停止等待不取消远端作业 |
| `node_read` | 默认流式文本首屏（24 KiB 完整行内联，无需二次 `resultRef` 往返）、按行号分页（`startLine`/`endLine`）、日志尾部（`tailLines`）、文件/目录内置流式搜索（`grep`，支持正则、大小写、上下文行与 `matchOffset` 翻页续读 `grep-pagination-v1`，自动跳过符号链接/二进制/超大目录）、UTF-8 码点对齐字节切片（`text: true` + `offset`/`limit`）、整文件 SHA-256、持久结果分页与搜索（`resultRef` 默认请求 24 KiB，按返回的 `nextOffset` 或 `matchOffset` 续读，搜索需 `result-grep-v1`，翻页需 `grep-pagination-v1`）；图片路径返回视觉附件；schema 内置参数互斥说明 | 单次内联文本上限 24 KiB（适配 32 KiB 模型结果预算）；`> 16 MiB` 超大文件的 `tailLines` 采用反向窗口定位，不伪造全局行号；`matchOffset` 范围 `0–100000` |
| `node_write` | UTF-8/base64 写入、自动创建父目录、原子替换、可选 `expectedSha256` 冲突检查、源编码转换与 `queueWaitMs`/`queuedMs` | 不是目录级事务；权限/元数据行为依赖目标平台 |
| `node_edit` | 精确文本替换、匹配唯一性检查、写入时冲突检测与 `queueWaitMs`/`queuedMs` | 不支持模糊补丁或语义编辑 |
| `node_list` | 列目录及条目类型/大小 | 不等于递归搜索工具（目录内容搜索请用 `node_read` 的 `grep`） |
| `node_fs` | `stat` / `rm` / `mv` / `cp`；递归删除/复制需显式声明 `recursive: true`；变更类支持 `queueWaitMs`/`queuedMs`；目标盘 `SQLITE_FULL` 时 `rm` 支持只读前置校验下的紧急清理逃生通道 | 默认无项目根目录沙箱（可通过 `--root` 开启）；拒绝删除 `/` |
| `node_upload` | 本地文件上传到节点（transfer-v2 分块、最终 SHA-256 校验，目标一致时跳过）；提交阶段默认 `queueWaitMs: 25000` 并透出 `queuedMs` | 单文件上限 256 MiB；分布式集群模式默认禁用（需使用 `node_transfer`），单机本地模式开启 |
| `node_download` | 节点文件下载到本地（transfer-v2 分块、最终校验、临时文件提交） | 单文件上限 256 MiB；分布式集群模式默认禁用，单机本地模式开启 |
| `node_transfer` | 节点间文件/目录复制，逐文件比对跳过未变化文件；目标提交阶段默认 `queueWaitMs: 25000` 并透出 `queuedMs` | 数据经控制平面内存分块转发；中途失败可能保留前面文件的变更，内容校验不保证执行权限、符号链接或空目录镜像 |
| `node_image` | 输出给用户界面使用的图片预览信息 | 通过 `GET /sessions/:id/media` 会话围栏代理在 Web UI 内联展示；不进模型上下文 |
| `node_image_model` | 下载远程图片，作为模型视觉附件返回 | 图片上限 16 MiB；取决于所用模型的视觉能力 |
| `node_video` | 输出视频播放信息，支持节点签名媒体地址与会话围栏代理回退 | Web UI 默认折叠/点击加载播放；不向模型发送视频内容 |
| `node_video_model` | 返回视频路径、大小、MIME 等元数据 | **仅元数据，不是视频视觉输入** |
| `node_status` | 支持 `node_status({ node })` 单节点低延迟定向查询或全量并发探测，展示健康状态、版本、`buildSeq`、平台、执行模式、节点能力（指定节点时列出完整 `capabilities`，全量查询时仅对具备全部标准能力的节点折叠标准项并列出额外项）、与控制面本地产物/`manifest.json` 比对后的版本漂移状态（`up_to_date`/`outdated`/`rebuild_required`/`ahead_of_controller`/`no_local_binary`/`unknown`）与 `mutationLane` 队列/在途后台状态；支持未确认操作的 `operationRef` 恢复观察与 BG watcher `tracking: { action: "stop" \| "resume", node, kind: "bg", bgId }` 自动跟踪启停 | `operationRef` 仅在待核实恢复期有效；`tracking` 与 `node`/`operationRef` 互斥；子代理配置 `allowedNodes` 时禁止无参数全量探测且不暴露 `tracking` |
| `node_update` | 经 transfer-v2 上传可信本地构建产物、SHA-256 校验、自替换与重启核实；支持基于 `binarySha256` 的幂等短路（已运行目标二进制时跳过上传与 `/update` 并返回 `updateStatus: "up_to_date"`，可传 `force: true` 强制重装）、`queueWaitMs`/`queuedMs` 并在 409/429 队列拒绝时快返 `updateStatus: "not_attempted"` | 需要匹配目标平台的预构建二进制；集群模式默认禁用 |

## 2. 控制平面 HTTP / AG-UI 接口（`BrainHostServer`）

| 端点 | 能力 |
|---|---|
| `GET /health` | 集群/副本身份、executable 状态、Leader 与 peer 地址 |
| `GET /events` | 全局领导权与 Host 状态 SSE 事件流（受全局 SSE 订阅上限保护） |
| `GET /sessions` / `POST /sessions` / `DELETE /sessions/:id` | 列举（隐藏 `runtime:*` 与 `mcp:*` 内部会话）、创建（拒绝首尾空白与控制字符）与安全删除空闲用户会话 |
| `GET /sessions/:id` / `/state` | 权威恢复视图与实时运行态 |
| `GET /sessions/:id/events` | 会话级 AG-UI SSE 流（`STATE_SNAPSHOT` + 实时文本/思考/工具增量 + Raft 提交事件，订阅先于快照切面；受单会话与全局 SSE 上限保护） |
| `POST /sessions/:id/input` / `/abort` / `/resume` / `/dismiss-recovery` / `/config` / `/compact` / `/clear-queue` / `/result` | 用户输入受理、中断、恢复、忽略待恢复操作、切模型/思考等级、手动上下文压缩（支持可选 `instructions`）、清队列与分页结果读取 |
| `GET /sessions/:id/media` | 仅放行本会话已确认的媒体路径，代为换取节点短期票证并支持 Range 流式转发 |
| `GET /models` / `POST /models/default` | 当前可用模型、思考等级目录与持久化新会话默认模型（经 `runtime:settings` 内部会话复制，未配置时自动跳过生图模型选择对话模型，Follower 自动转发 Leader） |
| `GET /nodes` / `POST /nodes/upgrade` | 已配置节点清单（永不返回 token），`?probe=1` 返回健康状态、节点级 `versionStatus` 漂移诊断与 `controllerRelease`；`POST /nodes/upgrade` 支持单节点/批量顺序滚动升级与 `dryRun`/`force`/`stopOnError`（CLI `/nodes upgrade` 与 Web `NodesDrawer` 均复用该接口，经 Raft 围栏与 `allowLocalResources` fail-closed 门控，Follower 自动转发 Leader） |
| `GET /onboard/status` / `POST /onboard/{start,stop,invite,revoke}` | 节点邀请码引导管理（受管模式经 Raft 复制，上限 64 条活跃邀请码） |
| `POST /mcp` / `GET /mcp/status` / `POST /mcp/toggle` / `GET /mcp/unresolved` / `POST /mcp/reconcile` | Streamable HTTP MCP 网关、热开关与状态查询、以及集群未决 MCP 操作查询/人工对账（严格 55s 等待契约、`node_wait` 工具支持 `timeoutMs: 0..55000` 非阻塞检查/增量 `cursor` 分页/`tailPath` 日志尾部合并读取、批量上限 32、128 活跃会话与工具并发上限返回 `429`；受管 `BrainHostServer` 变更类调用经 `runtime:mcp-exec:<node>` / `runtime:mcp-ctrl:<node>` 接入 Raft 命令槽围栏并解耦 `node_exec` 启动与轮询） |

## 3. 节点 HTTP 能力（`node-agent`）

| 类别 | 端点 |
|---|---|
| 健康/运维 | `/health`、`/update`、`/uninstall`（支持 `dryRun`） |
| 命令/进程 | `/exec`、`/job/status`、`/job/cancel` |
| shell 会话 | `/session/create`、`/session/exec`、`/session/state`、`/session/close`、`/session/list` |
| 后台任务与 I/O | `/bg/start`、`/bg/status`、`/bg/read`、`/bg/write`、`/bg/kill`、`/bg/list` |
| 文件 | `/read`、`/write`、`/edit`、`/list`、`/fs/stat`、`/fs/rm`、`/fs/mv`、`/fs/cp` |
| 命令日志 | `/command/head`、`/command/status`、`/command/list`、`/command/reconcile` |
| 持久结果 | `/result/status`、`/result/read` |
| transfer-v2 上传 | `/transfer/upload/start`、`/transfer/upload/part`、`/transfer/upload/status`、`/transfer/upload/commit`、`/transfer/upload/abort` |
| transfer-v2 下载 | `/transfer/download/start`、`/transfer/download/chunk`、`/transfer/download/close` |
| 媒体 | `/media/ticket`（签发 5 分钟短期票证）；`/media`（凭票证支持 GET/HEAD/Range） |

除 `/media` 票证访问外，所有端点均要求 `Authorization: Bearer <token>`。具体字段见 [`node-agent/README.md`](node-agent/README.md)。

## 4. 可靠性机制

- **SQLite 命令日志**：记录 `commandId`、请求哈希、连续序号、状态与受限结果；按操作类型区分 `read-only` / `idempotent-mutation` / `at-most-once` / `unknown-after-crash`。重启后的未完成命令标为 `unknown`，拒绝伪造成功。
- **节点 FIFO 变更队列与传输重试分类**：`node-agent` 提供 `mutation-queue-v1` 节点级独占变更 FIFO 队列（默认等 5s、最高 25s，超时返回 `409 node_mutation_busy`，支持 `concurrent: true` 绕过独占车道，优雅停机/`/update`/`/uninstall` 排空队列拒绝新任务）；网关 `command-lanes` 具备 `express` 4:1 公平调度、独立配额、上传起手早释放（`ticket.admitted()`）与受管 `409` 槽位结算屏障；`node-client` 精确区分 `connect_failed` / `tls_error` / `connection_reset` / `request_timeout` / `caller_aborted`，仅在纯只读路径上对可重试错误执行预算内退避重试。
- **单实例锁与并发保护**：启动时持有 `instance.lock` 防止双开争抢 SQLite；重型执行路由（`/exec`、`/session/exec`）通过 32 槽位并发信号量限流，保证 `/health` 与 `/job/cancel` 始终可响应。
- **整树进程管理**：Unix 使用进程组（`setsid` + `-pid`），Windows 使用 `CREATE_SUSPENDED` + Job Object；取消、超时与退出均终止整棵进程树。
- **原子文件与元数据保留**：同目录临时文件 + fsync + 原子替换、路径级写锁、`expectedSha256` 乐观并发冲突检查；保留 POSIX/macOS/NTFS ACL、Unix xattr 与 Windows NTFS ADS。
- **持久结果分页**：所有命令输出流式落盘至 SQLite `result_objects`/`result_chunks`，网关强制 32 KiB 模型上下文预算，超出部分以 `resultRef` 按需分页读取，默认 1 GiB 容量自动按完成顺序回收。
- **BG watcher 与独立事件信箱**：纯内存轮询表，崩溃/切主后由 `watchers.restoreConfirmed()` 从 Raft stage 确定性重建；终态经 `postEvent` 按会话隔离投递；详见 [会话事件设计](docs/SESSION_EVENTS.md)。
- **单机与分布式统一 Go Raft-first 引擎**：单机（`--local` 嵌入式 1 节点）与多副本集群共享唯一的 Go `brain-service` Raft v2 权威状态机，具备 $O(1)$ `preconditionIndex` 与命令槽索引、免长锁 CoW 流式快照、有界 FSM 归档（`compact_history`）、Leader 单调授时 Host 逻辑租约自愈（消除同任期 409 死锁）、Raft 节点注册表与 Raft/HTTP TLS/mTLS。
- **跨语言契约守卫**：Go producer 与 TS consumer 共用 `contracts/fixtures/`，任一侧破坏协议字段即在测试中失败。

## 5. 部署前提与主要上限

- 控制平面仅依赖 Node 22+ 与无补丁 `@earendil-works/pi-ai`、`typebox`、`tsx`；CLI 通过 `hecatos`（`cd control-plane && npm link` 或 `node control-plane/bin/hecatos.mjs`）启动，Web 通过 `web/` 启动。
- 成员节点只需对应平台的单个 `node-agent` Go 静态二进制（Linux/macOS/Windows × amd64/arm64），**零 Node.js 或其他外部运行时依赖**。
- 节点默认端口 `18789`（默认绑定 `127.0.0.1`），`BrainHostServer` 默认端口 `9080`，`gateway-bootstrap` 默认端口 `8888`。
- `/exec`、`/session/exec` 默认超时 120 秒、上限 600 秒；普通请求体与 `/read` 单次上限 1 MiB；stdout/stderr 内存环形缓冲全局上限 64 MiB，终态返回 24 KiB 内联 + 4 KiB 不可变头部预览（`\r` 折叠）并自动附带 `resultRef` 分页指引（完整输出持久保存在 Result Store）。
- transfer-v2 单文件上限 256 MiB，最大区间碎片 `transferMaxRanges = 8192` + 增量元数据预算，会话空闲超时 30 分钟；媒体票证有效期 5 分钟。

## 6. 安全边界与已知限制

- **可信设备网格，不是多租户沙箱**：默认不限制项目根目录（可通过 `--root` 限制文件访问）；token 为高权限凭据。
- 未配置 `--allowlist` 时为 open 模式；`--allowlist` 模式下对调用方传入的环境变量默认 **fail-closed 全部拒绝**（仅放行 `--allow-env` 显式列出的合规键名），shell 白名单为前缀匹配、argv 白名单为程序路径精确匹配，均不等价于强沙箱。
- `node-agent` 支持通过 `--tls-cert` / `--tls-key`（或环境变量 `NODE_AGENT_TLS_CERT` / `NODE_AGENT_TLS_KEY`）直接提供 HTTPS；`brain-service` 支持 Raft/HTTP TLS/mTLS（非回环 Raft 地址默认 fail-closed）；局域网明文 HTTP 需显式启用 `legacy-http`。
- 普通 shell 会话没有交互式 PTY。
