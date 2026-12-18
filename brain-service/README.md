# Brain 共识服务

静态 1/3/5 节点（支持最多 5 个投票副本）的 Go Raft 控制面服务，是全项目唯一的权威持久化 FSM（同时服务静态多节点集群与 `--local` 单机嵌入式 1 节点模式）。每个副本使用自己的 Bolt LogStore/StableStore 和文件快照，状态机只处理确定性事务，不调用模型、不发送 Node 业务请求。只有当前 leader 本机绑定的 Host 获得进程专属执行凭据；服务切主不会自行重发任何业务请求。

网络分区、唯一 Host 执行资格及静态集群边界见 [完整协议](../docs/BRAIN_RAFT_PROTOCOL.md)。协议版本为 2；成员配置由 `ConfigurationStore` 记录真实确认位置，通过只读 `GET /v1/cluster/members` 查询，不提供在线动态成员重配置引擎。

## 构建和验证

```sh
go test ./...
go test -race ./...
go vet ./...
go build ./cmd/brain-service
```

测试使用真实本地 TCP 的三节点 Raft 集群及真实 Bolt/文件快照，验证选主、切主、全体重启、原回执恢复、少数派不能确认、HTTP 拒绝 follower 写入。它们不是内存 Raft 模拟。跨语言 fixtures 由仓库 TS `stageHash()` 生成，Go 测试读取固定结果；更新方法：

```sh
(cd ../control-plane && node --import tsx ../brain-service/testdata/generate.mts)
```

## 运行

副本共享 `clusterId` 与 `HECATOS_BRAIN_TOKEN`；`replicaId`、地址及 `dataDir` 各自独立。空目录必须显式指定 `startupMode`（`bootstrap` 或 `join`，或兼容布尔字段 `bootstrap:true`）；单 voter 引导（`len(peers)==1`）还必须显式设置 `"allowSingleNode": true`。静态多节点首次部署时，仅唯一引导节点使用 `bootstrap`，其余初始副本以空目录使用 `join`（严格要求空目录，禁止复用已有 Raft 状态目录）；原目录重启统一使用 `resume`（省略 `startupMode` 时在已有目录上自动规范化为 `resume`）。`peers` 为静态集群成员与地址发现来源，seed 失联不触发重新引导。

三 voter 静态集群的 n1 配置示例（其它初始副本修改本机字段并使用 `startupMode:"join"`）：

```json
{
  "clusterId": "hecatos-brain",
  "replicaId": "n1",
  "dataDir": "/var/lib/hecatos-brain/n1",
  "raftAddress": "100.64.0.11:18891",
  "httpAddress": "100.64.0.11:18890",
  "startupMode": "bootstrap",
  "maxRequestBytes": 16777216,
  "peers": [
    {"id":"n1","raftAddress":"100.64.0.11:18891","httpUrl":"http://100.64.0.11:18890"},
    {"id":"n2","raftAddress":"100.64.0.12:18891","httpUrl":"http://100.64.0.12:18890"},
    {"id":"n3","raftAddress":"100.64.0.13:18891","httpUrl":"http://100.64.0.13:18890"}
  ]
}
```

```sh
HECATOS_BRAIN_TOKEN='<deployment-secret>' ./brain-service -config replica.json
```

HTTP 必须 Bearer 认证，并支持通过 `httpTls`（`certFile`/`keyFile`/可选 `clientCaFile`）启用原生 HTTPS 与客户端 mTLS。Raft TCP 支持通过 `raftTls`（强制同时提供 `certFile`、`keyFile`、`caFile`）启用双向 mTLS（连接协程内惰性 5s 握手 + 64 并发握手上限，防慢连接 DoS）；非回环 `raftAddress`（含任意 peer）默认 fail-closed 要求 `raftTls`，除非显式设置 `"raftTls": { "allowInsecureRaft": true }`。启动绑定 `clusterId`/`replicaId` 与数据目录，拒绝拿错身份；Bolt 存储打开自带 1500ms 文件锁超时，避免同目录并发启动永久阻塞。

单 voter 必须显式配置 `"allowSingleNode": true`，属于明确选择的无副本容错模式；在单节点模式下允许 `httpAddress` 与 `raftAddress` 使用 `:0` 临时端口（如 `127.0.0.1:0`），自动启用快速单节点选举超时（`HeartbeatTimeout: 100ms`、`ElectionTimeout: 100ms`、`LeaderLeaseTimeout: 50ms`），并在 HTTP/Raft 监听就绪后向 `stdout` 输出单行 JSON `{"httpUrl":"http://...","raftAddress":"..."}`（`--local` 嵌入式模式即采用固定身份 `hecatos-local`/`local-1` 与 `:0` 端口）。推荐稳定静态规模为 1/3/5 voter（2/4 voter 亦可运行和恢复），稳定配置多数派分别为 1、2、2、3、3，失联不会自动改变分母。

SIGINT/SIGTERM 关闭 Raft、流订阅和 HTTP（`Service.Close()` 停止新等待并对在途 future 做有界排空后再关闭 Bolt）。默认请求体上限 16 MiB，32 个并发普通请求、16 个 applied 流提供有界背压，超出返回 429。建议宿主按原身份重试未确认请求。

## HTTP 契约

所有路径都要求 `Authorization: Bearer ...`。

| 方法/路径 | 内容 |
|---|---|
| `GET /v1/cluster/leadership` | 公开本机角色、leader/Host 地址、各类位置、`clusterSize`、`protocolVersion:2`、`capabilities`（`host-activation-v1`、`host-lease-v1`、`nodes-registry-v1`、`context-compaction-v1`、`mcp-ctrl-compaction-v1`、`credentials-registry-v1`、`applied-stream-v1`、`stable-message-id-v1`、`replica-status-v1`）、`ready`/`readyScope`、`serverNowUnixMs`、`hostLeaseRemainingMs` 和 activation 元信息；不返回执行 token |
| `GET /v1/replica/status` | 所有角色同口径的本地只读观测；`consistency:local`、`quorumCheck:not-performed`、明确命名的 indexes，无 ready 判断，不追加 Barrier |
| `POST /v1/host-activations` | 绑定、同任期租约到期接管（`allowExpiredTakeover`）或显式 CAS 替换 Host；私密 bindNonce 证明原调用，响应仅向绑定者返回执行凭据 |
| `POST /v1/host-activations/renew` | 续期当前有效 Host 的任期内相对单调逻辑租约（不污染 1024 应用事件环） |
| `POST /v1/host-activations/retire` | 正常停机确认退休原执行凭据 |
| `POST /v1/compaction` | 确定性安全压缩已退休 `subagent-*`、空闲 `runtime:mcp-exec:*` / `runtime:mcp-ctrl:*` 会话及旧任期退役 Host 记录（由 `mcp-ctrl-compaction-v1` 能力标识对 `runtime:mcp-ctrl:*` 的压缩支持） |
| `GET /v1/nodes-registry` | 线性一致读取 Raft 复制的节点清单、邀请码、`bootstrapPort`、`nodesVersion` 与 `nodesMigrated` |
| `POST /v1/nodes-registry/{upsert,delete,invites,import,replace}` | 通过 Raft 原子变更/导入/按 `expectedNodesVersion` CAS 整包替换节点注册表（带防旧 `nodes.json` 复活保护） |
| `GET /v1/credentials-registry` | 线性一致读取 Raft 复制的客户端加密凭据表（`EncryptedCredentialRecord`，服务侧全程零明文） |
| `POST /v1/credentials-registry/{import,upsert,delete}` | 一次性空表密文迁移（`credentialsMigrated` 防复活）及按 `providerId` 独立 `expectedRecordVersion` CAS 原子更新/删除 |
| `GET /v1/cluster/members` | 只读查询已确认成员表、`committedConfigIndex`、静态 `peers` 派生目录（兼容历史快照目录回退）及单独标注的 `latest` 观察（`consistency:leader-barrier`） |
| `POST /v1/sessions` | `{sessionId,branchId:"main",config,ownerToken}` → `{session}` |
| `GET /v1/sessions` | `{sessions:[{sessionId,branchId,config,summary?}]}`（`summary` 含 `hasPendingQueue`/`hasOpenToolCall`/`needsContinuation`/`hasActiveHold`（及兼容别名 `hasActiveBgWatcher`）/`messageCount`/`firstMessage` 等轻量冷热分层摘要） |
| `POST /v1/sessions/{id}/delete` | 安全物理删除空闲用户主会话（拒绝内部会话、子代理、含未退休子代理或活跃队列/工具/保留持有 `retention_hold` 的会话；推进 `compactedIndex` 并发射 `session_deleted`） |
| `POST /v1/sessions/{id}/compact-context` | 原子提交 `compaction_checkpoint`（`summaryMessage` 置顶 `history[0]`、折叠前缀 `context_change` 至 `compactedBaseConfig`、校验工具调用闭合与无活跃槽/前缀内 `retention_hold` 后**物理删除** `<= pruneUpToIndex` 旧阶段，不留冷归档） |
| `POST /v1/stages` | `{stage,expectedHead,ownerToken}` → `{receipt}` |
| `GET /v1/stages/{id}` | `CommittedStage`；确认查询使用 `x-stage-owner-token` |
| `GET /v1/sessions/{id}/branches/{branch}/history` | `{head,entries}` |
| `GET /v1/sessions/{id}/branches/{branch}/stages` | `{stages}` |
| `GET /v1/sessions/{id}/branches/{branch}/queue` | 原 QueueView |
| `GET /v1/sessions/{id}/recovery-view?branchId=main` | 同一应用位置的 `{sessionId,branchId,config,index,history,stages,queue,leadership}` |
| `GET /v1/applied?after=I` | 被动投影的可取消 NDJSON 流 |

`ownerToken` 沿用旧字段名，含义为进程专属 Host activation 凭据。公开 leadership、recovery-view、applied 流均不提供该凭据。普通第二 Host 被拒绝；同任期替换须带 expectedActivationIndex，旧资格永久失效。服务端对全部 13 条执行鉴权写命令（含 `POST /v1/compaction` 早退分支）实施确定性租约过期围栏：Leader 在提案前盖章单调 `nowUnixMs` 并在 FSM 内原子校验 `effectiveNow <= leaseExpiresUnixMs`，租约过期后直接返回 409 `host activation lease has expired`（绝不推进 `lastLeaseNowUnixMs`），同时保留 `POST /v1/host-activations/retire` 与只读 `GET /v1/stages/{id}` 不受租约过期阻断。执行决策读在多副本集群上继续执行 `VerifyLeader + Barrier`，单节点模式与领导权轮询/写前检查在 FSM 已消费到最新 `CommitIndex` 时走零日志写快路径；本地 follower 诊断不授予资格。

### 统一观测口径

巡检所有副本使用 `GET /v1/replica/status`，由 `replica-status-v1` 能力标识。它不验证多数派、不做 Barrier、不代理到 leader；返回 HTTP 200 只说明成功读取本机观测，不证明集群有多数派或本机可以执行。返回体没有容易与 Pod 健康混淆的 `ready`。`confirmedLeadership` 和公开 `activation` 是本机已消费的记录，不是当前执行授权。

| `indexes` 字段 | 含义 |
|---|---|
| raftLastIndex | 本机 Raft 最后存储位置，可能含尚未提交的日志 |
| raftCommitIndex | 本机已知的 Raft 提交位置 |
| raftDispatchedIndex | Raft 已向应用通道派发的位置，不保证应用已消费 |
| fsmAppliedIndex | 应用已消费的命令/配置位置，不包含 Barrier 等内部日志 |
| committedConfigIndex | FSM 已消费的成员配置版本 |

这些数值分别采样，不构成跨 Raft/FSM 的原子快照；不同节点的请求也不是同一时刻采样。比较相同字段并观察持续趋势，不要求所有位置相等，不把一两条差值直接解释为故障。已有 Host 校验与只读 `GET /v1/cluster/members` 仍可追加 Barrier，`/v1/replica/status` 观测请求自身不增加日志。

旧 `/v1/cluster/leadership` 保持兼容的执行校验语义，新增 `readyScope:leader-consensus`：leader 在多数派 `VerifyLeader`、FSM 消费对齐（若存在已提交未消费日志则自动回退执行 `Barrier`，否则避免空闲期重复追加 `LogBarrier` 写盘）和本任期 `BeginLeadership` 检查通过后才 `ready=true`；follower 的 `ready=false` 不表示节点不健康。`ready=true` 也不替代 Host 绑定、恢复及每次派发检查。多节点权威状态读（如 `recovery-view`、`sessions`、`nodes-registry`、`credentials-registry`、`cluster/members`）仍保留严格 `Barrier` 线性化保证。旧 `appliedIndex` 保留为 `raftDispatchedIndex` 的兼容别名，不能当作业务应用进度。

成功提交等待共识 future 和 FSM 业务结果；旧凭据、内容冲突、错误 head 返回 409，非 leader/多数派不可用返回 503。相同 stageId、相同内容由当前有效 activation 查询或重试可返回原 term/index/回执，去重先于 expectedHead 检查。请求超时不意味着未提交。

首次 `after=0`、或游标早于保留的 1024 个应用事件时，流在 `RLock` 下做 $O(\text{map-entries})$ 浅抓 CoW 快照后立刻释放读锁，在锁外组装并发送 `snapshot`（含 `nodesRegistry`、`credentialsRegistry`、`compactedIndex` 及各会话 `compactedBeforeIndex`/`compactedBaseConfig`）和新游标；之后发送 `leadership`、`activation`、`session`、`stage`、`configuration`、`compaction`、`session_compacted`、`session_deleted`、`nodes`、`credentials` 事件。Stage 事件含完整 stage/receipt。每 10 秒空行心跳，客户端忽略空行。快照同时包含确认 ClusterState；配置回调事件的 term=0 表示该回调未提供 term。Follower 可读取本机已确认、可能落后的投影流，所有事件在发布入环前即移除执行 token；该流不能代替 leader 上的恢复读取屏障。游标可能跳过 Raft 内部屏障及业务拒绝的日志位置。

`context_change` 的 `{action:"set_config",config:{...}}`、`set_model`、`cycle_model`、`set_thinking_level` 严格校验 JSON 对象载荷并规范化编码后原子更新会话配置；`{action:"retention_hold",holdId:"<non-empty>",active:true|false}` 为通用领域无关的分支保留持有原语（首次 `active:true` 记录最早持有日志索引，`active:false` 释放持有；活跃期间阻断会话删除、`compaction` 及涵盖该索引的前缀上下文压缩）；其他 `context_change`（如 `watcher_tracking` / `transfer_plan`）保持原样放行。恢复操作材料保留在 stage payload，宿主负责其投影与模型决策。

## 编码与持久性

Stage 的 payload/history 使用 RawMessage 保留精确 serializedBody。规范化编码采用基于 Go 标准库 `encoding/json`（`SetEscapeHTML(false)`）的 **UTF-8 字节序规范 JSON**（零第三方依赖、无内嵌 JS 引擎，与 TS `serializeCanonicalJson()` / `stageHash()` 逐字节对齐）：对象键按 UTF-8 字节序排序，继续严格拒绝 `-0`、`NaN`、`±Inf`（含 `1e400` 溢出），正下溢（如 `1e-400`）归一化为 `0`，转义控制字符（`\b`/`\f`/`\n`/`\r`/`\t`/`\u00xx`）及 `\u2028`/`\u2029`，并将孤立 UTF-16 代理对规范化为字面 3 字节 UTF-8 `U+FFFD`（注意：旧持久化中含数字对象键、`U+2028`/`U+2029` 或孤立代理对的 stage 在升级后 `stageHash` 将相应变化）。黄金向量与 Go/Node.js 跨语言对拍测试覆盖数字键 UTF-8 序、Unicode/emoji 键序、孤立 surrogate 规范化、浮点指数、下溢和 subnormal 数。index/term 超过 JS 安全整数范围时拒绝。

快照格式为 2，严格校验 `version == 2` 并拒绝旧格式 1 及未知格式。v1→v2 属于不兼容协议升级，需先停止并升级全部 Go 副本和配套 Host/SDK，不支持 v1/v2 混跑。v2 内部增量能力（如 `mcp-ctrl-compaction-v1`）支持平滑滚动升级：**请务必按“先升级所有 `brain-service` 副本 → 再升级 Follower Host → 最后升级 Leader Host”的顺序执行**；Host 仅在检测到 `brain-service` 通告 `mcp-ctrl-compaction-v1` 时才启用 `runtime:mcp-ctrl:*` 独立控制通道（否则安全回退到 `runtime:mcp-exec:*`），避免旧 `brain-service` 跳过压缩导致 FSM 内存增长或旧 Follower 在快照回落时产生协议冲突。快照保存阶段、原回执、会话配置、history、queue、leadership/activation、已确认成员表/目录和应用事件窗口（`Restore()` 会自动忽略历史 v2 快照中遗留的旧成员操作未知字段）；不会只保存聊天文本。详情正文按总体设计由 Node 持久化，Brain 不代替 Node 结果存储。服务只提供确认事实，不进行模型选择或业务请求重试。

静态集群启动与运维检查见 [运行说明](../docs/BRAIN_DISTRIBUTED_RUNBOOK.md)。集群拓扑在 genesis 阶段静态确定（1/3/5 节点），运行期仅提供只读 `GET /v1/cluster/members` 巡检，不提供在线成员变更或自动缩容。
