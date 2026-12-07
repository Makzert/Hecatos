# Brain 分布式与结果按需读取：整体功能设计和实现方案

日期：2026-11-03。调研基线：`ee99353`，Pi SDK `0.84.2`。本文保留原始设计及首轮工程选择，“首版”和“已有”描述该轮背景。当前协议 v2 的接口、能力边界和实际验证见 [完整协议](BRAIN_RAFT_PROTOCOL.md) 与 [运行与验收](BRAIN_DISTRIBUTED_RUNBOOK.md)，未部署到生产环境。

网络分区模型下的完整协议见 [Brain Raft 完整协议](BRAIN_RAFT_PROTOCOL.md)。唯一 Host activation、恢复输入、成员增删及 1～5 副本迁移按该协议实现；历史固定三副本选择不再代表当前能力上限。

## 1. 已确认目标与工程默认

### 1.1 用户已确认的设计

1. 一个 Brain Raft 集群只有一个 leader，leader 是所有会话的唯一执行者。Follower 不独立调用模型、执行工具或消费会话事件。
2. 所有影响 Agent 后续执行、正式上下文及故障恢复的权威状态，先由多数派确认，再进入相应执行阶段。沿用“确认—执行”规则，不建立 Brain 与 Node 的跨系统原子事务。
3. 新 leader 从已确认状态接替。接替模型知道接替身份及原操作信息，先核实 Node；完成则取结果，执行中则观察，查无记录且原端点保证去重时允许原身份、原内容重试。系统不得因切主自动重发未核实的业务请求。
4. 完整 assistant 尚未确认的生成可以丢弃，按已确认上下文重生成，允许文字不同。
5. 模型可见的工具结果不超过 2 KiB 时直接返回；超过则只返回状态、退出码等元信息和详情引用，模型按需查询。
6. 详情必须持久保存在 Node，Node 重启后仍可查，直到回收条件满足才删除。详情回收不是命令未执行，命令历史按原策略保留。

### 1.2 本方案采用的工程默认

- 初轮交付固定三个投票副本及显式单节点配置；当前 v2 支持 1～5 voter、nonvoter 加入和动态成员 API。每个副本部署兼容 Go Brain 与 TS/Pi Host，只有 leader 绑定的唯一 Host 执行，具体边界见 [完整协议第 11～14 节](BRAIN_RAFT_PROTOCOL.md#11-网络分区的规范行为)。
- Go 共识实现选 `hashicorp/raft`，持久日志和 StableStore 选 `raft-boltdb/v2`，快照使用文件 SnapshotStore。具体版本在实现时锁定；不自行实现选举和日志复制。
- Node 结果首版存入现有 SQLite 的独立结果表，避免新增服务以及结果文件和数据库的双写发布问题。
- 详情回收先沿用已有容量淘汰思路：前台完成结果 512 个，BG 完成结果 256 个；Worker/其它大结果默认 256 个，可配置。持久详情按数据库中的完成时间选择，Node 重启不重置顺序。查询不续期；首版不凭空增加新的时间 TTL。
- 增加可配置的详情总字节预算，建议默认 1 GiB；优先回收最旧的可回收终态详情。该值是资源默认值，不是用户指定的要求。
- 2 KiB 指最终模型可见文本/结构化正文的 UTF-8 序列化字节数，包含必要元信息与 JSON 转义。原有用户媒体展示不计入模型文本；显式视觉调用继续走受管媒体路径，并独立保留可恢复来源。
- 主动读取详情采用分页，默认请求约 1 KiB，最终响应仍控制在 2 KiB；不把分页响应再次外置成引用。
- 第一版保持 `main` 分支，当前明确拒绝的树导航、压缩等入口继续拒绝；后续以可提交操作开放。不把另设 session owner、通用 outbox 或多执行者调度作为前置条件。

## 2. 总体结构与状态归属

```mermaid
flowchart TD
    UI[CLI / Web / 用户输入] --> B[Brain leader 接入]
    B --> Q[Raft 日志与确定性状态机]
    Q --> P[已确认状态投影]
    P --> H[Leader TS/Pi 宿主]
    H -->|确认执行意图| Q
    H -->|执行主路 / 原操作控制| N[Node Runtime]
    H -->|观察旁路| N
    N --> J[SQLite 命令历史与持久详情]
    N -->|小结果或详情引用| H
    H -->|确认最终 toolResult| Q
    Q --> V[正式上下文与客户端状态]
```

| 状态 | 权威位置 | 其它副本/缓存 |
|---|---|---|
| 会话身份、配置、阶段、history、队列和事件接收事实 | Brain Raft 状态机 | 各 TS 宿主的 SessionManager/Agent 运行视图 |
| 模型生成的正式上下文及已确认 assistant/toolResult | Brain Raft 状态机 | Web/CLI 正式消息视图 |
| 原 Node 请求、原身份、原序号及恢复决策 | 既有 Brain 阶段日志 | 未完成操作索引，可从日志重建 |
| Node 是否接受/完成命令、退出码与重试策略 | Node command journal / Worker 存储 | Brain 只确认自己观察到的事实 |
| 超过 2 KiB 的完整结果与采集日志 | Node 持久结果表 | 内存尾部仅作加速，不作为唯一来源 |
| 未确认 token 预览、HTTP 等待、定时器、Promise | 运行时临时状态 | 切主可丢弃或重建 |

Node 大详情不复制到 Brain。已经读入模型并获确认的分页内容是 Agent 状态，随其 toolResult 复制；之后 Node 回收源详情不影响这段已确认上下文。

## 3. Brain 共识服务

### 3.1 模块与持久化

新增独立 `brain-service/` Go 模块，与 Node Runtime 分离部署。它负责共识、状态转换、快照、查询和本机宿主接线，不执行模型或 Node 业务。

状态机首版使用内存物化状态，权威持久性来自 Raft 持久日志和应用快照；启动先恢复快照，再重放日志。无需同时新建一套业务 SQLite 来重复保存同一 Agent 事实。

使用库的 `Apply` future 时，同时检查共识调用错误和 FSM 返回的业务结果，完成 apply 后才返回阶段接受回执。官方接口明确 FSM 必须确定性，且 future 的业务拒绝与共识错误是两类结果。[HashiCorp FSM](https://github.com/hashicorp/raft/blob/main/fsm.go)、[ApplyFuture 文档](https://pkg.go.dev/github.com/hashicorp/raft#ApplyFuture)。持久 LogStore/StableStore 由既有 Bolt 后端提供。[官方后端](https://github.com/hashicorp/raft-boltdb)

### 3.2 状态机内容

| 内容 | 关键数据 |
|---|---|
| 集群与领导期 | clusterId、当前已确认 leadership、协议与编码版本 |
| 会话与配置 | sessionId、branchId、head、model/thinking、工具集合、恢复相关设置和实现版本 |
| 阶段索引 | stageId、内容 hash、原阶段和原回执 |
| 正式历史与队列 | history、steer/followUp/nextTurn/events、消费模式 |
| 生成 | generationId、用途、已确认上下文、assistant 终态 |
| 操作映射 | toolCallId 对应的已确认 node_request、原元信息、已观察状态、接受的结果 |
| 恢复轮次 | 同一会话的恢复上下文、查询回执与模型已确认决策 |
| Watcher 义务 | 待观察操作、原会话路由、投递接收/抑制事实；定时器不复制 |

恢复索引来自这些阶段，不另设会自动派发操作的事实库。模型密钥、Node token 使用部署凭据引用，不将认证 header 明文放入阶段。

### 3.3 确认命令与原子转换

最小命令包括：`BeginLeadership`、`CreateSession`、现有 `AppendStage`，以及通过 `context_change` 表达的配置变更和恢复轮次操作。优先扩展已有阶段 payload，不为每种内存字段增加独立服务。

一次 AppendStage 在 apply 内同时完成：

1. 检查协议、身份、规范编码和内容 hash。
2. 检查当前请求者的全局 leadership 凭据；旧宿主不能借重试取得继续执行资格。
3. 按 stageId 去重；同内容返回原回执，不同内容拒绝。原阶段的内容与原回执不因切主而改写，查询/重试使用当前请求者凭据。
4. 仅对尚不存在的新阶段检查 expectedHead，再原子更新阶段、history、queue、恢复索引和原回执。
5. 发布 applied 事件。

日志条目可以被共识提交但业务检查拒绝；只有业务接受回执才允许宿主推进该阶段。相同 stageId 重试不重复应用，也不重复产生后果。

沿用现有 MemoryStageStore 的“去重先于 expectedHead”顺序：已接受阶段已经推进 head，不能用原 expectedHead 先行拒绝它的同内容重试。

### 3.4 全局 leader 执行门

`BeginLeadership` 使用该日志条目的真实 Raft term/index 建立全局 leadership 凭据，不通过调试 Stats 字段作安全判断。沿用 HTTP 契约中的 ownerToken 字段作为兼容名称，其含义改为全局 leader 凭据，不建立 session owner 分配/续期协议。

上任顺序：

```text
当选 → BeginLeadership 在当前 term 提交并 apply
→ leader 本机投影追到该位置 → 恢复会话与接替上下文
→ 开放 leader 执行门 → 消费输入/事件并推进模型
```

只等待新 leader 本机可执行视图就绪，不等待全部 follower 的 TS 投影。Follower 的模型、业务工具、主动 watcher 轮询、自动 retry 和队列消费始终关闭。

领导权丢失立即关闭本机执行门并停止调度。无法获得多数派确认时，不确认新阶段、不启动未经确认的新副作用；允许本地安全取消等待与生成。已经启动的 Node 作业仍按其协议结束。

每个异步回调和实际派发前检查当前 gate/generation。已确认请求的旧在途包仍可能迟到，按原操作身份去重处理；不声称 gate 能撤回网络包。

### 3.5 HTTP、读取与 applied 流

保留现有 `/v1/stages`、stage lookup、history/stages/queue 路径，补充：

| 接口 | 用途 |
|---|---|
| `GET /v1/cluster/leadership` | 本机角色、leader 地址、leadership 标识、commit/applied 位置 |
| `POST /v1/sessions` | 创建可恢复会话并确认初始配置 |
| `GET /v1/sessions/{id}/recovery-view` | 同一应用位置的配置、历史、队列、阶段/恢复材料 |
| `GET /v1/applied?after={index}` | 可重连的已应用变更流；重复交付由投影幂等处理 |

接替读取先验证 leader 有效性，再等待应用屏障，在 FSM 锁内取得同一位置的视图。HashiCorp 提供 VerifyLeader 与 Barrier，分别用于验证领导权和等待前序操作应用；不能把普通本地 GET 当作这一保证。[API 文档](https://pkg.go.dev/github.com/hashicorp/raft)

客户端用户输入可从任一接入点转交 leader，保留原 admission ID。运行时阶段提交只能由当前 leader 宿主发起，不能把旧宿主写入透明代理成合法执行。

applied 游标被快照压缩后，返回恢复快照和新游标。快照包括去重原回执、所有权威状态及 schema 版本，快照与随后日志一起可完整重建。

### 3.6 编码与尺寸

Go/TS 统一采用 **UTF-8 字节序规范 JSON** 语义计算 `stageHash`（严格对齐 Go 1.26.5 标准库 `encoding/json` 启用 `SetEscapeHTML(false)`，并由跨语言黄金 fixtures 锁定）：对象键按 UTF-8 字节序排序（不再做 V8/JS 数组索引重排），字符串输出 `\b`/`\f`/`\n`/`\r`/`\t`/`\"`/`\\`、其余 `\u0000`–`\u001f`、`\u2028`/`\u2029` 且不转义 `<`/`>`/`&`，孤立 UTF-16 代理对归一化为字面 3 字节 UTF-8 `U+FFFD`（同键后写覆盖）；继续严格拒绝 `-0`、`NaN`、`Infinity` 及非规范值，不将其宣称为 JCS。

覆盖数字形式键（如 `"01"` < `"10"` < `"2"`）、Unicode/孤立代理对归一化、浮点指数、`undefined` 缺省、非法数值（含 `-0`），以及 `serializedBody` 字符串逐字保留。注意：相较早期按 ECMAScript 属性顺序编码的历史版本，含数字形式对象键或孤立代理对的旧持久化 stage 会产生不同的 `contentHash`。首版 index/term 只允许 JS 安全整数范围，越界明确拒绝，不静默丢精度。

2 KiB 是模型工具结果预算，不是所有 Raft 阶段大小上限。当前 transfer 分块精确请求可能包含约 2.67 MiB base64，生成上下文也可能较大；服务必须给出匹配的请求限额与背压。首版保持阶段完整语义，性能阶段再做可验证的内容去重复用，不能只记录会被 Node 回收的引用替代已确认 Agent 输入。

## 4. SDK 状态投影与模型主导接替

### 4.1 统一应用入口

新增内部 `applyCommittedStage(stageId,index,stage,receipt)`，live 提交回执和 applied 重放都汇入此入口，按 stageId/index 幂等更新运行视图。

当前 SDK 的 message_end 成功后会自行 append；接入 applied 流时必须同时改掉受管模式下的重复写入点，不能让 live 路径与重放各 push 一遍。投影不重新执行 message 改写 hook、不重新 propose，也不在 follower 上启动模型或工具。普通非受管 Pi 保持原路径。

SessionManager 已支持原 ID 的内存实例及消息/model/thinking 投影，直接复用。配置的初始值和后续变更必须从确认记录取得，不能切主时悄悄换成本机默认工具集、profile 或 provider 配置。

### 4.2 恢复启动

1. 暂不调用会触发事件消费的 markReady，不开放 watcher 投递和普通模型循环。
2. 取得 recovery-view，重建原 sessionId、history、队列、配置、未完成工具组和原 Node 请求。
3. 丢弃未确认预览及临时调用栈；已确认结果与终态保留。
4. 在模型实际可见的 content/system context 中加入接替身份、leadership、确认位置及 operationRef 清单。不能只放 details，因为现有 custom→LLM 转换会丢弃 details。
5. 完成恢复轮次装配后才开放会话输入/事件处理。用户新输入可先确认入队，不抢在恢复装配前消费。

### 4.3 未完成工具组与恢复轮次

主历史可能停在 assistant 已确认、部分 toolResult 未确认。保留这份事实，不删除原 assistant，也不将 SDK 自动补的 `No result provided` 当作 Node 失败。

同一会话进入 `recovering` 模式，构造可被供应商接受的恢复模型视图：已完成上下文照常提供；未完成调用以明确的待核实清单表达。主历史不伪造完成结果。恢复轮次的模型消息、查询回执和决策同样记录在这一会话的阶段日志中，作为上下文投影数据，不引入另一个 owner 或并行消费者。

恢复模型可选择：观察原操作、等待事件、采纳已观察终态、原身份重试、取消原操作或保留 unknown。宿主只校验和执行已经确认的选择，不自行因 failover 重发业务请求。

该会话处于 recovering 时，允许观察 action；有后果的工具动作只能通过指向原操作的恢复分支执行。普通新 exec/write/send 等业务入口暂缓，不能分配新 ID 绕过原身份重试约束。不相关会话仍可正常推进。新协议进一步区分输入与执行：已确认 steer 可以干预恢复，followUp 的新任务继续排队；读到 steer 仍不开放新业务工具门。实现同时去除整会话 drain 冻结，避免 steer 挡住 events，详见 [恢复输入协议](BRAIN_RAFT_PROTOCOL.md#82-恢复期间的用户输入)。

采用按原 toolCallId 关联的结果映射回填主上下文。恢复模型的工具调用与原调用各有自己的身份；原结果回填是显式确认的状态转换。LLM 上下文由确定性投影保证 assistant/toolResult 配对合法，不把旧结果简单追加到新 assistant 后面形成孤立工具结果。每次实际生成前再次确认最终 generation_context。

原工具组结果齐备或得到明确的合法终态后退出 recovering，回到主循环。多个会话由同一个 leader 调度，可以并行推进；恢复某 Node 的未决操作不必冻结所有不相关会话。

### 4.4 两种“未知”必须分开

| 情况 | 处理 |
|---|---|
| Stage 提交回执未知 | 按原 stageId 核实；此分支不绕过确认继续推进 |
| node_request 已确认，Node 结果未知 | 保留业务待核实状态；仍允许模型确认查询与控制动作 |

不能把第二种状态塞进 Coordinator 的 unresolved commit 阻断逻辑，否则模型连核实动作都无法提交。

### 4.5 生成与停止

完整 assistant 确认前只展示预览，不能执行其工具调用。切主可撤回预览并重生成；不恢复供应商内部 decode 状态。

正常 abort 和生成 error 都沿用已有 assistant 终态确认路径，分别保留 aborted/error；不新增“idle stop 跨切主永久禁用事件”的承诺。独立 session_wait 从确认历史修复 interrupted 状态，不恢复 Promise。

允许可从确认状态与固定代码确定导出的 provider 编码。会引入额外语义输入的 provider hook 必须在最终生成上下文确认前完成，或在受管模式明确拒绝；屏障错误不得被通用 hook catch 吞掉。认证凭据不入日志。

## 5. 主路、观察旁路与原操作控制

### 5.1 按 action 语义分流

| 路由 | 操作 | 约束 |
|---|---|---|
| 执行主路 | 新 exec/write/edit、Worker send、transfer 步骤等 | 先确认精确意图，再按 Node 命令身份/序号执行 |
| 观察旁路 | command/status/head/list、BG/Worker 状态、详情分页 | 不等待被观察的 Node lane，不分配新的变更 seq；模型调用与结果仍经确认 |
| 原操作控制 | cancel、respond、reconcile、retry | 属于有后果的动作，先确认；按目标引用走专用控制入口，不排在目标自身后面 |

这仍是执行与观察两类语义；控制只是执行类的定向入口。不能根据 shell 文本自称只读就将任意 node_exec 放到旁路。

优先复用 Node 的 `/job/status`、`/job/cancel`、`/command/*`、Worker 及 transfer 观察接口。查询 running/unknown 的原任务不应先通过“没有未决任务才可执行新命令”的检查。

### 5.2 模型工具的兼容扩展

采用现有工具扩展，保持原工具名和正常参数可用：

| 工具 | 新增分支 |
|---|---|
| `node_status` | 可传 operationRef，查询原操作；无引用时保持当前健康面板行为 |
| `node_read` | 可传 resultRef、section、offset、limit，读取持久详情；与 path 分支互斥 |
| 对应原业务工具 | 可传 `recovery:{operationRef,action}`，action 为 retry/adopt/cancel 中该工具支持的子集；与普通新操作参数互斥 |

共同的恢复分支在工具 wrapper 中校验引用，再调用类型适配器；模型不能在旧 ID 下另填新 URL、正文、seq。operationRef 指向同会话已确认请求阶段，宿主从中取得原 toolCall、Node、command/native IDs、原 stream/seq、方法/正文及 hash。

`adopt` 只能采纳已确认观察回执中的真实终态，宿主格式化结果并关联原 toolCall，不能让模型编造工具执行结果。普通 write/edit 的 Node replay envelope 应先解包成一致结果，避免现有 `Wrote undefined...` 路径。

### 5.3 原身份重试

重试前必须已有原身份观察，且模型已选择 retry 并经阶段确认。实际派发原 serializedBody、原目标、原 commandId/stream/seq 或 Worker tuple，不走普通 enqueueNodeCommand 重新分配。

详情过期、命令 unknown、Node 换库、历史留存窗口已过，都不等价于“可以重新执行”。为区分去重域，Node 在 SQLite 中记录稳定 journalEpoch，重启不变、换库才变，观察与请求引用携带该标识。新受管请求通过请求头/准入元信息携带预期 epoch，不改写原业务 serializedBody；Node 在启动业务前拒绝 epoch 不匹配的请求，包括旧在途包。

同 epoch、同 stream 下，若历史已清理且原 seq 已被 head 覆盖（originalSeq ≤ head），返回明确的不可恢复/已过留存窗口状态，不通过新 seq 重做原请求。只有查无原记录且 originalSeq = head+1、仍满足该端点的原身份去重/准入规则时，才是模型可选择原身份重试的候选；查无记录本身不是执行授权。

取消只在原操作协议内处理。对尚未收到、但可能有旧请求在途的命令，不能把一次 cancel 404 解释为永久取消；需要在 Node 原命令准入协议记录取消终态/拒绝迟到启动，或者保留未确认取消状态继续核实。首版不伪装已成功取消。

## 6. 2 KiB 返回与 Node 持久详情

### 6.1 统一结果契约

Node 先生成原始结构化结果并持久化。Gateway 规范化最终模型正文后做 UTF-8 字节计量：候选完整正文 ≤2048B 则 inline，超出则返回固定元信息；元信息本身也必须 ≤2048B。

示意：

```json
{
  "commandId": "C1",
  "status": "succeeded",
  "exitCode": 0,
  "resultMode": "reference",
  "resultRef": {"node": "build-node", "id": "R1"},
  "resultBytes": 58231,
  "resultState": "ready",
  "captureComplete": true
}
```

所有终态结果都有稳定 result ID，包括小结果；同操作重试与查询返回同一身份。超额 error 文本、Worker 回答、BG/Worker 异步通知也执行该预算，避免绕过同步工具返回限制。

最终小 toolResult 先获 Brain 确认，再进入正式模型上下文。不要在确认后继续添加大日志或执行额外消息改写。2 KiB 阈值不通过截断整段 JSON 实现。

### 6.2 SQLite 表与原子终态

在现有 Node 数据库新增：

```text
result_objects
  result_id PRIMARY KEY
  source_kind, source_id UNIQUE
  state                         collecting / ready / incomplete / expired
  result_format, manifest_json
  total_bytes, content_hash
  created_at, finalized_at
  publication_complete
  retention_class, expired_at, expire_reason

result_chunks
  result_id, section, byte_offset
  data BLOB
  PRIMARY KEY(result_id, section, byte_offset)
```

source_id 绑定 commandId，或 Worker session/turn/request 等原生身份。manifest 记录结构化结果与 stdout/stderr 的字节范围、类型、采集是否完整；不使用进程重启会变化的 instanceId 作为结果引用。

stdout/stderr 从执行源头分块追加到 SQLite，内存 ring buffer 仅作尾部加速。不能到结束后才从 1 MiB 环缓存补存“全文”。需要界定原采集上限并显式返回 captureComplete/captureLimitReached；如果设置采集上限，不得把受限结果宣称为无限完整日志。

对 journal 覆盖的命令，结果 manifest 固化、结果引用、小回执和命令终态在同一 SQLite 事务提交，成功后才发布可恢复终态。执行期间可以批量追加，但已经确认可读的页必须落盘；进程终止前尚未落盘的尾部只能标记 incomplete。

Node 重启后，ready 的详情原样可查；collecting 对应的操作按现有中断规则变为 unknown/incomplete，不因重启删除已有分块。即使日志采集失败，也须保留实际执行状态/退出码与明确的采集错误，不把“保存详情失败”转换成“应再执行一次业务命令”。

Worker 先保留现有 JSON 请求/会话存储：SQLite 先固化结果并保持 publication_complete=false，再持久化 JSON 终态/ref，最后标记发布完成；成功 ACK 前两者都应落盘。发布未完成的结果不参与 GC。启动先按源身份修复 SQLite→JSON 发布间隙，再开放状态/详情读取和容量 GC；JSON 已持久但标记未更新时幂等补标记。不要声称 JSON 和 SQLite 天然在同一事务；后续可单独迁移 Worker 状态存储。journal 命令在终态事务内一并设置 publication_complete=true。

### 6.3 详情查询

Node 新增只读：

```text
POST /result/status  {resultId}
POST /result/read    {resultId, section, offset, limit}
```

section 支持 payload/stdout/stderr。返回 state、data、nextOffset、eof、totalBytes、hash 或对应的短元信息。默认读取约 1 KiB，编码后超出正文预算则减少页面；文本不切断 UTF-8 字符，二进制采用 base64 并计算编码膨胀。

分页读取是明确查询，不会再次因为源结果大于 2 KiB 而只返回同一个引用，避免递归外置。未知引用返回 404；已回收详情返回 410/result_expired，携带原操作的短状态。读取失败或详情过期不代表原命令不存在。

### 6.4 持久详情回收

复用现有任务完成/注册触发点，但按持久 result_objects 执行选择，不能仅依赖重启即丢失的内存 Map。新增启动扫描和周期容量核对，避免低活动时错过已经满足的清理条件。

- BG 已完成详情保留 256 个；前台已完成详情 512 个；Worker/其它默认 256 个。按 finalized_at 最旧优先，查询不更新淘汰顺序。
- 详情总字节预算作为另一个容量条件，优先回收最旧的可回收终态。运行中、终态尚未持久完成的结果不进入正常回收。
- 详情 GC 在事务内删除 chunks，将对象置 expired，保留来源、原大小、hash 和原因；不删除 command 的执行终态。
- 内存任务索引和持久详情可独立淘汰，但使用相同留存策略。内存索引被淘汰后，状态/详情从 SQLite 查询；Node 重启不能让尚未满足回收条件的详情消失。
- 现有 journal 维护的 30 天资格及 64 MiB/10,000 条触发规则继续管理命令历史，不作为详情的时间 TTL；不是严格的磁盘大小上限。历史清理后原序号仍不能用于重新启动。
- 若没有新任务且未超容量，详情可以继续保留；当前约定不要求“不查询若干分钟必删”。后续若加时间 TTL，作为独立配置明确，不与 transfer 的 30 分钟闲置过期混用。
- 容量无法通过合法回收释放时，明确报告采集预算/存储异常；不静默吞日志后仍标 captureComplete=true。

现有 transfer 闲置 30 分钟与遗留上传临时文件 24 小时清理保持原义，不用于删除正常业务文件。详情查询结果按 Agent toolResult 确认，查询本身不为原业务命令分配新序号。

## 7. 现有工具与恢复适配覆盖

| 类型 | 观察与续接依据 | 需要实现的适配 |
|---|---|---|
| exec/session exec、write/edit/fs | 原 commandId/hash/stream/seq 与 SQLite 结果 | 原操作观察、合法 replay 解包、结果回填；session exec 连接取消后按实际终态处理，不承诺恢复 OS 进程 |
| BG / 普通 node_exec | commandId → bg/job 身份 → 原状态与 resultRef | ACK 丢失可按 commandId 查，不依赖模型先拥有 bgId；日志持久化与新预算 |
| Worker start/send/respond | 已确认 Worker session/turn/request 身份 | 原 tuple 查询；符合条件时原内容重试；替换现有“跟踪过就永不重提”的单一策略；持久详情发布 |
| transfer | 原请求、活资源身份、ranges、源版本/hash | 逐类型恢复，不重跑整个工具；先确认有序 manifest、稳定文件子 ID，再遍历；源变更按冲突处理 |
| update / legacy 非去重端点 | 已确认目标/hash 与 health 观察 | 丢回执后继续观察；没有去重保证时不自动重试，不能套通用 retry |
| media | 原 Node 资源及已确认模型输入/展示引用 | 明确文本预算与显式媒体数据；需进入模型的内容有可恢复来源 |
| /direct | 当前独立于 Brain 工具循环 | 本期不承诺随 Brain 切主，保持显式独立入口 |

本地 upload/download/update 制品路径必须绑定实际资源所在 Node 或已有明确持久来源，不能把“当前 leader 本地路径”默认为跨机器同一资源；可以在受管模式限制尚未适配入口。

## 8. Watcher 与前端

Watcher 从确认操作、取消/抑制决定、已接收事件和 Node 当前事实重建。现有 poll、稳定 deliveryId、postEvent 和队列去重继续复用，本机 JSON 退化为缓存/普通模式兼容来源。

同一事件的身份、原时间与内容快照稳定，避免新 leader 以新的 startedAt 构造相同 ID、不同 hash。BG/Worker 结果事件也只携带符合 2 KiB 契约的小结果或引用。

客户端区分正式 stage 与临时预览。预览携带 clusterId、leadership、sessionId、generationId、sequence；重连先校准正式历史，再接受当前生成帧。切主丢弃旧预览，最终消息按 stageId 合并，防止预览与确认消息重复显示。

任何接入点都可以定位当前 leader；转发用户输入保留操作 ID。用户可见“已收到”以入队阶段确认作为依据，不依赖本机浏览器或 follower 接收。详情界面显式显示可读取/已回收，点击按页拉取，不自动整份注入模型。

## 9. 文件级实施位置

新增路径为规划，现有路径职责可复用：

| 路径 | 工作 |
|---|---|
| `brain-service/cmd/brain-service/` | 集群配置、启动、健康、退出 |
| `brain-service/internal/consensus/` | Raft、Bolt 存储、快照、领导事件 |
| `brain-service/internal/fsm/` | 阶段转换、索引、恢复视图、原回执 |
| `brain-service/internal/httpapi/`、`wire/` | HTTP/applied 流、版本和规范编码 |
| `control-plane/brain/replica-runtime.ts` | 本机角色、执行门、启动顺序 |
| `control-plane/brain/committed-projection.ts` | 幂等应用、SessionManager 投影 |
| `control-plane/brain/recovery-context.ts` | 恢复模型视图、接替说明、结果配对 |
| `control-plane/brain/recovery-actions.ts` | operationRef 校验、模型决策的执行适配 |
| 现有 stage-store/coordinator/http-stage-store | 全局 leadership 凭据、查询/恢复视图接线、未决提交核实 |
| 现有 sdk-patches/apply-sdk-fork | 统一受管状态应用、配置屏障、hook 与 generation 身份 |
| Gateway tools/command-lanes/node-client | action 分路、原身份执行、结果 envelope 解包 |
| Gateway tool-result/watchers/worker/transfer | 2 KiB 预算、详情引用、恢复义务与复合工具适配 |
| `node-agent/result_store.go`、`result_http.go`、`result_gc.go` | SQLite 结果分块、分页和回收 |
| 现有 journal/exec/background/worker/job/http_server | 结果事务、持久采集、状态查询、回收触发、兼容路由 |
| `contracts/fixtures/` | 小结果、大结果、过期、原请求恢复和错误语义 |
| 独立 pi-web checkout | leader 重连、生成预览、分页详情；单独 CI 验证 |

## 10. 分阶段交付

| 阶段 | 交付 | 通过条件 |
|---|---|---|
| P0 契约锁定 | 2 KiB envelope、resultRef、operationRef、路由分类、跨语言 fixtures、SDK 投影入口设计 | Go/TS 接受相同 fixtures；重复阶段不受旧 expectedHead 阻挡；没有新的 owner/outbox 前置 |
| P1 Node 持久详情 | SQLite 分块、exec/session/BG/Worker 结果、分页、GC 与能力通告 | 大结果跨 Node 重启可读；满足回收条件后明确过期；小回执/分页不超预算 |
| P2 Gateway 观察与控制 | 扩展现有工具、查询旁路、原身份 retry/adopt/cancel、replay 解包 | running/unknown 不阻塞自身核实；未确认模型决策不派发重试；recovering 的普通新业务入口不能绕过约束 |
| P3 状态机与宿主投影 | 提取确定性 apply、单节点持久共识服务、幂等投影和恢复轮次 | 杀 Pi 进程后只靠确认状态进入接替模型；不重放已完成操作 |
| P4 三副本 Raft | 固定三成员、领导屏障、applied 流、恢复快照、生产 gate | 单副本故障继续服务；少数派不推进；全重启可恢复；无需等待全部 follower |
| P5 功能与发布收口 | transfer/update/media 适配、Watcher、Web、运行配置与升级 | 默认开放工具全有类型化恢复语义；未适配入口显式拒绝；端到端故障矩阵通过 |

P1/P2 与 P3 的纯状态机工作可并行；P4 依赖已经通过的 P3，不用三副本演示代替恢复验收。各阶段仅在通过相应能力检查后开放功能，不提前解除当前“没有真实多数派后端就拒绝受管启动”的保护。

## 11. 验收矩阵

| 场景 | 必须满足 |
|---|---|
| 阶段提交成功但 ACK 丢失 | 原 ID 返回原回执，不重复应用 |
| queue_take 确认后、SDK 应用前死亡 | 原输入不丢、不重复入队，接替从确认位置继续 |
| live ACK 与 applied 事件重复/乱序 | SDK、队列和正式消息只应用一次 |
| 新 leader 本机尚未重建完成 | 模型、工具和事件消费执行计数为零 |
| follower 收到输入/事件 | 可转发或缓存展示，不独立执行 |
| 原 assistant 有 A/B，A结果已确认、B未知 | 模型实际收到 A 的已确认正文、B 的原参数/身份及 unknown 状态；供应商消息配对合法；A不重发，模型先核实B |
| 新主模型尚未选择 retry | 没有新的原业务 POST |
| recovering 模型尝试普通新 exec/write/send | 明确暂缓，不分配新身份绕过恢复分支；观察仍可用 |
| 查无记录且允许重试 | 模型确认后仍是原 ID、原 hash、原 seq 和原正文 |
| 旧在途包与新主原身份重试交错 | Node 不重复产生同一操作副作用 |
| 原操作 running/unknown | 观察可用；取消等动作仍先确认，不能被目标自身排队挡住 |
| 详情 expired / 历史清理 / journalEpoch 变化 | 不误判原命令未执行，不自动换 ID 重做 |
| 正常 abort/error，或未确认生成中断 | 保留已确认终态；未确认预览按既定规则丢弃重来 |
| 2047/2048/2049B、汉字、emoji、控制字符 | 以最终 UTF-8/JSON 字节计量，始终有效 JSON |
| 超大同步结果、BG结果、Worker回答和异步通知 | 首次只回短回执；详情显式按页读；没有绕预算的大事件 |
| 执行/详情/终态发布任一点杀进程 | 不声称持久 ready 却指向未保存内容；已公布详情重启可读 |
| Worker SQLite 已固化、JSON 尚未发布时达到容量阈值或重启 | 详情不被提前 GC；启动先完成发布修复，再开放查询与 GC |
| 详情超容量、256/512 淘汰、Node重启 | 正常回收可复现；未满足回收条件的详情不因内存索引丢失而消失 |
| 查询与GC并发 | 得到完整页面或明确expired，不返回半个损坏结果 |
| 数据盘写满或采集异常 | 保留业务执行事实、明确不完整，不由存储失败触发业务重跑 |
| 少数派分区、leader退出、全部重启、快照恢复 | 未确认阶段不执行，已确认状态与去重原回执保持 |
| provider hook、配置/profile/toolset | 可恢复权威变更先确认；未覆盖入口明确拒绝，屏障异常传播 |
| 新旧 Node/SDK 混用 | capability 不足时明确限制，不把旧尾部缓存冒充完整持久详情 |

新增 tests 应针对这些可观察行为，不为每个内部 helper 镜像实现。沿用 Go tests/race、TS typecheck/test、跨语言 fixtures；真实集群增加三进程复制与故障注入。独立 pi-web 的验证不能用主仓 TS 测试替代。

## 12. 兼容、部署与完成定义

Node 新能力建议命名 `result-reference-v1`、`result-read-v1`、`result-durable-v1`、`command-recovery-v1`。普通模式保留现有路由；受管模式按所需能力开放操作，不静默降级。旧 SQLite 做增量迁移，旧结果若已经截断或仅有尾部，明确历史详情不可恢复，不伪造补齐。

SDK 继续固定 0.84.2，补丁与 hash 清单是唯一安装来源；验证干净安装、重复安装与漂移拒绝，覆盖嵌套 agent-core 和独立 pi-web 所用副本。变更配置、profile、工具集合等权威状态的入口统一纳入阶段应用，不能靠重载本机文件替代。

部署配置至少包括 clusterId/replicaId、固定 peers、Raft/API 地址、持久 stateDir、本机宿主路径、配置与补丁版本、Node 凭据引用和结果容量。每个副本的数据目录独立，节点间网络使用现有可信传输与服务认证；不能复制同一 Raft 身份作为新副本。

Web/CLI 显示当前 leader、可接收/恢复中/不可确认状态，以及详情可用性。观测记录阶段 ID、确认/applied 位置、leadership、恢复中操作和详情存储量；不记录认证密钥。

完成定义：不仅能选出 leader，还能在原请求已确认、Node已开始/结束、Brain尚未确认结果的窗口切主，由接替模型先核实原操作，按允许语义继续；大结果不自动占用上下文，Node重启后详情可读，回收后不会把任务误判为未发生。达到该行为后才称 Brain 分布式运行完成。

当前实现入口及验证见 [运行与验收](BRAIN_DISTRIBUTED_RUNBOOK.md)。
