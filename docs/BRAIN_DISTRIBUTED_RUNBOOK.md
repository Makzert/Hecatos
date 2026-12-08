# Brain 分布式运行与验收

架构约束和恢复语义见 [整体设计](BRAIN_DISTRIBUTED_DESIGN.md)。运行代码分为 Go 共识服务、每副本的 Pi 宿主、Node 持久结果及远端客户端。此变更不自动部署服务。

协议及边界见 [Brain Raft 完整协议](BRAIN_RAFT_PROTOCOL.md)。本页描述协议 v2 的精简架构（1B + 双边两阶段状态机）：静态 1/3/5 节点 Go Raft 控制面（单一权威持久化 FSM，亦用于 `--local` 单机嵌入式 1 节点模式）、全局 Host activation、只读 `GET /v1/cluster/members` 与 Node SQLite Journal；在线动态成员重配置引擎、TS `LocalStageStore` 与后台 watcher 独立磁盘缓存已移除。v1→v2 升级须先停止并更新全部 Go 副本及配套 Host/SDK，不支持混合 FSM 语义运行。

## 组件

| 组件 | 职责与入口 |
|---|---|
| `brain-service` | 静态 1/3/5 节点（最多 5 voter）Go Raft 共识服务；Bolt 日志/稳定存储；文件快照；阶段、队列、会话配置和原回执；`--local` 模式下作为嵌入式 1 节点引擎运行 |
| `control-plane/brain/host.ts` | 验证本机领导权；恢复所有确认会话；只有 leader 执行模型、业务工具和纯内存 watcher；`--local` 模式通过 `embedded-brain.ts` 拉起嵌入式 1 节点 `brain-service` |
| `node-agent` | SQLite 命令历史、稳定 epoch、持久结果/日志、分页及容量回收 |
| `control-plane/brain/client.ts` | 远端用户接入；稳定输入 ID；跟随 leader Host；不创建本地执行会话 |
| `web/` | 基于 Vite + React + `@assistant-ui/react` 的极薄 Web 控制台（消费 AG-UI REST/SSE；支持 Settings 中配置可信 `allowedPeerOrigins` / `VITE_BRAIN_PEER_ORIGINS`） |

## 启动共识副本

在 `brain-service/` 执行 `go build -o /your/bin/brain-service ./cmd/brain-service`。每副本使用独立持久目录和配置。以下是第一副本的配置示例；其它静态初始副本改 `replicaId`、`dataDir`、本机地址，genesis `peers` 列表保持一致；仅首个指定引导者使用 `bootstrap`，其余静态初始副本以空目录使用 `join`，原目录恢复使用 `resume`。

```json
{
  "clusterId": "hecatos-brain-1",
  "replicaId": "brain-1",
  "dataDir": "/your/state/brain-1",
  "raftAddress": "127.0.0.1:18880",
  "httpAddress": "127.0.0.1:18890",
  "startupMode": "bootstrap",
  "peers": [
    {"id":"brain-1","raftAddress":"127.0.0.1:18880","httpUrl":"http://127.0.0.1:18890"},
    {"id":"brain-2","raftAddress":"127.0.0.1:18881","httpUrl":"http://127.0.0.1:18891"},
    {"id":"brain-3","raftAddress":"127.0.0.1:18882","httpUrl":"http://127.0.0.1:18892"}
  ],
  "raftTls": {
    "certFile": "/etc/hecatos/raft-node.pem",
    "keyFile": "/etc/hecatos/raft-node-key.pem",
    "caFile": "/etc/hecatos/ca.pem"
  },
  "httpTls": {
    "certFile": "/etc/hecatos/http-node.pem",
    "keyFile": "/etc/hecatos/http-node-key.pem"
  }
}
```

示例地址用于同机验收（回环地址下可省略 `raftTls` / `httpTls`）；跨机部署到非回环 `raftAddress`（含本机或任一 `peers[i].raftAddress`）时，服务默认 **fail-closed 强制要求配置 `raftTls` 双向 mTLS（必须同时提供 `certFile`、`keyFile`、`caFile`）**（仅在显式配置 `"raftTls": { "allowInsecureRaft": true }` 时允许非回环明文 Raft）。启用 `httpTls` 时 `brain-service` 自动以 HTTPS 监听并在就绪行输出 `https://`（配置 `httpTls.clientCaFile` 时强制 HTTP mTLS 客户端证书）；Node.js 控制端可通过 `HECATOS_BRAIN_CA_FILE`（与可选 `HECATOS_BRAIN_CLIENT_CERT` / `HECATOS_BRAIN_CLIENT_KEY`）统一信任私有 CA 并启用 HTTP mTLS，`BrainHostServer` 亦可通过 `--tls-cert`/`--tls-key`（或 `BRAIN_HOST_TLS_CERT`/`BRAIN_HOST_TLS_KEY`）启用原生 HTTPS。集群模式下 `/mcp` 变更调用遇远端 `unknown`/`404`/`epoch_mismatch` 均严守 I5 保持围栏，运维可通过受 Bearer 鉴权且支持 follower 转发的 `GET /mcp/unresolved` 与 `POST /mcp/reconcile` 显式核销。`clusterId`/`replicaId` 与原目录绑定，不能复制成另一身份；静态 `peers` 既用于 genesis 引导也作为运行期地址目录来源（若历史 v2 快照含旧 `directory` 则作次级回退）。启动门控规则：空目录必须显式指定 `startupMode`（`bootstrap` 或 `join`）；单 voter 引导（`len(peers)==1`）必须显式设置 `"allowSingleNode": true`（无副本容错模式，允许 `httpAddress`/`raftAddress` 使用 `:0` 临时端口并启用 100ms/100ms/50ms 快速单节点选举超时，监听就绪后向 `stdout` 输出单行 JSON `{"httpUrl":"...","raftAddress":"..."}`）；`join` 严格要求空目录，禁止复用已有 Raft 状态目录；原目录重启必须使用 `resume`（已有目录省略 `startupMode` 时自动规范化为 `resume`）。静态 1/3/5 节点（及历史 2/4 节点）均可以原目录恢复。

```sh
export HECATOS_BRAIN_TOKEN='replace-with-service-token'
/your/bin/brain-service -config /your/config/brain-1.json
```

服务当选后自动确认 `BeginLeadership`。只有该领导期已经 apply 且多数派验证通过，`GET /v1/cluster/leadership` 才给出 ready。公开响应没有执行 ownerToken；Host 通过绑定接口及私密 bindNonce 获取专属 activation。HTTP 均需 Bearer token，只读观测与成员查询接口直接连接 Go，不依赖 Host 可执行。

### 副本巡检统一入口

更新到支持 `replica-status-v1` 的 Go 服务后，对每个副本的实际 Go API 地址调用同一个本地只读接口：

```sh
curl --fail --silent --show-error \
  -H "Authorization: Bearer $HECATOS_BRAIN_TOKEN" \
  "$BRAIN_URL/v1/replica/status"
```

所有角色均返回 `consistency:local`、`quorumCheck:not-performed`，以及 `role`、`term`、`leaderId` 和 `indexes`；不返回 ready，也不执行 Barrier。HTTP 200 只代表本机观测成功。

巡检时先看角色、term 和 leader 指向是否持续稳定，再比较相同的 indexes 字段并观察趋势。`raftLastIndex` 可以包含未提交日志，`raftCommitIndex` 是本机已知提交位置，`raftDispatchedIndex` 不保证应用已消费；`fsmAppliedIndex` 只推进已消费的命令/配置，不覆盖 Barrier。`committedConfigIndex` 是成员配置版本。跨字段、跨时刻或跨副本的数值不必相等，固定一两条差值不能单独证明复制故障。

旧 `/v1/cluster/leadership` 保留给 Host 领导权校验，新增 `readyScope:leader-consensus`。leader 的校验会做 VerifyLeader 和 Barrier，follower 的 ready=false 表示没有 leader 执行前置资格；它与 Kubernetes Pod Ready 并非同一指标。`/v1/replica/status` 观测接口不新增日志，既有 Host 校验与只读 `GET /v1/cluster/members` 仍可能产生 Barrier。它们的 ready/索引不应用来冒充同口径的节点健康比较。

## 启动每副本的 Brain Host

先在 `control-plane/` 执行 `npm ci`（零 Pi SDK 补丁，运行时仅依赖原生 `@earendil-works/pi-ai`、`typebox` 与 `tsx`）。在多副本集群中，为全部 Brain Host 配置相同的静态 32 字节主密钥（`HECATOS_CREDENTIALS_KEY`：64 位 hex 或 32 字节 base64，或权限为 `0600`/`0400` 的 `HECATOS_CREDENTIALS_KEY_FILE`）即可启用 `credentials-registry-v1`：首次空表时自动将本机 `~/.pi/agent/auth.json` 经 **AES-256-GCM**（随机 12B Nonce + AAD 绑定 `clusterId + providerId`）加密迁移至 Raft（`brain-service` 与快照全程零明文），后续 OAuth 令牌刷新严格由当前多数派 Leader 单点执行并按 `providerId` `expectedRecordVersion` CAS 写回；若多节点集群未配置主密钥，Host 自动回退只读本地模式并禁止 OAuth 刷新与凭据写入以防多机双刷。节点清单与邀请码在具备 `nodes-registry-v1` 能力的集群中自动经 Raft 唯一权威复制（首次空表时自动幂等导入本地 `nodes.json` 并标记 `nodesMigrated`，之后跨副本一致同步），会话权威配置亦来自 Brain。

```sh
export BRAIN_URL='http://127.0.0.1:18890'
export BRAIN_CLUSTER_ID='hecatos-brain-1'
export BRAIN_REPLICA_ID='brain-1'
export BRAIN_TOKEN='replace-with-service-token'
export BRAIN_HOST_TOKEN='replace-with-client-token'
export BRAIN_HOST_PORT=9080
export BRAIN_HOST_PEERS='{"http://127.0.0.1:18890":"http://127.0.0.1:9080","http://127.0.0.1:18891":"http://127.0.0.1:9081","http://127.0.0.1:18892":"http://127.0.0.1:9082"}'
npm run brain:host
```

另外两个宿主连接各自的本机共识 API，使用 9081/9082。启动身份必须与本机共识副本一致。`BRAIN_HOST_PEERS` 与静态 `peers` 配置中的 `hostUrl` 提供 leader Host 发现映射（历史 v2 快照如保留 `directory` 可作次级回退）。所有副本使用兼容的客户端认证配置。默认 Host 只绑定 `127.0.0.1`，可用 `BRAIN_HOST_BIND` 明确设置监听地址。`BRAIN_AGENT_DIR` 可指定本机模型凭据/模型配置目录。未单独设置 Host token 时使用 `BRAIN_TOKEN`。正常 Host 停机确认退休；运行中的 Host 每 4 秒通过 `POST /v1/host-activations/renew` 续租（默认 TTL 15 秒）；若旧 Host 崩溃导致同任期失活，新启动 Host 通过观察 `/v1/cluster/leadership` 的 `leaseExpiresUnixMs` 与 `serverNowUnixMs` 在租约过期后自动以 `allowExpiredTakeover: true` 完成自愈接管（若旧 Host 仍在活跃续租则立刻快速失败），运维也可显式设置 `BRAIN_REPLACE_ACTIVATION_INDEX` 强制替换。

集群模式下的 `/mcp` 变更类 `tools/call` 自动经有界内部会话 `runtime:mcp-exec:<node>`（及受 `mcp-ctrl-compaction-v1` 门控的控制通道 `runtime:mcp-ctrl:<node>`，承载 `node_bg` `kill`/`cancel`/`write`）接入 Raft 命令槽围栏（读取类不写 Raft，后台任务保持显式 `node_wait`/`node_bg` 等待语义），并在切主或发生 `NodeOutcomeUnknownError` 时自动经 `/command/status` 对账释放槽位；空闲已结案的 `runtime:mcp-exec:*` / `runtime:mcp-ctrl:*` 与已退休 `subagent-*` 会话由 `ManagedBrainHost` 定期经 `POST /v1/compaction` 有界回收。用户主会话采用冷热分层按需懒加载 + 安全 LRU 内存卸载（默认 `maxHotSessions=64`、`idleSessionUnloadMs=15m`）、单会话超长自动提交 `compaction_checkpoint` 摘要截断并物理删除旧阶段（无冷归档，AG-UI SSE 实时下发 `STATE_SNAPSHOT`），以及 `maxUserSessions`（默认 `200`）最老空闲主会话自动清理。

后台任务 watcher 为纯进程内内存轮询表，不再维护独立磁盘缓存文件；重启或切主后由 `watchers.restoreConfirmed` 直接从已确认 Raft `node_request`/`tool_result` 阶段确定性恢复。

### 单机 `--local` 嵌入式模式

运行 `npm run brain:host:local`（或 `hecatos` / `node control-plane/bin/hecatos.mjs` 本地 CLI）时，宿主通过 `control-plane/brain/embedded-brain.ts` 自动拉起一个嵌入式 1 节点 Go `brain-service`（固定身份 `clusterId: "hecatos-local"`、`replicaId: "local-1"`、`startupMode: "bootstrap"`、`allowSingleNode: true`、`127.0.0.1:0` 临时 HTTP/Raft 端口、随机 ephemeral token、`dataDir` 指向本地 `stateDir`），轮询 `/v1/cluster/leadership` 直至 `role === "leader" && ready === true` 后才对外提供服务。二进制按 `HECATOS_BRAIN_SERVICE_BIN` → 预编译路径 / `PATH` → 按需原子 `go build` 缓存的顺序定位；关停时严格先执行 `host.stop()`（经 HTTP 退休 Host activation）再关闭嵌入式 Go 进程。单机与集群共用同一份 Go Raft 权威 FSM，旧 TS `LocalStageStore` 已移除。

新 leader 先重建所有会话及未决序号保留位，再开执行门。接替模型先核实原操作；完整结果按原 toolCall 回填。未确认的预览可被新生成替换。

## 用户接入

CLI 在 `control-plane/` 运行：

```sh
export BRAIN_HOST_URL='http://127.0.0.1:9080'
export BRAIN_HOST_URLS='["http://127.0.0.1:9080","http://127.0.0.1:9081","http://127.0.0.1:9082"]'
export BRAIN_HOST_TOKEN='replace-with-client-token'
npm run brain:client -- health
npm run brain:client -- sessions
npm run brain:client -- create
npm run brain:client -- send SESSION_ID '执行任务'
npm run brain:client -- show SESSION_ID
npm run brain:client -- watch SESSION_ID
```

`send` 在发送前打印 operationId；传输失败时设置同一个 `BRAIN_OPERATION_ID` 重试，服务会核对原输入并返回原接受事实。`watch` 打印确认消息。`create` 可接受配置文件路径，例如 `{"modelRef":{"provider":"your-provider","id":"your-model"},"thinkingLevel":"off","tools":["node_exec","node_read","node_status"]}`。模型引用在 Host 上解析，最终实际配置经过确认。

Host API：

| 请求 | 行为 |
|---|---|
| `GET /health` | 本机可执行状态、领导期、leaderHostUrl |
| `GET /sessions` | 确认会话清单 |
| `GET /models` | leader Host 的可用模型目录，不读取 Web 本机 provider |
| `POST /sessions` | `{sessionId?,config?}` 创建会话 |
| `DELETE /sessions/{id}` | 安全删除空闲用户主会话（活跃/恢复中/含未退休子代理/内部会话返回 409） |
| `GET /sessions/{id}` | 一致恢复视图及运行状态 |
| `GET /sessions/{id}/state` | 轻量配置、索引及运行状态；日常轮询不拉完整阶段 |
| `POST /sessions/{id}/input` | `{text,operationId,timestamp?,lane?,images?}`；确认入队后返回 202 |
| `POST /sessions/{id}/config` | 空闲时确认 modelRef/thinkingLevel/tools/systemPrompt 变更 |
| `POST /sessions/{id}/clear-queue` | `{operationId?}` 确认撤回仍待处理的用户输入 |
| `POST /sessions/{id}/resume` | 显式重新进入接替/确认队列处理 |
| `POST /sessions/{id}/abort` | 正常停止当前生成，沿既有终态确认路径 |
| `POST /sessions/{id}/result` | `{node,resultId,section?,offset?,limit?}` 按页读取会话已确认引用 |
| `GET /sessions/{id}/events` | 会话级 AG-UI SSE 事件流（实时增量与 `STATE_SNAPSHOT`） |
| `GET /sessions/{id}/media` | 按会话已确认媒体引用反向代理 Node 签名媒体 Range 流 |
| `GET /nodes` | 查询已注册 Node 清单与在线状态 |
| `/onboard/*` | 节点引导邀请码管理、状态查询与接入注册接口 |
| `/mcp` · `/mcp/status` · `/mcp/toggle` · `/mcp/unresolved` · `/mcp/reconcile` | Streamable HTTP MCP 网关、热开关与集群未决槽位对账 |
| `GET /events` | 全局 SSE；sessionId、leadership、generationId、index、sequence |

Follower 的会话请求可按映射转交 leader，保留 admission ID。运行时 stage 写入不这样转发。SSE 客户端跟随 leaderHostUrl 重连，先订阅再读取正式快照；message_end 按稳定 messageId 去重（整批 queue_take 的消息不能只按同一 index 合并），预览按 activation/生成身份和 sequence 处理。详情 410 表示已回收；404 表示引用未知，均不能解释为业务未发生。

## 静态集群成员查询

本系统采用静态 1/3/5 节点 Raft 集群模型（支持最多 5 个 voter），不提供在线动态成员重配置。成员配置在 genesis 阶段静态确定，网络分区不会自动缩容或改写投票成员表，所有副本均按原目录 `resume` 恢复。

巡检当前已确认成员表与配置版本可直接调用 leader 的只读接口（使用 `HECATOS_BRAIN_TOKEN`）：

```sh
curl --fail --silent --show-error \
  -H "Authorization: Bearer $HECATOS_BRAIN_TOKEN" \
  "$BRAIN_URL/v1/cluster/members"
```

该接口执行 `leader-barrier` 一致读，返回 `clusterId`、`committedConfigIndex`（由 `ConfigurationStore` 回调维护，不使用 `GetConfiguration.Index`）、`members`、`directory`（由静态 `peers` 派生，兼容历史快照回退）、独立标注的 `latest` 观察以及 `consistency: "leader-barrier"`。

## Node 结果与能力

受管业务要求 Node 公告持久结果和 epoch 能力。Gateway 通过正向白名单 `JOURNALED_MUTATION_PATHS`（16 个真实变更端点）决定哪些 Node 请求进入双边两阶段 `node_request` Raft 确认与变更围栏，发送前确认精确正文及预期 epoch（换库后的旧请求会被拒绝）；大块分片上传（`/transfer/upload/part`、`/transfer/upload/abort`）、下载（`/transfer/download/*`）、媒体票据（`/media/ticket`）以及只读观测端点（`/bg/read` 等 `READONLY_OBSERVATION_PATHS` 成员）位于 `JOURNALED_MUTATION_PATHS` 之外，不写入 Raft。短结果保留原业务字段；长结果返回状态和稳定引用，模型显式分页。观察快照也有结果引用，无需占用业务序号。

详情按完成时间和容量回收：前台 512、BG 256、观察 256，另有默认 1 GiB 的总预算（`-result-budget-bytes`）。查询不续期，不新增时间 TTL。采集或存储失败明确标识 incomplete，不能据此重新执行业务。即使 SQLite 暂时不可写，内存中的首个采集错误也会在存储恢复后的终态发布时并入不完整标记。

Node mutation 已发送但 HTTP 回执未知时，宿主不会确认一条普通网络失败 toolResult 来结清原业务。该会话的旧执行上下文永久退休，原请求保持未决，随后在当前有效 Host 下从确认视图重建并让模型核实；其它会话不因此整体暂停。阶段回执未知仍按原 stage ID 核实，`resume` 优先接续 SDK 原 pending queue lane。恢复控制调用的回执丢失时，可由已确认的原业务结果补齐事实回执，避免重新执行已完成业务。

当前受管模式对 leader 本地 upload/download/update 入口明确限制；它们的跨机源路径尚不具备持久资源语义。Node 到 Node 的 transfer 使用已确认完整文件计划、固定子 ID、源/目标 hash 和上传 ranges 续接。普通非受管入口保持既有用法。树导航、直接本地 shell 等未覆盖阶段协议的入口继续拒绝（单会话上下文压缩已由 `context-compaction-v1` / `compaction_checkpoint` 协议原生覆盖）。

## 验证命令

```sh
(cd brain-service && go test -race -count=1 ./... && go vet ./...)
(cd node-agent && go test -race -count=1 ./... && go vet ./...)
(cd node-agent/gateway-bootstrap && go test -race -count=1 ./... && go vet ./...)
(cd control-plane && npm run typecheck && npm test && npm run test:brain:integration && npm run test:gateway:integration)
(cd web && npm test && npm run build)
```

Go 共识测试覆盖 1～5 voter 真实 TCP 分区/恢复、真实 3 节点 mTLS Raft 集群与 HTTPS `/v1/nodes-registry`、单节点 `:0` 临时端口重启恢复、$O(1)$ `preconditionIndex` 300 步差分验证、并发非阻塞 CoW 快照竞态测试、确定性 `compact_history` 与 `RetiredHostTerms`、Leader 单调授时 Host 逻辑租约与 3 分支 CAS、关闭排空与零 goroutine 泄漏。Host 集成测试启动真实三进程 Raft 及嵌入式 1 节点 Go `brain-service`（含 `SIGKILL` 崩溃重启恢复），并覆盖真实 HTTP 契约（`/mcp` 围栏与 `node-agent`）。六平台 Node 构建使用 `node-agent/build-all.sh`；GitHub CI 同步运行 Linux/macOS/Windows 跨平台 `go test`。
