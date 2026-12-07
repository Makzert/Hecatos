# Hecatos 子代理系统设计规范（Subagents v2 — 经独立双路审查修订定稿）

设计基线：原生 Raft-first `BrainSession`（**零 Pi SDK 补丁**，仅依赖无补丁 `@earendil-works/pi-ai`）、Brain Raft 协议 v2、单进程 `node-agent`。
审查记录：已吸收两路独立对抗性审查的全部 P0/P1/P2 发现（门禁钩子语义、`SessionManager` ID 正则、7 路 `AsyncLocalStorage` 剥离、同步自清理执行模型、单协调器配置合并与 `call_only`/无模型快速核实）。

---

## 1. 需求分析与核心定位

### 1.1 用户对 Subagents 的真实诉求

从 Hecatos 的设备网格形态与多阶段工程工作流（调研 / 审查 / 实现）来看，主代理（Orchestrator）对子代理有四项核心需求：

1. **独立干净上下文（Unbiased & Unbloated Context）**：做设计审查、代码审计或多机故障取证时，子代理不能被主会话冗长历史污染，且只把浓缩结论归还给主会话。
2. **多角色与可选异构模型调度（Role, Mode & Model Selection）**：同一工作流中，主代理希望按子任务指定角色权限（只读调研/审查 `readonly` vs 单机落地执行 `act`），并可按需指定不同模型或思考等级（例如用不同模型做独立审查与编码实现，未指定时继承父会话模型与思考等级）。
3. **跨节点/多视角安全并发（Conflict-Free Parallelism）**：单次最多并发派发 4 个独立子任务，各子任务超时、报错互不牵连；涉及写/执行的并发子任务按目标节点硬隔离，杜绝同机踩踏。
4. **严格服从 Hecatos 分布式可靠性不变量**：无论是普通本地 Pi 模式还是受管 Brain Raft v2 模式，绝不泄漏会话、绝不产生后台 watcher 死信、绝不因单个子代理网络抖动误杀整个 Host 领导权租约。

### 1.2 与现有机制的清晰边界

| 机制 | 运行位置 | 生命周期 | 核心职责 |
|---|---|---|---|
| **主会话（Orchestrator）** | 控制平面（Pi / Brain Host） | 持久多轮会话 | 全局规划、长后台服务管理（`node_bg`）、跨节点决策与人工交互 |
| **`subagent`（本规范）** | 控制平面（Pi / Brain Host） | 严格受限于单次父调用的有界同步生命周期 | 上下文隔离的并发调研、独立审查或有界单机执行，退出即回收 |
| **`session_wait`** | 控制平面主会话信箱 | 单次等待窗口 | 挂起主会话等待后台工具回执或用户输入 |

---

## 2. 七大硬性设计不变量（Invariants）

1. **I1 — 合法且唯一的内部会话标识**：子代理会话 ID 统一采用 **`subagent-<32hex>`**（满足 Pi SDK `SessionManager` `/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/` 校验，不碰撞标准 UUIDv4，与常规用户会话明确区分）。
2. **I2 — 单调权限缩减与最前置门禁**：`EffectiveTools ⊆ ParentActiveRemoteTools ∩ ModeAllowlist ∩ TaskTools`。默认 `mode = "readonly"`；工具名、子动作、联合类型节点字段（含 `node_read.resultRef.node`、`node_transfer` 双端节点）、配置 `allowedNodes` 时的无参数 `node_status({})` 探测及 `cfg.approval` 均在最前置 `beforeToolCall` 门禁中 fail-closed 拦截（被拒调用零 Raft 脏写入）。
3. **I3 — 写节点策略（默认共享 + 可选互斥）**：`mode = "act"` 必须显式提供非空 `nodes` 白名单；`allowSharedActNodes` **默认 `true`**（同批次多个 `act` 子任务可共享目标节点，由 `node-agent` 变更队列与文件读写锁保序），显式传 `allowSharedActNodes: false` 时强制同批 `act` 任务的 `nodes` 互不相交。
4. **I4 — 7 路 `AsyncLocalStorage` 完全剥离**：启动子代理或触发子会话队列消费前，通过 `runDetachedSubagentContext`（委托给 `gateway/node-client.ts` 的 `exitAllRuntimeContexts`）显式脱离父级全部 7 个隐式上下文（`DirectGatewayContext`、`NodeFenceToken`、`ToolStageContext`、`CommandTicket`、`NodeRequestSignal`、`NodeResultContext`、`NodeVerification`）；父会话恢复期校验通过显式 `sessionId` 参数执行。
5. **I5 — 同步自清理执行模型（零异步后台脱管）**：子代理内部禁止创建跨轮次常驻资源（禁用 `node_bg(start|write|kill|cancel)`、`node_session(start|close)` 及 `session_wait`）。`act` 模式下的 `node_exec` 采用**子代理同步托管执行**：在单次 `execute()` 内以可中断 `sleep` 等待至完成、超时或取消；若超时/取消，在返回 `toolResult` 前通过无阶段副作用的控制通道（`callNodeBestEffortCancel`）发送 `/job/cancel`、清除未调度的本地 watcher 记录并固定返回 `backgrounded: false`。因此子代理**永不产生异步 `node-bg-result` 投递、永不触发 `SessionEvents.poke()` 僵尸唤醒、永不残留孤立后台 watcher 记录**。
6. **I6 — 单协调器退役、故障隔离与有界回收**：受管子会话仅在 `!isStreaming && !draining && !recoveringTransport` 且通过自身唯一 `hosted.coordinator.reconcileUnresolved()` 后，以合并后的完整配置提交 `set_config`（`subagent.state = "retired"`），杜绝双协调器 `StageHeadConflictError`。`reconcile()` 对 `retired` 子会话 $O(1)$ 直接跳过；父调用完成后，已退休且零活跃命令槽/空队列的子会话由 `ManagedBrainHost` 定期经 `POST /v1/compaction`（`compact_history`）从 Raft FSM 确定性回收。
7. **I7 — 全链路 `AbortSignal` 传导与有界容量**：Gateway 底层 `rawRequest`、`sleep` 及各文件/执行工具全链路合并响应 `AbortSignal`；全局并发信号量 `MAX_ACTIVE_SUBAGENTS = 4`；`HttpStageStore` 对 HTTP `429` 做有界指数退避；所有文本裁剪严格按 UTF-8 码点边界执行。

---

## 3. 工具契约与参数校验

### 3.1 参数 Schema

```ts
export type SubagentMode = "readonly" | "act";
export type SubagentThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export interface SubagentModelSpec {
  provider: string;
  id: string;
}

export interface SubagentTaskInput {
  /** 可选短名称（1..64 字符），用于进度与报告标识 */
  name?: string;
  /** 具体委托任务描述（trim 后非空，UTF-8 <= 16_384 字节） */
  task: string;
  /** 权限模式，默认继承批次 mode 或 "readonly" */
  mode?: SubagentMode;
  /** 允许操作的目标节点名列表；mode="act" 时必填且非空 */
  nodes?: string[];
  /** 可选工具子集白名单（只能收窄，不能突破父会话当前启用集或 mode 上限） */
  tools?: string[];
  /** 可选模型覆盖（"provider/id" 字符串或 { provider, id } 对象）；省略时继承父会话模型 */
  model?: string | SubagentModelSpec;
  /** 可选思考等级覆盖；省略时继承父会话（若目标模型不支持 reasoning 自动降为 "off"） */
  thinkingLevel?: SubagentThinkingLevel;
  /** 单任务超时毫秒数（5_000..900_000，默认 180_000） */
  timeoutMs?: number;
  /** 最大工具调用轮数（1..24，默认 12；耗尽后额外允许最多 1 轮无工具总结） */
  maxTurns?: number;
}

export interface SubagentParams {
  task?: string;
  tasks?: Array<string | SubagentTaskInput>;
  mode?: SubagentMode;
  nodes?: string[];
  tools?: string[];
  model?: string | SubagentModelSpec;
  thinkingLevel?: SubagentThinkingLevel;
  timeoutMs?: number;
  maxTurns?: number;
  /** 默认 true；设为 false 时强制同批次 mode="act" 任务的目标节点互不相交 */
  allowSharedActNodes?: boolean;
}
```

### 3.2 批次静态准入校验（Fail-Fast Before Any Side Effect）

1. **恢复期栅栏（不依赖隐式 ALS）**：调用新增的 `assertRecoveryActionAllowedForSession(parentSessionId, "execute")`；若父会话处于 `sessionIsRecovering(parentSessionId)`，立即报错拒绝派发新 `subagent`。
2. **`task` 与 `tasks` 互斥**：必须且只能提供一个，任务数 `1..4`，每项 `task` trim 后非空且 `<= 16 KiB`；`timeoutMs ∈ [5_000, 900_000]`，`maxTurns ∈ [1, 24]`。
3. **节点与互斥校验**：
   - 若指定 `nodes`：去重后非空，所有节点必须存在于 `loadConfig().nodes`。
   - 若 `mode === "act"`：`nodes` 必须显式指定且非空。
   - 若 `allowSharedActNodes === false`（默认 `true`）：同批次任意两个 `mode === "act"` 子任务的 `nodes` 不得存在交集。
4. **模型与思考等级解析**：
   - 未传 `model` 时使用父会话 `ctx.model`（若父无 `ctx.model` 则报错）。
   - 传入 `model`（`"provider/id"` 或 `{ provider, id }`）时，从宿主 `ModelRuntime` / `ctx.modelRegistry` 查找已注册模型；未找到立即报错。若所选模型 `!selectedModel.reasoning`，`thinkingLevel` 自动归一为 `"off"`。
5. **单调工具集求交与非空校验**：
   - `parentRemoteTools = new Set(pi.getActiveTools().filter(isSubagentCandidateTool))`。
   - 若任务显式指定 `tools`：若包含未知/永久禁用工具，或包含不在 `parentRemoteTools` / 当前 `mode` 允许集中的工具，立即明确报错（绝不静默吞掉显式请求的工具）。
   - 未显式指定 `tools` 时：`effectiveTools = parentRemoteTools ∩ modeAllowedTools(mode)`；若最终 `effectiveTools.size === 0`，立即报错提示父会话未启用可用的远程节点工具，禁止 0 工具盲跑。

---

## 4. 权限矩阵与双段式扩展钩子

### 4.1 子代理工具与子动作权限表

候选工具全集 `SUBAGENT_CANDIDATE_TOOLS`：`node_status`、`node_read`、`node_list`、`node_image_model`、`node_video_model`、`node_fs`、`node_bg`、`node_session`、`node_exec`、`node_write`、`node_edit`、`node_transfer`。（永久排除本地工具、`subagent`、`session_wait`、`node_update`、`node_upload`、`node_download`、`node_image`、`node_video`。）

| 工具名 | `mode: "readonly"` | `mode: "act"` | 节点与附加安全校验 |
|---|---|---|---|
| `node_status` | 允许（禁止 `tracking` 与 `operationRef`，恢复态除外） | 允许基础查询（禁止 `tracking` 与 `operationRef`，恢复态除外） | 仅做只读节点状态查询 |
| `node_read` | 允许（若无 `offset`/`limit` 且路径为图片后缀，要求启用 `node_image_model` 且模型支持 `image` 输入） | 同左 | 校验 `input.node ?? input.resultRef?.node`（严禁同时缺失或越界） |
| `node_list` | 允许 | 允许 | 校验 `input.node` |
| `node_image_model` / `node_video_model` | 允许 | 允许 | 校验 `input.node` |
| `node_fs` | 仅 `input.action === "stat"` | 允许 `stat` / `rm` / `mv` / `cp` | 校验 `input.node` |
| `node_bg` | 仅 `input.action ∈ {"status","list","read"}` | 仅 `input.action ∈ {"status","list","read"}`（禁止 `start`/`write`/`kill`/`cancel`） | 校验 `input.node` |
| `node_session` | 仅 `input.action ∈ {"state","list"}` | 仅 `input.action ∈ {"state","list"}`（禁止 `start`/`close`） | 校验 `input.node` |
| `node_exec` | 禁止 | 允许（禁止传 `sessionId`；目标节点 `cfg.approval === true` 时直接拒绝；同步自清理模式） | 校验 `input.node` 与 `!cfg.approval` |
| `node_write` / `node_edit` | 禁止 | 允许（目标节点 `cfg.approval === true` 时拒绝） | 校验 `input.node` 与 `!cfg.approval` |
| `node_transfer` | 禁止 | 允许（双端节点 `cfg.approval === true` 时拒绝） | 同时校验 `input.sourceNode` 与 `input.targetNode` 均在 `allowedNodes` 内 |

### 4.2 `input.recovery` 恢复参数专用放行规则

网关为可恢复工具包裹了 `{ recovery: { operationRef, action } }` 联合参数（此时 `input` 不含 `node`/`action` 字段）。门禁在最顶部按以下顺序判定：

1. 若 `"recovery" in input && input.recovery !== undefined`：
   - 若 `!sessionIsRecovering(childSessionId)` → `{ block: true, reason: "recovery action is only valid when recovering an unverified operation" }`。
   - 若 `Object.keys(input).length !== 1 || !effectiveTools.has(event.toolName)` → `{ block: true, reason: "invalid recovery parameters" }`。
   - 否则**直接放行**（豁免常规 `node`/`action` 字段检查与 `maxTurns` 轮次限制，交由 `executeRecovery` 校验 `operationRef` 归属当前 `childSessionId`）。
2. 同理，当 `sessionIsRecovering(childSessionId) === true` 时，`node_status({ operationRef })` 放行给恢复观察逻辑。

### 4.3 双段式扩展注册顺序与轮次软硬收口（解决 `emitContext` 覆盖与 `terminate` 语义）

为同时满足「`tool_call` 早于 Stage Commit 短路」与「`context` 晚于 `host.ts` `buildRecoveryContext` 追加提示」，子代理策略拆为两个轻量扩展工厂：

- **首位门禁 `createSubagentGateHandler`（及扩展包装 `createSubagentGateExtension`）**：挂载于 `BrainSession.beforeToolCall`，在 Stage Commit 之前短路拦截越权工具、节点、审批及轮次超限。
- **末位转换 `createSubagentTurnTransform`（及扩展包装 `createSubagentTurnExtension`）**：在 `ManagedBrainHost.buildSession` 的 `transformContext` 阶段于 `buildRecoveryContext` 之后追加瞬态预算提示并返回新数组，**绝不被前序处理器覆盖**。

**轮次预算状态机（纯历史驱动、零可变计数、对任意 `maxTurns ∈ [1, 24]` 精确闭合且跨重建持久）**：
- 注意 Pi SDK 执行顺序：`streamAssistantResponse` 在触发 `tool_call` 钩子**之前**已将本轮 `assistant` 消息推入 `messages`，而 `context` 钩子在生成下一条 `assistant` 消息**之前**运行。
- 定义纯函数 `countUsedToolTurns(messages)`：统计 `messages` 中包含至少一个 `type === "toolCall"` 块的 `assistant` 消息总数（受管恢复态 `sessionIsRecovering(childSessionId) === true` 期间豁免轮次拦截）。
- **`context` 钩子（LLM 请求前）**：当 `!sessionIsRecovering(childSessionId) && countUsedToolTurns(event.messages) >= maxTurns` 时，在 `event.messages` 副本末尾追加瞬态用户提示：`"[Subagent Budget Notice] Tool call budget (${maxTurns}/${maxTurns}) is exhausted. Do NOT call any tools; synthesize your final concise report now based on the evidence already gathered."`
- **`tool_call` 门禁（当前 `assistant` 消息已入栈）**：
  - `usedToolTurns <= maxTurns` → **允许执行**（例如 `maxTurns = 1` 时第 1 轮 `usedToolTurns === 1 <= 1`，同一批次多个并发 `toolCall` 均看到 `1` 并一致放行）。
  - `usedToolTurns === maxTurns + 1` → **首次超预算警告拦截**，返回 `{ block: true, reason: "Tool budget exhausted. Write your final text summary now without calling tools." }`（**不设 `terminate: true`**，批内所有并发 `toolCall` 行为一致，给模型唯一一次总结机会）。
  - `usedToolTurns >= maxTurns + 2` → **硬上限终止**，返回 `{ block: true, terminate: true, reason: "Hard turn ceiling reached." }`，由 `shouldTerminateToolBatch` 立即终止循环。
- **输出提取器 `extractSubagentOutput(messages)`**：倒序扫描 `messages`，跳过空文本块（如 `agent.js` 中止时生成的 `content: [{ type: "text", text: "" }]`），提取最后一条含有效非空文本的 `assistant` 消息正文，防止总结丢失。

---

## 5. 底层网关配套加固（消除悬挂、死锁与跨会话污染）

本规范对现有网关做四处最小、向后兼容的基础设施加固：

1. **全链路 `AbortSignal` 传导（消除 60s 慢请求挂起）**：
   - `control-plane/gateway/node-client.ts`（`rawRequest`）：将超时信号改为 `requestSignal ? AbortSignal.any([AbortSignal.timeout(budget), requestSignal]) : AbortSignal.timeout(budget)`。
   - `control-plane/gateway/execution-policy.ts`：`sleep(ms: number, signal?: AbortSignal)` 支持 `signal` 提前中断并清理定时器。
   - `control-plane/gateway/tools/files.ts`、`transfer.ts`、`media.ts` 与 `control-plane/gateway/execution.ts`：补齐向 `enqueueNode` / `enqueueNodeCommand` 透传 `_signal`；`node_fs` 在 `act` 模式下同样校验 `!cfg.approval`。
   - `node-client.ts` 新增导出 `callNodeBestEffortCancel(cfg: NodeConfig, target: { jobId?: string; commandId?: string }, timeoutMs = 3_000)`：走无阶段副作用的直连控制通道发送 `/job/cancel`，支持按 `bgId` 或 `commandId` 取消，不写 `node_request` stage、不触发 `markNodeOutcomeUnknown`。
2. **`node_exec` 子代理同步自清理模式（消除后台脱管与孤立 watcher 记录）**：
   - 在 `execution.ts` 的 `node_exec` 中，识别 `isSubagentSessionId(sessionId)`：
     - 当模型未显式传 `waitTimeout`/`waitTimeoutMs` 时，同步等待预算直接取子代理剩余时间预算（不受常规默认 `30_000ms` 或 `120_000ms` 上限截断）；门禁同时钳制 `timeout`、`waitTimeout`、`waitTimeoutMs`。
     - 全程包裹 `try/finally`：若命令在窗口内终结，清除未调度的本地记录并返回 `backgrounded: false`；若在 `/bg/start` 发出后因 `_signal` 中止或等待耗尽（无论是否已拿到 `bgId`），在 `exitNodeRequestSignal` + 独立 3s 超时下调用 `callNodeBestEffortCancel(cfg, { jobId: bgId, commandId: meta.commandId }, 3_000)`（忽略网络异常），并在非 `NodeOutcomeUnknownError` 路径下调用 `watchers.bg.clearSession(sessionId)`，返回同步错误 `toolResult`（**`backgrounded: false`, `canceled: true`**）。同时内存 `watchers.bg.recover()` 也会自动清理任何遗留的 `isSubagentSessionId` 内存 watcher 记录。
3. **网关生命周期隔离**：
   - `control-plane/node-gateway.ts`：`createGatewayLifecycle` 对 `isSubagentSessionId(sessionId)` 会话**不计入 `sessions` 引用表**，绝不触发 `firstSession`（`commands.clear` / `recover` / `onboarding.start`）或末会话 `reset` / `onboarding.stop`；`session_shutdown` 时仅清理自身的 `watchers.detach`、`commands.clearSession` 与 `watchers.bg.clearSession`。
   - `control-plane/gateway/command-lanes.ts`：新增 `purgeSettledSessionTickets(sessionId: string)`，仅在会话确认 `retired`（无任何未决 Raft `node_request`）后清除残留 `pendingTickets`。
4. **`HttpStageStore` HTTP 429 瞬态退避**：
   - `control-plane/brain/http-stage-store.ts`：当 `response.status === 429` 时，先调用 `await response.body?.cancel().catch(() => {})` 释放连接，再以每次独立的 `AbortSignal.timeout(this.timeoutMs)` 执行最多 4 次带抖动指数退避（`50ms, 100ms, 200ms, 400ms`）。

---

## 6. 统一受管执行架构（`ManagedBrainHost`）

无论单机 `--local`（嵌入式 Go Raft）还是多副本集群模式，均统一经 `ManagedBrainHost` 运行子代理（`subagents/tool.ts` 通过 `findManagedSubagentHost(parentSessionId)` 定位宿主，缺席时 fail-closed 抛出 `StageCommitUnavailableError`）：

### 6.1 分层编排与宿主桥接（`host-subagents.ts` / `managed-runner.ts` / `managed-reconcile.ts`）

- **`subagents/tool.ts`**：`createSubagentToolDefinition` 执行静态准入校验后，在父 `withToolStageContext` 内委托给注册到 `ManagedSubagentHostDriver` 的宿主驱动。
- **`brain/host-subagents.ts`**：将 `ManagedBrainHost` 内部会话、协调器、`reconciliation` 串行队列及 `closingSubagents` / `pendingSubagentRetireHints` 围栏适配为窄桥接接口 `ManagedHostInternalBridge`（`runHostSubagentBatch`、`quiesceSubagentSession`、`finalizeAndRetireHostSubagent`、`finalizeAndRetireHostSubagentOnReconciliation`）。
- **`subagents/managed-runner.ts`**：`runManagedHostSubagentBatch` 与 `runSingleManagedSubagent` 在 `runDetachedSubagentContext`（脱离 7 路 ALS）与全局 `SubagentSemaphore`（`MAX_ACTIVE_SUBAGENTS = 4`）保护下创建受管子会话、投递 `steer` 任务提示，并平滑跟进同任期 `recoverTransport` 重建，退出前经 `bridge.finalizeAndRetireSubagent` 同步收口。
- **`subagents/managed-reconcile.ts`**：集中实现 `closeCallOnlySubagentInvocations`、无模型快速核实 `tryFastReconcileSubagentOperations`、`collectUnresolvedSubagentSummaries`、Leader 切主子会话恢复 `reconcileSubagentOnTakeover` 与父调用中断收口 `finalizeParentSubagentCalls`。

### 6.2 会话创建、持久化元数据、HTTP 与 SSE 隔离

- 确定性子会话 ID：`subagent-${sha256(JSON.stringify([parentSessionId, parentCallInstanceId, index])).slice(0, 32)}`。
  - 父调用实例 ID 由 `host-subagents.ts` 读取 `parent.projection.stages`（或回退 `coordinator.readStages`）中的 `latestToolInvocation(stages, parentToolCallId)` 获取。
- **持久化元数据 `config.subagent`（支撑 `buildSession` 重建挂载与诊断摘要）**：
  - 在 `initialConfig.subagent` 中完整写入 `{ parentSessionId, parentCallInstanceId, parentToolCallId, index, name, mode, allowedNodes, effectiveTools, maxTurns, deadlineAt, createdAt, state: "running" }`。
  - `ManagedBrainHost.buildSession` 检测到 `isSubagentSessionId(view.sessionId)` 且存在 `view.config.subagent` 时，自动从持久化元数据恢复挂载 `createSubagentGateHandler` 与 `createSubagentTurnTransform`（并剔除 `subagent` 工具；父会话 `defaultTools` 则默认包含 `"subagent"`），确保 `recoverTransport` 重建会话时不丢失权限白名单、节点白名单或轮次上限。
- **串行安全创建与排队取消检查**：复用 `host.createSession(initialConfig, childId, childSignal)`（走 `reconciliation` 队列，与 `reconcile()` / `disposeSessions()` 严格互斥）；在调用 `store.createSession` 前检查 `childSignal?.aborted` 提前放弃，创建后若已取消则立即收口退役。外部 HTTP `POST /sessions` 显式拒绝 `isInternalSessionId(input.sessionId) || input.sessionId.startsWith("subagent-")`。
- **HTTP 写接口全封闭隔离**：`POST /sessions/:id/input`、`/config`、`/clear-queue`、`/resume`、`/abort` 对 `isSubagentSessionId(id) || id.startsWith("subagent-")` 一律返回 `409`。
- **列表与诊断摘要**：`GET /sessions` 默认过滤掉 `runtime:*`、`mcp:*` 与内部子会话；当携带 `?includeSubagents=1`（或 `?parentSessionId=<id>`）时返回子代理条目，且当子会话已退役卸载内存后，直接从持久化的 `item.config.subagent` 读取 `summary`、`terminalStatus`、`parentSessionId`、`createdAt`、`completedAt` 填充响应。
- **SSE 广播隔离**：`ManagedBrainHost.publish` 对 `isSubagentSessionId(sessionId)` 抑制全部消息/工具级流式事件，仅在创建与退役时发送极简 `{ type: "subagent_lifecycle", sessionId, parentSessionId, state }`。

### 6.3 单协调器退役状态机与无模型快速核实（严格保持 At-Most-Once）

1. **正常运行与同任期故障自愈**：
   - `runSingleManagedSubagent` 在 `runDetachedSubagentContext` 与 `SubagentSemaphore` 保护下向 `childId` 投递任务并等待收敛。
   - 若子代理在 `timeoutMs` 内且未关闭时遭遇单节点瞬态故障触发 `NodeOutcomeUnknownError`：`recoverTransport` 在同一 `(ownerToken, incarnationEpoch)` 下重建 `this.sessions.get(childId)` 并执行恢复观察轮次；`managed-runner.ts` 识别同任期重建并平滑跟进新 `HostedSession`，不影响兄弟子代理。
2. **取消 / 超时 / 退出时的单协调器收口（`closingSubagents` / `pendingSubagentRetireHints` 宿主级围栏）**：
   - 在 `ManagedBrainHost` 上维护宿主级集合 **`closingSubagents`** 与 **`pendingSubagentRetireHints`**。一旦子任务完成、到达 `timeoutMs` 或收到父取消信号，进入 `finalizeAndRetireHostSubagent`（`brain/host-subagents.ts`）：
     1. 先执行 `ctx.closingSubagents.add(childId)`、`ctx.pendingSubagentRetireHints.set(childId, ...)` 与 `markSubagentClosingMeta`！
     2. 在 `host.ts` 的 `reportSession`、`recoverTransport`、`scheduleReceiptRecovery` 与 `activate` 中：凡 `isSubagentClosing(id, hosted)` 为真的子会话，**立即 `return`**——绝不新建第二个 `HostedSession`/`StageCoordinator`、绝不调用 `this.runtime.close()`、绝不发送 `"brain-takeover"`！
     3. 通过 `quiesceSubagentSession(ctx, childId, true)` 等待在途 `recoveringTransport`/`activating`/`draining` 结束并 `retire()` + `abort()` 唯一 `hosted`。
   - 随后在 `reconciliation` 串行队列内由 `finalizeAndRetireHostSubagentOnReconciliation` 在唯一 `hosted.coordinator` 上执行收口：
     1. **第一步先调 `await hosted.coordinator.reconcileUnresolved()`**；成功后再按需清理待消费用户输入队列（若有 `user` 消息再调 `clearQueuedUserMessages`），杜绝在 `unresolved` 状态下调 `clearQueue` 抛错。
     2. 调用 `closeCallOnlySubagentInvocations`（`managed-reconcile.ts`）结清所有 `call_only` 未结调用（`requests.length === 0 && !result`）。
     3. 调用 `tryFastReconcileSubagentOperations`（`managed-reconcile.ts`）在 `withNodeFenceToken` 下执行一次**遵循 At-Most-Once 铁律的无模型快速核实（零 LLM 调用，全程直接调用 `hosted.coordinator.commit`，不依赖 ALS）**：
        - **只读观测请求**（`pathname ∈ READONLY_OBSERVATION_PATHS`，如 `/read`、`/list`、`/fs/stat`、`/bg/read`，无 `commandSeq`、无写副作用）：直接提交中断 `tool_result` 安全结清。
        - **后台启动请求（`/bg/start`）**：先通过 `callNodeBestEffortCancel(cfg, { commandId })` 请求终止，再查 `/health` 及 `/command/status`；若 `journalEpoch` 匹配且已达终态（`succeeded`/`failed`/`canceled`/`timed_out`/`killed`），提交终态 `tool_result`（固定 `details.backgrounded = false`）。
        - **普通写命令（`/write`、`/edit`、`/fs/*` 等带 `commandSeq` 的变更）**：查询 `/health` 与 `/command/status`；**仅当 `journalEpoch` 匹配且节点明确返回已确认终态回执（`succeeded`/`failed`/`canceled`/`timed_out`）时**，才提交终态 `tool_result` 并释放 `command_slots.go` 槽位。**严禁凭 `404 not_found` 释放写槽位**（遵循 `recovery.ts` 铁律，防止滞留在途 TCP 包稍后落地造成脑裂或序号复用）。
     4. 通过 `collectUnresolvedSubagentSummaries` 重新评估剩余操作：
        - **全部结清**：先 `hosted.retire()`，在同一 `hosted.coordinator` 提交合并后的完整配置 `set_config`（`{ ...hosted.projection.config, subagent: { ...priorMeta, state: "retired", closing: true, terminalStatus, summary, completedAt, turnsUsed, durationMs } }`），销毁内存 `HostedSession`，最后调用 `purgeSettledGatewaySession(childId)` 清理本地网关保留与 ticket！
        - **仍有未决写操作（如节点失联或请求处于未知 `404` 在途窗口）**：提交合并后的 `set_config`（`state: "unresolved"`, `closing: true`, `unresolvedOperations`），销毁内存 `HostedSession`，先调用 `restoreManagedGatewayReservations` 再调用 `deactivateManagedGatewaySession(childId, true)` **严格保留 `reservations` 序号围栏（绝不调 `purgeSettledGatewaySession`）**，向父代理返回 `status: "unknown_outcome"` 及受影响节点与 `operationRefs`。
3. **Leader 切主 `reconcile()` 的 $O(1)$ 跳过与 404 防护**：
   - `reconcile()` 遍历 `store.listSessions()` 时：
     - `isSubagentSessionId(id) && item.config?.subagent?.state === "retired"` → **直接 `continue` 跳过**（0 次 `recoveryView`，0 内存占用）。
     - 未退役的 `subagent-*`：读取 `recoveryView(id)` 并调用 `reconcileSubagentOnTakeover`（`managed-reconcile.ts`），执行相同的 `call_only` 结清与无模型快速核实；若已无未决写操作则直接补标 `state: "retired"` 并跳过构建 `AgentSession`；若仍有未决写操作，仅调用 `restoreManagedGatewayReservations` 恢复其节点序号围栏，不唤醒已中断子代理的 LLM。
   - `finalizeParentSubagentCalls`（父会话切主收口）：先获取 `existingIds = new Set((await store.listSessions()).map(s => s.sessionId))`（仅对 `existingIds.has(childId)` 的子会话读取 `recoveryView`，避免未创建的子会话触发 `404` 异常），用 `try/catch` 防御性解析父 `subagent` 输入，不要求 `control.validation` 必存在（覆盖 `assistant_message` 已提交但 `tool_call` 未提交的切主窗口），汇总各子任务已确认输出或未决 `operationRefs` 后提交确定性父 `tool_result`（`status: "interrupted"`）。

---

## 7. 容量上界与输出信封

| 资源项 | 硬上界 | 说明 |
|---|---|---|
| 单次调用任务数 `MAX_TASKS_PER_CALL` | `4` | 超限立即拒绝 |
| 进程并发活跃子代理数 `MAX_ACTIVE_SUBAGENTS` | `4` | `SubagentSemaphore` FIFO 排队；区分排队期 `deadline` 超时（`timed_out`）与父 `abort`（`canceled`） |
| 单任务输入长度 | `16 KiB` | UTF-8 字节上限 |
| 单任务超时 `timeoutMs` | `5_000..900_000 ms`（默认 `180_000`） | 独立 `AbortController`，单任务超时不影响并行兄弟 |
| 工具轮次预算 `maxTurns` | `1..24`（默认 `12`） | `maxTurns` 轮工具调用 + 最多 1 轮总结（违抗上限硬截断） |
| 单子代理返回正文 / 整批总正文 | 单项 `<= 4_096 B`，整批 `<= 12_288 B` | `truncateUtf8` 严格按 UTF-8 码点边界裁剪，零 `\uFFFD` |
| `toolResult.details` | 精简结构化元数据（`<= 4_096 B`） | 含 `status`、`sessionId`、`mode`、`nodes`、`model`、`durationMs`、`turnsUsed`、`unresolvedOperations`，不重复存放大段 `output` |

---

## 8. 模块布局

- `control-plane/subagents/types.ts` — 公共契约、状态与受管元数据类型
- `control-plane/subagents/utf8.ts` — 码点安全 `truncateUtf8` 与批量输出信封格式化
- `control-plane/subagents/semaphore.ts` — 区分超时与父取消的 FIFO 并发信号量
- `control-plane/subagents/policy.ts` — 静态准入校验、模型解析、`allowSharedActNodes` 检查
- `control-plane/subagents/gate.ts` — 前置 `Gate` 处理器/扩展、后置 `Turn` 转换/扩展、智能输出提取器
- `control-plane/subagents/detached-context.ts` — 7 路 `AsyncLocalStorage` 统一脱离包装器（委托给 `gateway/node-client.ts` 的 `exitAllRuntimeContexts`）
- `control-plane/subagents/managed-runner.ts` — 受管 Host 子代理执行器与同任期等待收敛（单机 `--local` 与多副本集群共享同一受管执行轨）
- `control-plane/subagents/managed-reconcile.ts` — 无模型快速核实、未决操作汇总与切主收口
- `control-plane/subagents/tool.ts` — `createSubagentToolDefinition` 工具定义与 `ManagedSubagentHostDriver` 调度入口
- `control-plane/brain/host-subagents.ts` — 受管宿主子代理上下文适配、`closingSubagents` 围栏与单协调器退役状态机
- 配套模块：`control-plane/brain/host.ts`、`host-server.ts`、`managed-runtime.ts`、`command-ticket.ts`、`recovery-actions.ts`、`http-stage-store.ts`、`control-plane/node-gateway.ts`、`gateway/command-lanes.ts`、`gateway/node-client.ts`、`gateway/execution-policy.ts`、`gateway/execution.ts`、`gateway/bg-resources.ts`、`gateway/node-verification.ts`、`gateway/result-envelope.ts`、`gateway/tools/files.ts`。
