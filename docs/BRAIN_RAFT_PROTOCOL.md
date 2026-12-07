# Brain Raft 完整协议：网络分区模型

版本：1.4，2026-12-04。HTTP 协议版本为 2，FSM 快照格式为 2；采用静态 1/3/5 节点 Go Raft 控制面（单一权威持久化 FSM，亦用于 `--local` 嵌入式单节点模式）与双边两阶段状态机（Brain Stage ↔ Node SQLite Journal）。本文规定协议与验收边界；工作区实现对照见第 16 节。现有实现说明见 [运行与验收](BRAIN_DISTRIBUTED_RUNBOOK.md)，历史设计见 [整体设计](BRAIN_DISTRIBUTED_DESIGN.md)。两者与本协议的目标约束不一致时，以本协议为后续实现依据。

本文中的“必须”“禁止”是协议约束；“建议”是可调整的工程默认。用户已确定的前提列于第 1 节；实现和验证记录分别以第 16 节及运行说明为准，不将历史测试自动算作新能力已验收。

## 1. 范围与故障模型

### 1.1 已确定的前提

1. 同一集群只有一个可获当前多数派确认的有效 Raft leader；该 leader 所属的唯一有效 Host 是全部会话的执行者。旧副本可暂时自认为 leader，但这不授予新执行资格。Follower 不独立调用模型、派发业务或消费会话队列，不另设 session owner。
2. 权威 Agent 状态先经多数派确认，再推进相应执行。确认—执行是跨系统的执行规则，不是 Brain 与 Node 的原子事务。
3. 新执行者具有接替身份和已确认上下文；模型先核实原 Node 操作，再决定观察、采纳、取消或允许的原身份重试。宿主不得因切主盲目重放业务。
4. 未确认的模型生成和预览可以撤回、丢弃、重新生成；无需恢复原 decode 或相同文字。
5. 模型可见工具文本/结构化正文以 32 KiB 为返回预算；大详情暂存在 Node，按需分页，按已约定策略正常回收。
6. 本协议只处理网络分区。持久数据完整且不回滚；节点遵守协议，不考虑恶意节点、磁盘损坏、备份回滚或强制重建。

### 1.2 网络故障的含义

允许请求、响应及事件丢失、延迟、重复、乱序，允许单向不可达和连接中断。Brain↔Brain、Host↔Brain、Host↔Node、客户端↔Host、Host↔模型供应商可以分别故障。超时只能证明本轮等待结束，不能证明远端未处理。

断联进程可能继续运行；远端已经接受的请求也可能继续。安全保证在任意网络延迟下成立；自动恢复推进以所需节点间通信最终稳定、存储和调度正常为条件。超时参数用于检测与退避，不作为“旧请求绝不再到达”的证明。

正常 GC 属于既定生命周期，不属于本协议排除的意外数据丢失。因此必须单独声明：任意长分区后，不承诺仍能读取全部原始详情。

本范围禁止将失联解释为丢失身份、自动缩容、重新 bootstrap、调用 RecoverCluster 或回滚状态。数据损坏/回滚不进入本协议的自动恢复路径。

## 2. 对象、身份与位置

| 对象 | 身份与含义 |
|---|---|
| 集群 | clusterId；从创建到恢复通信保持不变 |
| Raft 副本 | replicaId/memberId + 独立持久目录；同一身份不能同时运行两个实例 |
| voter | 静态 1/3/5 节点集群中的投票成员，参加选举和确认；不提供在线动态成员重配置 |
| 领导期 | 实际 Raft term 及已应用 BeginLeadership 的 index；不是本机自称 leader |
| Host activation | leader 附属执行进程的一次全局执行资格，绑定 hostInstanceId；不是 session owner |
| 会话 | sessionId、branchId；首版 branchId 固定 main |
| 阶段 | 集群内唯一 stageId + contentHash；相同身份不能改写内容 |
| 用户输入 | admission/operationId，绑定原会话、lane 和内容；网络重试保持不变 |
| 工具调用实例 | callInstanceId 绑定 assistant 声明阶段及 provider toolCallId；provider ID 可在后续轮次复用，不能作为全会话完成键 |
| Node 原操作 | operationRef 指向确认调用/请求；含 call_only 或 request_confirmed 阶段，后者绑定 Node、原 toolCallId、正文、command/native ID、适用的 stream/seq、去重域 |
| 事件 | 稳定 deliveryId；同一逻辑事件重投不换 ID、时间或内容快照 |

必须分别命名以下位置，禁止统称为 applied index 后混用：

| 位置 | 可以证明什么 |
|---|---|
| raftCommitIndex | Raft 已确认到的位置，不表示业务已接受或 FSM 已消费 |
| raftDispatchedIndex | 库 AppliedIndex 的观察值；可能仅表示已送入 FSM channel |
| fsmAppliedIndex | 本 FSM 已实际消费的命令/配置位置；可包含业务拒绝和去重条目 |
| leadershipIndex / activationIndex | 创建当前领导期/Host 执行资格的具体已确认位置 |
| committedConfigIndex | ConfigurationStore 实际消费的最新确认成员配置位置 |
| branchHead | 该分支最后接受的阶段位置，不随每个 Raft 内部条目增长 |
| projectionCursor | 已完整安装的快照切面或已消费事实流游标；不能用“收到最大编号”替代完整应用 |

位置允许跳号且不必彼此相等。term/index 使用不丢精度的编码；现有 Go/TS 契约使用 JS 安全整数，超出必须拒绝。旧阶段的原回执不得因切主重新编号。

## 3. 核心不变量

I1. 任何新权威阶段，只有被当前授权来源接受后，才能推进其依赖的执行。

I2. Raft 提交成功与业务接受是两件事。FSM 拒绝的日志条目不能授权模型或工具执行。

I3. 每个时刻最多一个 Host activation 获准提出新的执行阶段。旧资格永久失效，不能通过刷新凭据或嵌套调用借用新资格。

I4. 已确认状态不会因正常分区或切主撤销；未确认日志尾部和预览可以被覆盖或丢弃。

I5. 已确认请求与 Node 副作用不是一个原子操作；其间允许结果未知。未知不得被伪造为未执行、失败或取消成功。

I6. 原身份重试必须保持原目标、正文、ID、原生 tuple、stream/seq 和去重域；禁止用新身份伪装恢复。

I7. 观察旁路只绕过业务 lane 的等待；模型生成、工具调用、观察结果与恢复决策仍按 Agent 确认规则处理。

I8. 网络分区不自动改变投票成员表，不允许少数派自行 bootstrap 成新集群。

I9. 队列可靠接收不等待模型执行；取队列时删除条目与写入正式历史在同一 FSM 转换内完成。

I10. 详情过期不撤销业务终态；采集不完整不等于业务失败；观察超时不等于作业结束。

“唯一执行者”表示唯一权威执行资格，不承诺旧供应商计算、已发网络包或 Node 作业能在切主瞬间物理停止。此前已授权的在途工作仍可能结束；它的新输出须再次确认，原操作按原身份核实。

### 3.1 Raft 内核与应用层的职责

固定使用 HashiCorp Raft v1.8.0 与 raft-boltdb/v2 v2.4.2；本协议不在 TS/Host 中另实现投票、提交计票或日志冲突修复。

| 内核职责 | 本项目必须遵守的边界 |
|---|---|
| term/vote 与选举 | 由库按投票身份及日志新旧判断；term/votedFor 和日志使用持久存储，不能用 Host 心跳自封 leader |
| 复制与冲突修复 | AppendEntries/快照传输由库处理；少数派未确认尾部可覆盖，不能把“本地有条日志”当阶段回执 |
| 提交与应用 | 由库确定可提交前缀；业务只采用 FSM 接受结果，不能在 Apply 入队或 future 未知时提前执行 |
| 任期转换 | 库完成选主后仍需本 term 的应用层领导期与 activation；先前任期的日志不等于旧 Host 仍可提出新阶段 |
| 快照与压缩 | 库负责传输和日志衔接；FSM 负责同切面快照、恢复与去重状态完整性 |
| 超时/leader lease | 用于探测、选举及减少无效等待；库内 lease 不自动变成 Host 或 Node 的安全租约 |

FSM 不读取外部 Node、不调用模型，不以本机时钟、随机数、文件配置或网络响应决定同一命令的结果。语义所需 ID、时间、参数等在提交前固定；Raft term/index 取真实日志元数据。恢复索引可以由确认事实重建，但重建与增量应用必须一致。

滚动升级只允许能读取既有日志/快照并维持相同 FSM 语义的兼容版本。未知 schema 或不支持的编码版本应拒绝接入/激活；不得让部分副本以另一套规则解释相同日志。新能力的协商见第 14 节。

## 4. 状态机与执行门

### 4.1 副本与 Host

```mermaid
stateDiagram-v2
    [*] --> Starting
    Starting --> Follower
    Follower --> Candidate
    Candidate --> LeaderPreparing: Raft 当选
    LeaderPreparing --> LeaderExecutable: 领导期/activation确认、投影与上下文就绪
    LeaderExecutable --> QuorumUnavailable: 多数派验证失败或资格失效
    LeaderPreparing --> QuorumUnavailable: 准备期间失联
    QuorumUnavailable --> LeaderPreparing: 重新验证仍有领导资格
    QuorumUnavailable --> Follower: 发现其他leader
    LeaderExecutable --> Follower: 失去领导权
```

本地 role、发现到的 leader 地址和缓存 readiness 都是观察值，不能独自授权执行。现有约 500ms 轮询及 3 秒门缓存不是安全租约，也不构成瞬时撤销保证。

### 4.2 唯一 Host activation

leader 是 Go 共识服务与其唯一 TS/Pi Host 组成的执行单元。协议必须同时具备：

1. 每个 Host 实例使用独立的 hostInstanceId 与私有 bindNonce，并绑定预期 replicaId；由已确认 activation 拒绝另一个独立实例静默附着同一个 leader。进程监督负责启动生命周期，不以本地锁文件授予执行资格。
2. 全局 activation 记录绑定 clusterId、replicaId、当前领导期、hostInstanceId 和 activationIndex。建立/替换资格先确认，再开放执行。
3. 服务端检查当前 activation；ownerToken 可以保留兼容字段名，但不能只有“同一 term 所有人拿到同一值”的含义。
4. 每次 Host 替换获得新资格；旧进程及其已捕获的异步上下文永远不能升级成新资格。嵌套工具继承原上下文，并先检查原资格。
5. 模型和 Node 的实际派发点重新检查资格，尤其在等待模型凭据、网络、锁或退避之后。

普通 bind 不得隐式替换已有 Host：同 hostInstanceId/同绑定请求幂等返回，其它实例明确拒绝。replacement 必须是显式操作，携带 expectedActivationIndex 做 CAS，确认新 activation 时原子退休旧资格。两次并发替换只能有一次成功；Host 重启即产生新的实例身份，不能复用旧实例 ID 冒充仍在运行的进程。

绑定包含每个执行实例私有且固定的 bindNonce。服务端只把其 hash 纳入确认记录，同 ID 幂等取回必须证明同一 nonce；公开 activation 不暴露 nonce、hash 或 ownerToken。绑定 ACK 未知时保留原实例及 nonce 核实，不换新身份。接替自述、模型上下文、history/details、SSE 和 applied 事实流只使用公开 activationId，禁止写入执行凭据。

Host 不再创建或读取本地 singleton 标记文件。旧版本崩溃留下的空文件、损坏内容或活进程标记均不阻止已经确认的显式 CAS 接替；旧实例是否仍可提出阶段，始终由 activation 校验和实际派发屏障决定。

Host activation 属于全局 leader 执行单元，不引入会话 owner、分布式会话租约或多个会话执行者。正常切主也不要求 Node 增加灾难恢复代次。

### 4.3 上任顺序

```text
当选
→ 本 term 的 BeginLeadership 确认并由 FSM 应用
→ 绑定唯一 Host 并确认 activation
→ 一致读取全部确认会话、配置、队列及原请求
→ 应用本机投影，安装未决原序号保留位及接替上下文
→ 开执行门
→ 由模型推进需要核实的会话；重建 watcher 与事件消费
```

只等待 leader 本机执行视图就绪，不等待所有 follower 的 TS 投影。Host 准备完成前不向用户承诺已接收新输入；可返回可重试的 recovering/unavailable。进入可执行状态后，处于会话恢复中的输入按第 8 节处理。

失去领导权、activation 被替换、验证多数派失败或明确退休时，关闭门并停止新调度。已经接受的 Node 作业按端点协议继续或停止，不能从连接中断推断结果。

## 5. 阶段确认与不确定回执

### 5.1 接受条件

AppendStage 至少包含 stage、expectedHead、当前执行凭据。FSM 在同一转换内：

1. 校验当前领导期及 activation 的提出者资格、schema、规范编码和 contentHash。
2. 查询已有 stageId；同内容返回原回执，不同内容拒绝。
3. 仅对新阶段校验 expectedHead 及该操作的状态前置条件。
4. 原子更新阶段、history、queue、恢复索引及接受回执，再发布已应用事实。

去重先于 expectedHead，否则成功阶段推进 head 后会使自身重试冲突；当前提出者资格仍先检查。Go/TS 统一使用 **UTF-8 字节序规范 JSON**（与 Go 1.26.5 标准库 `encoding/json` 启用 `SetEscapeHTML(false)` 逐字节一致，并由跨语言黄金 fixtures 锁定）：对象键按 UTF-8 字节序排序（不再做 JS 数组索引重排）；字符串输出 `\b`/`\f`/`\n`/`\r`/`\t`/`\"`/`\\`、其余 `\u0000`–`\u001f` 及 `\u2028`/`\u2029`，不转义 `<`/`>`/`&`；孤立 UTF-16 代理对归一化为字面 3 字节 UTF-8 `U+FFFD`（归一化后同键按后写覆盖，与 Go `map[string]any` 一致）；继续严格拒绝 `-0`、`NaN`、无穷大及非法值，对象中 `undefined` 按缺省省略。注意：相较早期按 ECMAScript 属性顺序编码的旧版本，含数字形式对象键或孤立代理对的遗留 stage 哈希会发生变化，禁止在未同步升级两端的情况下混跑。

### 5.2 三种提交结论

| 结论 | 处理 |
|---|---|
| 已接受且已应用 | 幂等应用原回执，再推进依赖动作 |
| 明确业务拒绝 | 不执行；向调用者给出冲突及当前必要状态 |
| 接受与否未知 | 保留原 stageId/content，查询当前 leader；不推进依赖链 |

同 activation 下遇到未知阶段回执，Host 必须退避核实并接续原 SDK pending queue lane；通信恢复不依赖再次切主或人工 resume。已安装 applied 事实不自动等于 Coordinator 已核实回执，也不能跳过待接续 lane。

HTTP 超时、断连、领导权丢失不能证明未接受。即使收到 stale-owner 类响应，也可能是在原阶段已提交之后失去资格；不能只按 HTTP 状态推断原阶段不存在。

核实时使用当前 leader 的一致读取。已接受则返回原回执；确认尚未接受后，只能用原 ID/原内容按重建后的状态重新校验。不得靠提高 expectedHead 绕过 queue_take、配置或其它状态前置条件。

### 5.3 两种未知分开

| 未知对象 | 限制 |
|---|---|
| 某阶段的接受回执 | 阻挡该分支依赖它的后续阶段，先核实原阶段 |
| 已确认 node_request 的执行结果 | 保留原请求；允许恢复模型确认新的观察与原操作控制 |

Node 结果未知禁止写成普通网络错误 toolResult 来结清原业务，也禁止塞进 Coordinator 的阶段 unresolved 中使观察无法提交。

## 6. 一致读取、应用与事实流

执行决策与接替恢复采用：验证当前 leader 多数派资格 → Barrier → FSM 同一锁内取得一致切面。随后每个执行动作仍检查当前 activation，读取回执不替代派发资格。

Follower 可以提供本地已确认、可能落后的诊断状态，必须标注 local/stale；不能冒充当前权威读，也不能用于开启执行门。

applied 流的规则：

- 流只是事实分发通道，不证明发送者当前有领导权；其中即使出现 ownerToken 也不授予执行资格。
- 快照包含同一切面的权威状态及恢复游标；先原子安装快照，再按顺序消费后续事件。
- 重复按事实身份幂等处理；游标可以跳号。断流不能猜测某个没有收到的阶段已失败。
- 保留事件窗口不足时返回新快照；不是只有 Raft 日志压缩才需要回退。
- projectionCursor 表示完整处理到该切面，不能只看到较大 index 就跳过尚未应用的相关事实。
- 只有全量重建和 live 回执通过同一应用规则，才能避免 SDK 双 append、队列重复和旧配置覆盖。

客户端为完整快照、状态响应和 brain_reset 使用统一的 `viewStamp = {sessionId, activationId, branchHead, runtimeSeq}` 准入规则。`branchHead` 始终是会话分支 head；全局 FSM 切面 index 只用于完整 applied 游标/诊断，不能替代会话版本。Host 在同一 activation 内，为会话事件与状态/快照捕获分配共享单调序号；因此同一 branchHead 下的旧运行状态也不能覆盖新状态。Host 必须核实恢复快照与本地投影具有同一分支 head，且读取期间 activation 未变，才把快照和运行状态组合返回。

客户端分别保留“完整快照已安装 head”和“已观察正式消息的水位”；正式消息或 sync 通知不能冒充完整快照已安装。相同 index 的批消息以不同 messageId 分别去重。全量快照的历史、配置和队列一起安装；独立 state 响应领先完整 head 时只触发完整刷新，不能把未来配置混入旧历史。旧 activation、旧本地视图 epoch、较旧 runtimeSeq 和缺少版本的 managed 状态响应均丢弃。loadSession、agent_end、运行状态核实、初始化和配置修改后的刷新都经过这一入口；取消旧 fetch 只是优化，正确性依赖版本准入。

一个 queue_take 可产生多个正式消息；消息身份应包含原 queue itemId，不能只用同一个 stageId 合并整批消息。客户端快照/实时消息去重须保留这一差别。

### 6.1 快照与恢复的完整性

快照必须在同一 FSM 切面保存：协议/编码版本、会话及配置、阶段原内容/hash/回执、branch head、正式历史、队列与消费模式、输入/事件去重记录、未决原请求与恢复索引，以及领导期/activation、已确认成员表和地址目录。命令与 ConfigurationStore 回调更新的状态必须使用相同的快照同步规则。

快照恢复只恢复事实，不恢复执行资格。即使快照含旧 activation，启动时门仍关闭；只有当前领导期与新 Host activation 确认后才可开放。Raft 日志截断不能删除 FSM 中仍需去重的 admissionId、stageId 或 deliveryId。

本版 FSM 快照仅接受 v2 格式（`version == 2`），`Restore()` 严格校验快照版本号、集群身份与必需字段，明确拒绝 v1 及未知版本快照以防止静默数据错乱（同时自动忽略历史 v2 快照中遗留的旧成员操作未知字段，无需升级快照版本号）。不提供 v1→v2 在线快照迁移；v1→v2 属于不兼容协议升级，需先停止并升级全部 Go 副本及配套 Host/SDK。恢复后的 FSM 消费位置涵盖已消费的命令及配置，原业务 head 和回执保持不变，派生命令槽索引由已确认阶段确定性重建。

普通用户会话与阶段历史默认以完整快照替代日志前缀；有界归档（已退休 `subagent-*`、空闲 `runtime:mcp-exec:*` / `runtime:mcp-ctrl:*`、旧任期 `RetiredHostInstances`）、空闲用户会话删除（`DELETE /sessions/{id}`）及单会话上下文摘要截断（`context-compaction-v1` / `compaction_checkpoint`）均按第 14.1 节的确定性协议规则执行。Node 详情与命令历史仍按各自既定策略回收，不能套用 Brain 的保留规则。

## 7. 模型与工具执行

```text
确认输入/取队列
→ 确认最终 generation_context
→ 检查当前 activation，派发模型
→ 完整 assistant 经过最终变换后确认
→ 确认已验证工具调用及参数
→ 确认精确 node_request
→ 检查 activation，派发 Node
→ 确认最终 toolResult
→ 下一次模型生成
```

上述确认点不要求合并成一条日志或跨系统原子事务。并行工具可拥有多个确认请求，仍保留逐项身份和结果。

工具阶段、恢复结果与控制回执按调用实例去重。参数校验失败产生的旧 toolResult 只能完成该次声明，不能遮蔽后续复用相同 provider ID 的请求。旧日志按声明/验证/请求/结果的确认顺序重建实例；新请求与结果显式保存 callInstanceId。Node 新业务 commandId 按实例生成，恢复重试仍严格保留已确认请求的原 ID 和字节。模型副本中的已完成调用按实例配对，需要时只在供应商上下文内转换重复 provider ID，权威历史不改写。

generation_context 包含实际影响模型的模型、推理设置、正式消息、工具定义及语义输入。固定代码可确定导出的格式编码不必重复确认；模型凭据与认证 header 不写入日志。会在确认后引入额外语义输入的 hook 必须前移到屏障之前，或在受管模式拒绝。

预览只绑定 cluster/activation/session/generation/sequence，不成为正式历史；换主或换 activation 后撤回旧预览。已确认 assistant 的工具调用不能因为重生成另一段文字而被丢失或重复执行。

正常 abort 与 error 沿已有 assistant 终态路径分别确认。停止当前生成不承诺跨切主永久禁用事件；独立的永久暂停语义不在本协议中隐式增加。

## 8. 会话恢复、输入与事件

### 8.1 从确认状态恢复

| 确认历史停点 | 恢复动作 |
|---|---|
| 用户输入已取走，模型尚未完成 | 保留输入，不重新入队；从确认上下文生成 |
| generation_context 已确认，assistant 未确认 | 丢弃旧预览，允许重新生成 |
| assistant/tool_call 已确认，尚无 node_request | 明确 not_dispatched；模型可决定按原工具参数首次执行，或确认派发前取消/跳过 |
| node_request 已确认，Node 回执未知 | 先查询原操作，再选择等待、采纳、取消或允许的原身份重试 |
| A/B 工具中 A 结果已确认，B 未知 | 保留 A 正文；模型看见 B 原参数/身份；不重发 A |
| toolResult 已确认，live ACK 未知 | 应用原回执，不重复插入；从原恢复调用集合重算 recovering |
| 恢复控制调用 ACK 丢失，但原业务结果已确认 | 只补“原结果已确认”的事实回执，不重跑业务、不伪造取消成功 |

原历史保留完整事实，模型视图用确定性投影保证 assistant/toolResult 配对合法。缺失结果不能被供应商自动补的 No result provided 解释成真实业务失败。接替身份与清单必须进入实际模型 content/system，不能只放不会传给模型的 details。

operationRef 可以先引用已确认 tool_call，标记 call_only，并明确 node_request/native ID 尚不存在。恢复门允许模型通过这个原调用引用发起首次派发：保留原工具参数，生成并确认一次精确 node_request 后进入 request_confirmed，随后才发送；这不是对不存在请求的“重试”。只有一致确认视图证明原调用从未有派发请求时，才可确认派发前取消/跳过，注明 decision/not_dispatched 并关联原 toolCall，不伪装 Node 返回的终态。已确认 node_request 即使查询 404，也不满足派发前取消条件。

首次派发与派发前取消竞争时，必须由 FSM 原子校验调用实例状态：已有终态结果不能再确认新的 node_request；已有 node_request 不能确认 not_dispatched 的取消结果；已完成调用实例不得再追加第二个不同 `stageId` 的 `tool_result`（同 `stageId` 幂等重放仍返回原回执；重新声明的新调用实例不受旧实例影响）。检查在 stageId 去重之后、分支变更之前，多个原调用子请求在结果前仍可确认。迟到的同实例 validated tool_call 不得重新开放已经取消的原调用。

### 8.2 恢复期间的用户输入

必须分开三个动作：可靠接收输入、让恢复模型看见输入、允许执行新业务。

本协议选择：

- 已确认的 steer 可进入恢复轮，使用户能够要求查询、等待、取消或说明新的约束。
- followUp 的普通后续任务保持排队，恢复结束后处理。
- 恢复模型的工具门只允许观察及引用原 operationRef 的恢复动作；读取了新任务文本不等于获准派发新业务。
- 原 operationRef 包括上述 call_only 的首次派发/派发前取消；禁止借此创建没有原确认调用的新业务。
- 用户输入和事件都按正常队列事务确认、消费；不得用冻结 steer 队列来代替业务执行门。
- 保留 steer 优先语义，但一次空取不能引起 settled/poke 的无进展忙循环；在没有持续高优先级输入淹没的条件下，恢复事件应继续被消费。

当前输入接收 API 的 lane 语义保持明确；普通 steer 不得被静默改成新的业务执行，也不能永久堵住 events。

### 8.3 事件接收与追踪

postEvent 只等待确认接收，不等待模型执行。同一逻辑事件重投保留 deliveryId、原时间及内容，确认接收后才标 delivered。

观察超时、需要人工输入和真实终态是不同逻辑事件，必须使用可区分的身份。watcher_timeout 不能消耗掉将来业务终态的 deliveryId。

本协议选择：观察超时可以发一次进度通知并降低轮询频率；只要原操作尚未核实终态、未被明确停止追踪，网络恢复后继续原身份观察。重建不得再次派发原业务。用户明确停止追踪必须确认记录；停止追踪不表示远端作业已取消。

停止追踪只停止自动轮询/通知，不清除未决状态、恢复门或序号保留位；手动观察和明确恢复追踪仍可使用。后台任务 watcher 为纯进程内内存轮询表，不维护独立磁盘持久化文件；重启或切主后由 `watchers.restoreConfirmed` 直接基于已确认 Raft `node_request`/`tool_result` 阶段重建。

## 9. Host↔Node 协议

### 9.1 路由

| 语义 | 路由与确认 |
|---|---|
| 新业务 | 确认原工具调用和精确请求后派发 |
| 观察 | 绕过业务 lane 等待，不占新的业务变更 seq；工具调用及结果仍确认 |
| 原操作控制 | retry/cancel/respond/adopt 等先确认；按目标原身份处理，不排在目标自身之后 |

Gateway 使用三张 fail-closed 正向集合划定端点边界：`JOURNALED_MUTATION_PATHS`（16 个真实变更端点）精确声明哪些请求进入双边两阶段 `node_request` 确认与变更围栏；`FENCED_NODE_PATHS`（20 个变更与控制端点，在 `JOURNALED_MUTATION_PATHS` 基础上涵盖 `/bg/kill`、`/transfer/upload/part`、`/transfer/upload/abort`、`/uninstall`）与 `node-agent` 端 `x-hecatos-fence` 校验 1:1 对齐；`READONLY_OBSERVATION_PATHS`（纯只读观测白名单，另含 `/job/cancel` 的 `RECONCILE_PROBE_PATHS`）用于恢复与子代理只读观测校验。高体量分片上传（`/transfer/upload/part`、`/transfer/upload/abort`）、下载（`/transfer/download/*`）、媒体票据（`/media/ticket`）以及只读观测（`/bg/read` 等）均位于 `JOURNALED_MUTATION_PATHS` 之外，不写入 Raft。不能根据 shell 文本自称只读而把任意 exec 放入旁路。只读文件/媒体临时资源的重新观察需类型适配，保持原参数，标记 reobserved；不能夹带用户业务变更。

### 9.1.1 端到端 Brain → Node Fencing Token（`x-hecatos-fence` / `fencing-token-v1`）

为阻断租约已过期的失联旧 Host 在脑裂期间继续向 `node-agent` 发送变更或控制请求，`node-agent` 在 `/health` `capabilities` 通告 `"fencing-token-v1"`，并对全部 20 个受保护变更/控制端点（`/exec`、`/write`、`/edit`、`/fs/rm`、`/fs/mv`、`/fs/cp`、`/bg/start`、`/bg/write`、`/bg/kill`、`/job/cancel`、`/session/create`、`/session/exec`、`/session/close`、`/transfer/upload/start`、`/transfer/upload/part`、`/transfer/upload/commit`、`/transfer/upload/abort`、`/command/reconcile`、`/update`、`/uninstall`）按 **Auth → Method (`POST`) → Fence** 顺序（早于 `mq.Acquire` / `execSem` / `commandJournalBegin`）执行持久化单调水位围栏：

- **请求头格式**：`x-hecatos-fence: <clusterId>:<term>:<activationIndex>`。`clusterId` 非空、长度 ≤ 128 且不含空白、控制字符或 `:`；`term` 与 `activationIndex` 为纯无符号十进制整数，严格满足 `1 <= value <= 9007199254740991`（JS 安全整数 / SQLite `int64`）。
- **持久化单调水位**：`node-agent` 在 `commands.sqlite3` 维护 `fence_watermarks(cluster_id PRIMARY KEY, term, activation_index, updated_at)` 表；同一 `clusterId` 按 `(term, activationIndex)` 字典序在单事务内原子校验并推进水位（大于则更新、等于则幂等放行、小于则拒绝）。
- **错误契约、强制模式与权威集群钉住**：
  - 未带头：默认放行以兼容独立直连模式；开启 `--require-fence` 或配置 `--fence-cluster-id <clusterId>` 时返回 **HTTP 403**（`errorCode: "fencing_token_required"`）；
  - 权威集群钉住（`--fence-cluster-id <clusterId>`）：自动隐含 `--require-fence`；启动期严格校验 `<clusterId>`，空值或非法格式立即 fail-fast 退出（exit code `2`）。运行期若请求 `x-hecatos-fence` 中的 `clusterId` 与钉住值不一致，在查询或写入 SQLite/内存水位之前即返回 **HTTP 403 Forbidden**（`errorCode: "fencing_cluster_mismatch"`, `retryable: false`），不污染水位且不向调用方泄露服务端配置的 `clusterId`；
  - 非法格式或越界整数：返回 **HTTP 400**（`errorCode: "invalid_fencing_token"`）；
  - 陈旧令牌：返回 **HTTP 409 Conflict**（`errorCode: "fencing_token_stale"`, `retryable: false`, `clusterId`, `seenTerm`, `seenActivationIndex`），且不落盘、不污染 journal、不误杀在途作业；
  - 持久化失败：fail-closed 返回 **HTTP 503**（`errorCode: "command_journal_unavailable"`）；
  - 全部只读观测端点（`/health`、`/read`、`/list`、`/fs/stat`、`/bg/status`、`/bg/list`、`/bg/read`、`/job/status`、`/session/state`、`/session/list`、`/command/head`、`/command/status`、`/command/list`、`/result/read`、`/result/status`、`/media`、`/media/ticket`、`/transfer/upload/status`、`/transfer/download/*`）均不拦 fence。
- **Host 透传隔离**：TS Host 按会话 `SessionExecution.fenceToken` 与显式作用域 `AsyncLocalStorage`（`withNodeFenceToken` / `exitNodeFenceToken`）多 Host 安全透传（禁止进程级全局状态），覆盖普通会话、子代理接管与收尾、集群 `/mcp` 围栏、运维 `/mcp/reconcile` 与脱离探针取消（`callNodeBestEffortCancel` / `callNodeHostReconcileProbe` 在脱离前捕获当前 `fenceToken`）；Gateway `nodeFailureKind` 将 `fencing_token_stale`、`fencing_token_required` 与 `fencing_cluster_mismatch` 优先分类为 `"fenced"`，并使 `/update` 遇到 `409 fencing_token_stale` 与 `403` 围栏拒绝立即 fail-fast。

### 9.2 原请求与序号

精确请求绑定目标 Node、URL、路径、序列化正文、原 ID/tuple、stream/seq、journalEpoch；重试不得改正文编码或分配新身份。

Node 持久准入按身份、请求 hash 和适用的原序号去重。Gateway 保留精确 serializedBody；Node 的 requestHash 则按各端点已有规范化算法计算，不要求等于原始 HTTP 字节 hash。保证作用于具体原操作，不承诺语义相同但 ID 不同的两条命令自动合并，也不宣称任意外部业务 exactly-once。

stream/seq/head 条件适用于 journal 命令；transfer 等原生资源还要按其已确认分块范围、句柄身份与端点去重合同判定，不能强行套用不存在的 nextSeq。

序号排序准入，不自动保证前一个 BG 作业完成后才允许下一个作业。Gateway 按会话与并发槽池分配独立 `streamId`（主槽 `node:<name>:session:<sessionId>`，同会话并发槽 `:w1..:w7`，无会话回退 `node:<name>`；最多 8 路并发，顺序调用复用槽 0，空闲池上限 1024），每条 `streamId` 独立维护单调 `commandSeq` 与保留位。Gateway 的 lane/reservation 是单流派发和恢复保守控制，不作为跨会话的全局串行锁；Node 端采用 3 模式写者优先读写变更队列（`mutation-queue-v1`：默认共享并发并在协议线上省略 `mutationLane` 字段以兼容旧版 `node-agent` 滚动升级、显式 `exclusive` 节点级独占、以及 `detached` 旁路）。

Host 在选定序号后、进入任何异步确认/工具任务前，同步建立本地 tentative 保留位；缓存的 nextSeq 也须检查保留位。请求确认后先安装确认保留位，再移除 tentative 保留位，不能产生空窗。提交或回执未知、单次查询未找到阶段、同 activation 会话重建都不能直接释放 tentative 保留位。Coordinator 的后台核实保留原本地 ticket；第一次取得并提交的 expectedHead 必须固定，之后不能为原阶段换一个新 head 重提。

tentative 保留位仅在以下证据下释放：该调用没有进入可重试的阶段提议；Node 已返回按现有合同可判定的响应；原阶段已由确认保留位接管；原调用实例已有确认终态；完整权威切面排除了原阶段且 head 已超过其固定 expectedHead、封住原提议；或 activation 已更换并隔离旧提议。重建时合并 tentative 与确认保留位，不能用旧视图覆盖尚未解决的本地信息。

FSM 与内存合同实现还从确认的未结案调用重建 `(node, journalEpoch, streamId, commandSeq)` 占用关系，拒绝另一个原生 commandId 竞争同一位置；同一个原生命令的组合子步骤仍允许。检查位于 stageId 原回执去重之后、任何分支修改之前。此关系由既有阶段重建，不新增共识往返或快照格式，也不撤销旧回执。调用确认结案后释放分配约束，后续按 Node 的实际 head 分配；不能永久占用一个被 Node 明确拒绝、未消耗的序号。

恢复时按原 `streamId` 安装确认但未完成的序号保留位（兼容无 `streamId` 的旧阶段，匹配其所属会话主槽及传统 `node:<name>`），禁止把尚未到 Node 的原序号分配给同流新业务；同 Node 上其他无关会话使用各自独立 `streamId` 正常并行推进，不因单一会话未决操作跨会话阻塞。不得换 stream 绕过原会话自身的恢复门与不确定性。本地保留位只阻止冲突分配，不授予派发权限；派发仍须原请求经多数派确认。

### 9.3 执行结果判定

| 观察事实 | 允许结论 |
|---|---|
| accepted/running | 已接受，继续观察；不是重试首次执行 |
| 可核实的终态 | 采纳状态及真实结果/引用；关联原 toolCall |
| journal 的 not_found + 同一可信去重域 + 原 seq 恰为 nextSeq + 端点可去重 | 原身份重试候选；原生资源另按其合同；仍须模型决定并确认 |
| 404 但旧包可能在途 | 不证明今后不会启动；同身份去重处理竞态 |
| unknown / 历史不足 | 保留未知，不生成普通失败结果，不换 ID 重做 |
| result_expired | 只说明正文过期，不撤销执行事实 |
| command_history_expired | 证据不足且原序号已被覆盖；不推断未执行 |

mutation 已派发后连接/响应读取失败、响应不可解析，或异常响应缺少该端点所需的可信准入/执行证据时，保留原请求未决，停止当前业务调用链并进入模型恢复。正常 accepted/running ACK 说明已准入，按原操作继续观察，不因缺少终态而归为未知。其它调用不能吞掉未知状态后继续派发。观察失败可以作为观察失败处理，不伪造原业务结果。

取消 ACK 只描述取消请求；原作业是否结束仍需核实。取消 not_found 不得宣称永久取消；除非端点持久记录了拒绝迟到启动的取消终态，否则保持取消未确认。

已接受作业遇到分区后按各端点合同运行：BG 可以继续，前台 HTTP exec 可能因 context 取消而停止。最终状态以 Node 为准，不从 Brain 连接状态推断。

## 10. 32 KiB、详情和长分区

模型可见的最终文本/结构化正文按 UTF-8 序列化后计量，包含转义及必要元信息；details 不进入模型不代表允许在那里复制无界全文。显式 image/视觉内容沿独立受管媒体协议，不允许普通 base64 JSON 借此绕预算。

大结果封装必须跨 Node 与 Gateway 保留后续路由必需的 `sessionId`、`bgId`、`uploadId`/`downloadId` 等原生身份，不能要求读取全部正文才能得到资源 ID。

大结果返回状态、退出码、稳定 resultRef、大小和采集状态；正文在 Node 持久保存至正常回收。分页编码与 Gateway 包装后仍受预算约束，不能再次外置成同一引用形成递归。

执行状态与 captureComplete/resultState 分开。成功退出仍可能采集不完整。collecting 页的 eof 仅表示当前已保存部分的末尾；不能作为作业或采集已结束的证明。

Node 正常重启不使已发布且未被回收的详情消失；在途采集中断保留已落盘部分并标记 incomplete。运行中采集不能提前进入 GC。

本协议保留既定容量回收：前台 512、BG 256、观察 256，独立字节预算建议 1 GiB，查询不续期，不新增时间 TTL。命令历史的清理与详情回收是不同策略。

结果 GC 在同一事务删除 chunks 并移除 summary_json 中的内联正文，只留下必要终态、身份和过期证据；字节预算计入存活摘要中的正文副本。升级时同步压缩旧版已过期摘要，查询不续期。

长分区后：

- 终态还在、正文已回收：可以确认终态并明确详情不可取，禁止为补日志重做业务。
- 命令证据也超过留存：保持执行结果未知，明确证据不足；不能结案为未执行或失败。
- 模型可以说明无法核实并结束本轮输出，原未知标记不因此自动清除。该会话仍保持 recovering；其它会话在不受共享 lane/保留位影响时继续，不能据此给原恢复会话开放另一 Node 上的新业务。

保证完整原文跨任意长分区可用，需要另行约定保留策略；它与用户已允许的正常 GC 不能同时无条件承诺。本协议不新增无限保留。

## 11. 网络分区的规范行为

在静态集群配置下，多数派为 floor(N/2)+1，包含 leader。Host 数量和当前看到的在线数量不改变分母。只读接口 `GET /v1/cluster/members` 仍分别展示 `committedConfigIndex` / `members` 与 `latest` 观察，避免混淆配置状态。

| voter 数 | 多数派 | 分区示例与行为 |
|---:|---:|---|
| 1 | 1 | Brain 可确认本地状态；Node/模型网络仍可单独不可用，无副本容错（含 `--local` 嵌入式单节点模式） |
| 2 | 2 | 1+1 两边均不能推进 |
| 3 | 2 | 2+1 由两台一侧继续；1+1+1 均停止 |
| 4 | 3 | 3+1 可继续；2+2 均停止 |
| 5 | 3 | 3+2 可继续；2+2+1 均停止 |

协议至少保留一个 voter；本版实现支持最多 5 个 voter。推荐静态规模为 1/3/5，2/4 节点配置亦可运行及重启。单节点（`allowSingleNode: true`，含 `--local` 嵌入式单节点）是明确选择的无副本容错模式，不因与 Node 失联自动变成另一种集群。

分区示例假定同侧成员可以完成所需双向 RPC；单向可达、能 ping 或只能收到心跳不等于已形成可用多数派。实际能否推进以库确认、当前领导期及执行门为准。

| 链路故障 | 处理 |
|---|---|
| 旧 leader 被隔离为少数派 | 无新多数派确认，关闭执行门；已授权在途活动按原身份处理 |
| 多数派选出新 leader | 确认领导期/activation、重建本机状态，再恢复模型 |
| 所有分区都无多数派 | 暂停新确认与执行，等待通信稳定，不强制缩容 |
| Host 与其 Brain 服务断联 | 该 Host 停止新调度；不能改连其它副本借用其领导凭据继续旧 activation |
| 只有某 Node 不可达 | 相关原操作未决；可核实的其它资源与会话继续 |
| 只有模型供应商不可达 | 生成失败/未完成按既有确认规则处理，不重发已有业务操作 |
| 客户端断联 | 输入回执可能未知；保留 admission ID，重连核实，不自动换新 ID 重发 |
| 网络反复抖动 | 允许多次选举与恢复；使用退避，不以时间推断对端死亡，不保证连续可用 |

网络恢复后使用原身份、原目录重新连通，Raft 自动补日志、必要时重新选主；不重新 bootstrap。

## 12. 成员配置的权威与初始化

### 12.1 三种启动模式

- bootstrap：用于全新静态集群的唯一 genesis，由唯一指定引导者初始化完整静态 voter 配置（1～5 voter；单节点须显式设置 `allowSingleNode: true`，并允许 `:0` 临时端口供 `--local` 嵌入式单节点使用）。
- join：静态初始集群中其余初始副本首次以空目录启动时使用，等待引导者同步初始配置；严格要求空目录，不用于运行期在线扩容。
- resume：同一身份使用原目录恢复，读取持久 Raft 配置，不再次 bootstrap（已有目录省略 `startupMode` 时自动规范化为 `resume`）。

种子不可达不能触发 join→bootstrap 回退。多个隔离节点各自 bootstrap 不属于一个正确初始化的 Raft 集群，本协议必须在部署入口阻止这种配置。

本地目录绑定 clusterId、replicaId 和数据格式版本；启动静态 `peers` 同时承担 genesis 成员表与运行期地址目录来源，运行中已确认成员表由 Raft 持久配置记录。

### 12.2 已确认成员表

FSM 必须实现 HashiCorp ConfigurationStore.StoreConfiguration(index, configuration)，在真实配置记录被确认并消费时记录 committedConfigIndex、成员及 suffrage，并纳入快照/恢复。[接口语义](https://github.com/hashicorp/raft/blob/v1.8.0/configuration.go)

不能用 GetConfiguration 的 latest 作为已确认成员表。固定 v1.8.0 中，该 API 没有填充 future 的 latestIndex，Index() 不能承担配置版本依据。配置版本必须来自上述实际确认回调。[固定版本 API](https://github.com/hashicorp/raft/blob/v1.8.0/api.go)、[future 实现](https://github.com/hashicorp/raft/blob/v1.8.0/future.go)

Raft 成员表管理投票身份和传输地址；HTTP/Host 地址目录直接由静态 `peers` 派生（若历史 v2 快照含旧 `directory` 记录则作次级回退）。地址目录不决定投票权，成员表也不能代替执行 Host 的绑定资格。

## 13. 静态集群边界与 `--local` 单节点模式

### 13.1 静态 1/3/5 节点模型

本协议采用静态 1/3/5 节点 Go Raft 集群模型，不提供在线动态成员重配置：

- 集群成员在 genesis 阶段静态确定，不因健康检查或网络分区自动增删成员。
- `ConfigurationStore` 继续记录真实 `committedConfigIndex` 与已确认成员表，并通过只读 `GET /v1/cluster/members`（`consistency: leader-barrier`）对外暴露已确认成员、静态 `peers` 派生目录及独立标注的 `latest` 观察。
- `Restore()` 自动忽略历史 v2 快照中遗留的成员操作与 marker 字段，保持平滑兼容。

### 13.2 单机 `--local` 嵌入式 1 节点模式

单机 `--local` 模式不再维护独立的 TS 持久化存储实现（旧 `LocalStageStore` 已移除），而是通过 `control-plane/brain/embedded-brain.ts` 拉起真实的嵌入式 1 节点 Go `brain-service`：

- 固定身份 `clusterId: "hecatos-local"`、`replicaId: "local-1"`、`startupMode: "bootstrap"`、`allowSingleNode: true`，数据保存在本地 `stateDir`。
- HTTP 与 Raft 均支持 `127.0.0.1:0` 临时端口绑定（单节点模式自动启用快速选举超时：心跳 100ms、选举 100ms、租约 50ms），服务启动后向 `stdout` 输出单行 JSON `{"httpUrl":"http://...","raftAddress":"..."}`。
- 宿主轮询 `/v1/cluster/leadership` 直到 `role === "leader" && ready === true` 后才开放服务；关停时严格按先 `host.stop()`（经 HTTP 退休 Host activation）再关闭嵌入式 Go 进程的顺序收尾。

由此，单机本地模式与多节点分布式集群共用唯一一份 Go Raft 权威持久化 FSM。

## 14. 接口契约

以下为协议 v2 的服务与接入契约：

| 接口 | 语义 |
|---|---|
| GET /v1/replica/status | 所有角色一致的本地纯观测；不验证多数派、不追加 Barrier、不返回执行 readiness；明确各类索引口径 |
| GET /v1/cluster/leadership | 保持兼容的 leader 执行前置校验；`readyScope=leader-consensus`，不作为所有 Pod 的健康值 |
| POST /v1/host-activations | leader 本机唯一 Host 绑定/替换，确认后返回进程专属执行资格 |
| POST /v1/host-activations/retire | 正常停机确认退休当前 Host 执行凭据 |
| GET /v1/cluster/members | 只读查询已确认成员表、committedConfigIndex、静态 peers 派生目录及独立标注的 latest 观察（`leader-barrier`） |
| 现有 stages/history/queue/recovery-view | 继续提供阶段确认与一致恢复切面，执行 activation 验证 |
| 现有 applied 流 | 已应用事实分发，可断流/重投/回退快照；不充当 leader 授权 |

状态码不替代领域结果：200 不自动意味着外部 Node 副作用已完成；409 可为身份/内容/版本冲突；503 为当前无法确认；超时为结果未知。返回体必须给出可核实的原身份和机器可判定的状态。

巡检统一使用具备 `replica-status-v1` 能力的 `/v1/replica/status`。leader、follower、candidate 的 `role`、`term`、`leaderId`、`indexes` 均按本机观测解释，固定返回 `consistency=local` 与 `quorumCheck=not-performed`；不返回会混淆节点健康和执行资格的 ready。公开的 confirmedLeadership/activation 只是本机已消费事实，不授予执行权限。HTTP 200、Kubernetes Pod Ready、发现到的 leader 和多数派执行资格必须分别解释。

`indexes.raftLastIndex` 是最后存储位置，`raftCommitIndex` 是本机已知提交位置，`raftDispatchedIndex` 是向应用通道派发的位置，`fsmAppliedIndex` 是应用已消费命令/配置位置，`committedConfigIndex` 是确认配置版本。Barrier 可以推进 Raft 位置而不推进业务 FSM 位置；旧 leadership.appliedIndex 仅为 dispatched 的兼容别名。Raft 与 FSM 计数分别采样，副本之间也非同时采样；不承诺这些字段相等，不在本地观测里推断 quorum 正常或异常。

原 leadership 接口保持 leader 上 VerifyLeader → Barrier → 当前任期检查的行为，follower 仍只给本地信息、ready=false。新增的 readyScope 明确该布尔值只表示 leader-consensus 前置资格；实际 Host 执行仍需绑定/恢复/activation 校验。监控轮询不得调用这一接口来比较“同一时刻”的副本位置。既有执行校验与只读 `GET /v1/cluster/members` 仍可能追加 Barrier，不归因于 `/v1/replica/status`。

新增能力必须通过明确的协议/能力协商开放，不能以相同版本号静默启用不兼容执行语义。当前能力集为 `host-activation-v1`、`host-lease-v1`、`nodes-registry-v1`、`context-compaction-v1`、`credentials-registry-v1`、`applied-stream-v1`、`stable-message-id-v1`、`replica-status-v1`、`mcp-ctrl-compaction-v1`。多节点集群中，Leader 对全体 Raft voter 的本机能力求交集（各副本后台定期预热对等 `GET /v1/replica/status` 能力缓存，未观测 voter 保守回退至基线能力集），并将交集写入 `LeadershipView.capabilities`；所有高版本写路径（凭据写入、上下文压缩/删除会话、`runtime:mcp-ctrl:*` 压缩）均在 Leader 提交 Raft 前按 voter 交集门控，确保 `FSM.Apply` 保持 100% 确定性且混版本滚动升级期间绝不提交低版本 Follower 无法解释的日志条目。protocolVersion=1 的客户端不能被假定已支持全局 Host activation。v1→v2 需停止并升级全部 Go 副本及配套 Host/SDK，不在同一集群混跑不同 FSM 语义。

### 14.1 Host 逻辑租约、有界归档、节点注册表与传输安全扩展

- **确定性 Host 逻辑租约与服务端过期围栏（`host-lease-v1`）**：`HostActivation` 携带 `leaseExpiresUnixMs`，`LeadershipView` 暴露 `serverNowUnixMs` 与 `hostLeaseRemainingMs`，`bind_host`（`POST /v1/host-activations`）与 `renew_host`（`POST /v1/host-activations/renew`）响应额外附带瞬态 `leaseRemainingMs`（由 Leader 在提交确认后基于当前逻辑时钟计算，不落盘且不经公开 `LeadershipView.activation` 透出，供 Host 以请求发起单调时刻 `reqStartedMono + leaseRemainingMs` 锚定本地租约截止时间，避免跨时钟域混算或慢 RTT 高估）。所有租约时间戳由 Leader 在 Raft 提交前以单调逻辑毫秒时钟 `nextLeaseNowMs()`（`max(elapsedSinceLeaderStart, lastLeaseNowUnixMs)`，不受宿主机 NTP/挂钟跳变影响）注入到 `command.nowUnixMs`，HTTP 解码层强制清零客户端传入的 `nowUnixMs`，`FSM.Apply` 内零 `time.Now()` 调用。`bindingHash` 计算时排除 `credential` 与 `nowUnixMs` 以维持丢 ACK 重试幂等性。`POST /v1/host-activations/renew`（默认 4s 续期 / 15s TTL）在续期遇 409 时立即关闭执行门并永久退休。`applyHostActivation` 采用 3 分支 CAS：无 `expectedActivationIndex` 时拒绝双主；`expectedActivationIndex` + `!allowExpiredTakeover` 为运维强制替换；`expectedActivationIndex` + `allowExpiredTakeover: true` 严格校验租约已过期后自动接管并将旧 `hostInstanceId` 记入 `RetiredHostInstances` / `RetiredHostTerms`。服务端通过 `validExecutionTokenAtLocked` 对全部 13 条执行鉴权写命令（`append_stage`、`create_session`、`delete_session`、`compact_context`、`compact_history` 及其无待压缩项早退路径、以及节点/凭据注册表变更）实施确定性租约过期拦截：若 `effectiveNow > leaseExpiresUnixMs`，立即返回 409 `host activation lease has expired` 且不推进 `lastLeaseNowUnixMs`；`retire_host` 与只读 `GET /v1/stages/:id` 明确保留原 `validExecutionTokenLocked` 语义，确保过期旧 Host 仍可优雅退位。
- **通用领域无关分支保留持有（`retention_hold`）**：`brain-service` 归档与删除门控（`compaction.go`）零业务 watcher 类型硬编码，改为通过 `context_change` `{ action: "retention_hold", holdId, active: true | false }` 在分支上维护领域无关的 `retentionHolds`（`holdId -> earliest acquiredAtLogIndex`，并在 CoW 快照时深拷贝）；仅 `fsm.go` 中历史兼容辅助 `queue_migrate_events` 仍保留对遗留事件类型的兼容映射。`delete_session`、`compact_history`（`maxIndex = 0`）与 `compact_context`（`maxIndex = pruneUpToIndex`）统一由 `hasActiveRetentionHoldLocked(branch, maxIndex)` 门控；`SessionSummary` 暴露 `hasActiveHold`（同时保留 `hasActiveBgWatcher` 向后兼容别名）。网关层以 `bg:<node>:<bgId>` 管理后台 watcher 的全生命周期（注册激活、终态送达 `afterSent` 释放、显式 `cancel` 释放、非送达终结 `lease_expired`/超重试上限释放、`watcher_tracking` 启停同步），并在切主/恢复激活前对 `stages` 中残留 `bg:*` hold 与恢复出的活跃 watcher 执行幂等对账，消除崩溃窗口遗留。
- **有界 FSM 归档（`POST /v1/compaction`）与会话重建标识（`createdIndex`）**：`compact_history` 在 `FSM.Apply` 内确定性复验资格（仅回收已退休且父调用已完成、零活跃命令槽、四车道队列为空的 `subagent-*`，或空闲且全部调用已结案、至少含 1 条阶段的 `runtime:mcp-exec:*` / 受 `mcp-ctrl-compaction-v1` 门控的 `runtime:mcp-ctrl:*` 会话；并按 `minRetainedTerm <= Leadership.Term` 清理旧任期 `RetiredHostInstances`），同步裁剪 `preconditionIndex` 与 `commandSlotIndex`，发布 `"compaction"` 事件并推进 `compactedIndex` 水位。分支记录持久化会话创建时的 Raft 索引 `createdIndex` 并随 `RecoveryView` / `snapshot` 透出，使 `AppliedFeed` 在用户会话“删除后同 ID 重建”的快照回落场景下精准豁免删除前阶段（`index <= compactedWatermark && index < createdIndex`）而不放过重建后的阶段遗漏。`FSM.Snapshot()` 在 `RLock` 下仅拷贝顶层隔离视图后立即放锁，在锁外流式编码 JSON。
- **Raft 节点注册表与加密凭据注册表（`nodes-registry-v1` / `credentials-registry-v1`）**：`GET /v1/nodes-registry`、`POST /v1/nodes-registry/{upsert,delete,invites,import,replace}` 将节点清单与邀请码（上限 512 节点、64 条邀请码；`replace` 支持基于 `expectedNodesVersion` 的全量原子 CAS 替换）纳入 Raft 权威状态；`NodesMigrated` 布尔标记确保首次本地迁移后删光节点不会在切主时从旧本地 `nodes.json` 复活。`credentials-registry-v1` 将不透明加密模型凭据（上限 256 个 provider）纳入 Raft 一致复制。Leader Host 在开执行门前预热内存同步投影，并通过 `/v1/applied` 的 `"nodes"` / `"credentials"` / `"snapshot"` 事件保持同步。
- **Raft/HTTP TLS/mTLS 与 `/mcp` 围栏**：`brain-service` 对非回环 `raftAddress`（含本机及所有 `peers`）默认 fail-closed 强制要求 `raftTls`（`tlsRaftStreamLayer` 带 5 秒握手超时）；HTTP TLS 配置 `httpTls` 除服务端 `certFile`/`keyFile`/`clientCaFile` 外，支持独立对等客户端字段 `httpTls.peerCaFile`、`httpTls.peerClientCertFile` 与 `httpTls.peerClientKeyFile` 以适配独立 CA 与单 EKU（ServerAuth/ClientAuth 分离）PKI 部署，且在启动阶段打开存储/Raft 前即执行 fail-fast 校验与证书加载（绝不吞掉配置错误）。集群 `BrainHostServer` 上的 `/mcp` 变更类调用经有界内部会话 `runtime:mcp-exec:<node>`（及受 `mcp-ctrl-compaction-v1` 门控的控制通道 `runtime:mcp-ctrl:<node>`，用于 `node_bg` `kill`/`cancel`/`write`）接入 Raft `commandSlotIndex` 并配备服务端自动槽位对账器。

客户端可尝试多个 seed，缓存确认目录/发现提示；仅通过发现切换目标，不自动换 ID 重发写入。Follower 可转发用户接入，保留原 admission ID；旧 Host 的阶段写入不得透明代理为当前执行者。

Web/CLI 重连先订阅再校准正式快照，按准确消息身份/位置去重；预览按 activation/generation/sequence 处理。只恢复通信不得导致已接收输入重复执行。

## 15. 边界验收矩阵

| 场景 | 必须观察到的结果 |
|---|---|
| 3 分 2+1，旧 leader 在单台侧 | 多数派可接替；单台侧不能确认新执行阶段 |
| 5 分 2+2+1 / 4 分 2+2 | 全部暂停新确认，不自动缩容 |
| 原 leader 在多数派一侧 | 可保持 leader，避免无必要的会话重建 |
| 断联节点恢复 | 按原身份追平；已确认状态不丢，未确认冲突尾部可覆盖 |
| 分区发生在模型鉴权等待中 | 最终模型派发点发现失效 activation 后不启动新请求 |
| 两个独立 Host 附着同一 leader | 只有一个获得当前 activation；另一个明确拒绝 |
| 并发显式替换 Host | expectedActivationIndex CAS 只允许一方成功；普通重复 bind 不能触发替换 |
| 同 term 更换 Host | 旧 direct/nested/异步上下文永久失效；新 Host 从确认视图接替 |
| 阶段提交已接受但 ACK 丢失 | 当前资格查询同 stageId 得到原回执，不重复应用 |
| 已接受阶段后才失去领导权 | 不把 stale-owner 响应误判为原阶段未提交 |
| 用户输入 ACK 丢失并重连另一入口 | 同 admission ID 只确认/消费一次 |
| queue_take ACK 未知 | 优先核实 SDK 原 pending lane，不重新入队、不插入抢先错误生成 |
| Node 已执行但 ACK 丢失 | 原请求保持未决；恢复模型先查询，业务副作用不重做 |
| BG 正常 accepted/running ACK | 识别已准入并继续观察，不误归为失败或传输结果未知 |
| transfer 原生资源恢复 | 按原分块范围与端点去重合同，不强行分配 journal seq |
| 原调用确知未派发，用户要求不执行 | 确认派发前取消/跳过，关联原 toolCall；不发送 Node 请求 |
| 同原调用的首次派发与派发前取消并行 | 原子前置条件只允许合法的一侧推进；不能取消结案后再派发，不能请求已确认后伪称未派发，已完成调用实例不得追加第二个不同 `stageId` 的 `tool_result` |
| 脑裂旧 Host 或跨集群请求访问 Node（`x-hecatos-fence`） | `node-agent` 持久化水位在全部 20 个受保护变更/控制端点对陈旧令牌返回 `409 fencing_token_stale`（`--require-fence` 缺省头返回 `403 fencing_token_required`）；配置 `--fence-cluster-id <clusterId>` 自动隐含 `--require-fence`（非法/空值启动退出码 `2`），异集群令牌在水位查询/写入前返回 `403 fencing_cluster_mismatch`（`retryable: false`，不泄露已钉住 `clusterId`、不污染水位），不写盘/不误杀作业；TS Gateway 统一归类 `"fenced"`；只读端点仍可观测 |
| 404 后原包与原身份重试交错 | Node 原身份去重，不靠 404 宣告永远未收到 |
| cancel 404 / ACK 丢失 | 不宣称原业务永久取消，继续核实 |
| 同 Node 有多个会话 | 各会话使用独立 `streamId` 并行推进；未决操作仅封锁原会话/原流序号，不跨会话阻塞无关会话，也不声称全局完成串行 |
| A 结果已确认、B 未知 | 模型收到 A 原正文和 B 原身份，供应商配对合法，A 不重发 |
| 原结果确认而恢复控制回执未知 | 补事实回执，recovering 正确清除，不重复业务 |
| recovering 时用户 steer 与终态事件同时到达 | 输入可干预恢复，事件最终消费；无空取忙循环，新业务仍被门限制 |
| watcher_timeout 后网络恢复并出现终态 | 超时是进度事件，真实终态仍能按独立身份接收 |
| 已确认停止自动追踪后手动核实 | 保留原未知与序号；仍可查询/恢复追踪，不假定远端已取消 |
| 大结果、32767/32768/32769B、Unicode、转义 | 按最终编码预算处理，始终合法；分页不递归外置 |
| 分区期间详情 GC | 明确 expired，不推断原业务未发生、不为补输出重跑 |
| 业务成功但输出采集失败 | 保留真实成功终态并标记 incomplete，不为补日志重做 |
| 命令证据也过期 | 明确证据不足，原 ID/seq 不被换掉绕过 |
| `--local` 嵌入式单节点 `:0` 端口重启 | 同 `dataDir` 更换临时端口重启后快速当选 leader 并恢复全部已确认阶段 |
| `/transfer/upload/part` 与 `/bg/read` 等非变更请求 | 位于 `JOURNALED_MUTATION_PATHS` 之外，不写入 Raft 日志 |
| 非 v2 版本快照（v1 / 未知版本） | `Restore()` 明确拒绝并返回错误，不静默迁移或损坏现有状态；历史 v2 遗留成员字段自动忽略 |
| 全体原副本同时恢复通信/重启 | 原目录先恢复 Raft 选举与复制，Host 在权威就绪前保持关闭；不互相等待先查 leader 才启动 |
| bootstrap seed 不可达 | 不建立新的单节点集群 |
| applied 流重复/断开/窗口落后 | 完整安装快照或顺序应用，投影不双 append，不凭游标开执行门 |

存储永久损坏、备份回滚、旧数据强制重建不纳入这份验收；正常 GC 与网络长期不可达已在上表覆盖。

## 16. 工作区实现对照

本表对应协议 v2 精简架构（1B + 双边两阶段状态机）的工作区实现；能力验证由实际测试记录支持，不代表已部署到生产环境。

| 领域 | 实现与验收位置 |
|---|---|
| Raft 与分区 | 真实 Raft/Bolt/快照，静态 1/3/5（最多 5）voter 配置、TCP 分区/恢复与单向链路验收；不自动缩容 |
| 单机 `--local` 模式 | `embedded-brain.ts` 拉起嵌入式 1 节点 Go `brain-service`（`hecatos-local`/`local-1`，`:0` 临时端口）；全项目单一权威 Go Raft FSM（已移除 TS `LocalStageStore`） |
| 初始化与身份 | `bootstrap`/`join`/`resume`，原目录身份约束，Bolt 1500ms 锁超时与有界关闭排空 |
| Host 执行资格 | 进程绑定、显式替换 CAS、确定性逻辑租约续期（`renew_host`）、全 13 条执行变更命令服务端确定性租约过期围栏与到期自愈接管、私密绑定证明、旧异步实例退休；新领导期恢复新的执行实例 |
| 索引、快照与归档 | $O(1)$ `preconditionIndex` 与按分支回收的 `commandSlotIndex`；领域无关 `retention_hold` 分支保留门控与切主幂等对账；免长锁 CoW 流式 `FSM.Snapshot()`；确定性 `compact_history`（`RetiredHostTerms` + `AppliedFeed` 同步） |
| 节点目录与传输安全 | Raft 复制节点清单/邀请码（`nodes-registry-v1` + `POST /v1/nodes-registry/replace` CAS + `NodesMigrated` 防复活）；Raft/HTTP TLS/mTLS（5s 握手超时 + 非回环 fail-closed）；集群 `/mcp` `runtime:mcp-exec:<node>` / `runtime:mcp-ctrl:<node>` 槽位围栏与自动对账 |
| 模型派发 | 确认 generation_context，异步鉴权后再次验证原执行资格 |
| 会话恢复 | call_only/request_confirmed、原调用首次派发、派发前取消；两种未知分开，原业务由模型核实 |
| 恢复输入与事件 | steer/events 可推进恢复，followUp 排队，新业务工具门限制；Watcher 为纯进程内内存轮询并由 Raft 阶段确定性重建，确认停止追踪不抹除未知 |
| 投影与客户端 | applied 消费、完整切面游标、快照回退、稳定批消息身份和 Web/CLI 校准 |
| Node/结果与端点边界 | 保留持久详情、32 KiB、分页及 GC；正向白名单 `JOURNALED_MUTATION_PATHS` / `FENCED_NODE_PATHS`（20 端点 `x-hecatos-fence` / `fencing-token-v1` / `--require-fence` / `--fence-cluster-id <clusterId>` 权威集群钉住与持久化单调水位围栏；TS `nodeFailureKind` 统一映射 `fencing_token_stale`、`fencing_token_required`、`fencing_cluster_mismatch` 为 `"fenced"`） / `READONLY_OBSERVATION_PATHS`（`/transfer/upload/part` 与 `/bg/read` 不写 Raft） |
| 静态成员配置 | `ConfigurationStore`、真实 `committedConfigIndex`、静态 `peers` 派生目录与只读 `GET /v1/cluster/members`（静态 1/3/5 节点模型，无在线动态成员重配置） |
| 完整持久性 | v2 快照格式保存 activation、已确认成员表/目录及会话事实；严格校验 `version == 2` 并明确拒绝 v1 及未知版本快照，自动忽略历史 v2 遗留成员操作字段 |

当前边界继续保持：main 分支；拒绝未纳入确认协议的树导航、本地 shell 与 leader 本地 upload/download/update 等入口（单会话上下文压缩已纳入 `context-compaction-v1` 确定性 `compaction_checkpoint` 协议）。生产部署、真实供应商及远端 Node 环境不由本地假模型/TCP 回归替代。

本协议不新增 session owner，不要求宿主自动重放业务，不引入数据丢失后的强制恢复流程。
