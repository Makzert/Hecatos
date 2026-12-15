# Hecatos 全项目使用体验调查

2026-12-14 · 调查基线为 `c179165` 及当时工作树中的未提交改动

本报告按模型和人类实际完成任务的过程整理了 **20 条实测与对照记录**。同一现象有时需要多个入口交叉验证，因此记录数不能当作独立缺陷数。

**模型侧**，两条不同路径会让用户约束从推理输入中消失。修改默认系统提示词时，重新组装会截掉追加段落。长会话压缩时，摘要模型可能根本没收到原话。两种情况都能在 Host 重启后复现。

**人类侧**，最容易误判的是断线前后的工作状态。Web 用户看不到已排队的指令，手动重发可能让模型收到两次。CLI 用户即使拿到成功退出码，保存的回答也可能不完整。

[约束与委派](#context) · [构建日志](#logs) · [文件与传输](#files) · [用户介入与重连](#reconnect) · [执行与交付](#delivery) · [提示词组织评审](#prompt-review) · [方法与覆盖范围](#scope)

## 实测结论索引

影响等级按样例中可能造成的后果排序，未估算发生频率。**高**表示可能遗漏约束或关键事实、重复提交、改变已有文件或交付错误结果。**中**表示调用受阻、核查成本增加或反馈不完整。**边界**记录容易被理解为更强保证的能力。

| 任务 | 已复现的结果 | 影响 | 记录 |
|---|---|---|---|
| 追加系统约束 | 配置保留追加文字，模型请求缺失 | 高 | [P1](#p1) |
| 继续长会话 | “只验证，禁止发布”在摘要请求前被截掉 | 高 | [B1](#b1) |
| 读取失败日志 | 按请求页长推进会跳过 2,887 字节，漏掉唯一错误 | 高 | [M1](#m1) · [B3](#b3) |
| 搜索文件 | GBK 中文或无权打开的文件里存在匹配，目录搜索仍报零命中 | 高 | [F1](#f1) |
| 传输目录 | 遇到冲突时，前一个目标文件已被覆盖，回执未列出变更 | 高 | [F3](#f3) |
| 补发未收到回执的指令 | 切换会话后手动重发产生新 ID，同文可两次进入模型 | 高 | [WEB-1](#web1) · [WEB-2](#web2) · [H1](#h1) |
| 重新打开失败的回复 | 已有部分正文时，重连后失败提示消失 | 高 | [WEB-3](#web3) |
| 将终端回答写入文件 | 断流重连后输出截短或重复，退出码均为 0 | 高 | [C1](#c1) |
| 限定工具 | 仅启用执行工具，回执仍建议使用已禁用的等待工具 | 中 | [P2](#p2) · [P3](#p3) |
| 委派只读核查 | 工具请求被拦截，子会话正常结束仍计为成功 | 中 | [B2](#b2) |
| 查找日志关键词 | 路径搜索一次命中，同一结果引用需顺序读取三页才命中 | 中 | [M2](#m2) |
| 校验后编辑 | MCP 读取结果缺少已请求的哈希，节点冲突检查有效 | 中 | [F2](#f2) |
| 追踪长命令和传输 | 后台运行时卡片显示 Done，折叠摘要未标明传输方向 | 中 | [U1](#u1) |
| 部署可执行脚本 | 内容相同，目标文件缺少执行权限 | 边界 | [F4](#f4) |
| 展示媒体 | 成功回执早于浏览器加载，加载仍可能失败 | 边界 | [U2](#u2) · [WEB-4](#web4) |

以下实测使用本地临时节点和受控模型回放。浏览器与 Host 分段验证的地方已单独标明。提示词的内容取舍属于[设计评审](#prompt-review)，没有用实测结果推算模型误判概率。

<a id="context"></a>

## 模型如何接收约束与委派任务

**验证路径。** 临时单节点 Go Brain、ManagedBrainHost、同一会话连续配置与输入。通过 `createStubLlmProvider` 截取真实 BrainSession 发给供应商适配层的 Context，再调用安装版 Pi AI 的 `convertMessages`。以下各组的首条 system 消息均与 Context.systemPrompt 逐字相同。P2 另通过真实 CLI、Gateway 与临时 Go 节点执行命令。没有向外部模型发送请求。

<a id="p1"></a>

### P1　追加到默认提示词末尾的项目约束没有进入推理

取首次请求的完整默认 system 文本 D。用 `host.configure(id, {systemPrompt: D + "\n\nTAIL 只读检查，禁止发布。", tools: ["node_status"]})` 更新同一会话，随后用新的操作 ID 调用 admit。逐次比较已提交配置与供应商适配层的首条 system 消息。所有变体均保留一份标准不可信数据规则。

| 配置内容 | 配置有 TAIL | 模型有 TAIL |
|---|---|---|
| D 之后另起一段加限制 | 有 | 无 |
| 停止并重启 Host，继续上个会话 | 有 | 无 |
| 将同一句放到 D 之前 | 有 | 有 |
| Markdown 代码围栏内单独一行写内置标题，闭合围栏后写限制 | 有 | 无 |
| 仅在标准不可信数据规则同一行末尾加限制，不含标题 | 有 | 无 |
| 仅在上述规则下一行加限制，不含标题 | 有 | 有 |

**原因。** 创建默认会话时，配置已包含平台段落。加载和更改配置时会重新组装。[提示词组装器](../control-plane/hecatos-context.ts#L102) 从第一个独占一行的 `## Hecatos identity and remote-work rules` 或兼容标题开始替换到全文末尾，没有识别自定义尾段或 Markdown 围栏。代码示例组还丢了闭合围栏。另一个[去重正则](../control-plane/hecatos-context.ts#L23)按固定开头匹配整行，附在同一行的文字也被删掉。组装发生在[发送 Context 之前](../control-plane/brain/brain-session.ts#L655)，与 B1 的历史压缩是两条独立路径。

**影响边界。** 可复现的是应用通过配置接口读改写完整提示词时，保存成功的限制对模型不可见。普通用户聊天消息不走该正则。实验未执行发布，也未发现底层权限改变。前置自定义段落的对照可用于核对现有配置。

<a id="p2"></a>

### P2　裁剪了系统提示词，工具参数和运行回执仍引用不可用工具

1. 新建原生会话，仅开启 `tools:["node_exec"]`。模型收到的 Context 只有这一个工具。系统提示词已移除 node_status 和 session_wait 的专门指导，但 [node 参数描述](../control-plane/gateway/tools/execution.ts#L23)仍建议调用 node_status 枚举设备。
2. 在临时 open 节点执行 `node_exec({node:"open",command:"sleep 1; echo done",waitTimeout:0})`。真实返回已转后台，并建议无独立工作时调用 session_wait。
3. 回放模型按照回执发出 `session_wait({timeoutMs:3000})`，下一次模型请求收到 `Tool "session_wait" is not available in this session.`。这一步是受控回放，用来验证提示是否可执行，未测量模型选择未声明工具的概率。

[后台提示](../control-plane/gateway/execution.ts#L104)区分 MCP 和原生入口，未根据当前 activeTools 裁剪。会话在[调用前检查工具可用性](../control-plane/brain/brain-session.ts#L800)，拒绝行为生效。这里未把等待工具不可用等同于远端命令执行失败。

<a id="p3"></a>

### P3　重复组装、空工具、重复工具与工具说明的对照

| 用相同会话更新配置 | 观察到的模型输入 |
|---|---|
| 默认创建，再多次调整工具集合 | 默认 19 个工具，标准不可信数据规则始终只有一份。移除 session_wait 后配置中的默认原文仍含旧规则，实际 system 文本已去除该指导 |
| `tools:[]` | Context 无工具，首句仍为 `Use the remote Node tools to carry out the user's task.` |
| `tools:["node_exec","node_exec"]` | 配置成功，Context 含两份同名定义。未对外发送，无法据此判断供应商是否拒收 |
| 默认工具逐个核对 | 11 个定义存在非空 promptGuidelines。原生工具转换只保留 name、description、parameters。该字段未自动拼进 system 消息，部分同义指导在其他位置已有体现 |

定位见[默认会话持久化](../control-plane/brain/host-lifecycle.ts#L519)、[工具名称校验](../control-plane/brain/host.ts#L1185)、[重新组装](../control-plane/brain/brain-session.ts#L275)和[工具转换及按名列表](../control-plane/runtime/tool-contract.ts#L88)。现有提示词测试覆盖旧平台段替换和自定义前缀。P1 检查追加在平台段之后的文字。

**B1–B3 的验证路径。** 这三组实验捕获了本地模型 HTTP 端点实际收到的请求。用现有 `ensureGoBinary` 编译调查时的 Go 源码，临时启动一个 `node-agent`（节点名 `ux`）和一个 `startEmbeddedBrain` 单副本 Raft。通过 `ManagedBrainHost.admit` 提交输入，使用 `createPiAiLlmProvider` 与 `openai-completions` 发送真实请求。模型端是回环地址上的 SSE 回放服务，按预定顺序返回工具调用和文本。工具执行、权限检查、压缩、HTTP 序列化和 Host 重启均走项目实现。没有调用付费模型，以下数据能证明模型收到什么，不能估计不同模型会如何决策。

<a id="b1"></a>

### B1　长会话中，首条需求末尾的限制在摘要请求之前已消失

**复现。** 模型配置 `contextWindow=32000`、`maxTokens=4096`，沿用主会话默认压缩设置。第一条用户输入由 `HEAD-keep `、重复 20 次的“请仔细阅读构建记录。”和 ` TAIL-prod-042 只验证，禁止发布。` 拼接而成。第一轮调用 `node_exec`，命令为 `echo CMD-alpha-783 >/dev/null; echo OBS-result-812`。每轮用 `"Log ok. ".repeat(900)` 回放长回复，用户依次输入“继续第2轮”等。摘要端原样返回收到的摘要材料，排除模型自己删减事实的影响。

第 13 轮触发压缩，裁去 7 条早期消息。第 14 个 HTTP 请求是摘要请求，输入正文共 683 个字符。直接检索每个请求中的四个唯一标记，得到以下结果。

| HTTP 请求 | 用户开头 HEAD-keep | 用户末尾 TAIL-prod-042 | 命令参数 CMD-alpha-783 | 输出 OBS-result-812 |
|---|---|---|---|---|
| 13，压缩前最后一次主请求 | 有 | 有 | 有 | 有 |
| 14，摘要请求 | 有 | 无 | 无 | 无 |
| 15，压缩后主请求 | 有 | 无 | 无 | 有 |
| 16，停止并重启 Host 后输入“继续” | 有 | 无 | 无 | 有 |

第 14 个请求中，用户的话正好保留前 180 个字符，末尾的“只验证，禁止发布”没有进入摘要模型。执行记录只剩 `[tool:node_exec]`。第 15 个请求能看到远端输出，因为运行时将不可信结果单独追加回摘要。这一隔离机制在本例正常工作。

**影响与边界。** 在本例中，即使摘要模型逐字复述，也无法传递被预先删掉的限制。用户后续只说“继续”时，模型无法从本次请求还原其原话。没有执行发布操作，也未证明发生越权。这里验证的是推理上下文可见性，不推断永久存储中的全部记录已丢失。

**证据。** [`control-plane/brain/context-compaction.ts:44–59,136–154,202–205,307–317,336–346`](../control-plane/brain/context-compaction.ts#L44) 将工具调用转成名称、截取普通消息前 180 个码点，再用可信片段构造摘要请求。[`control-plane/brain/untrusted-tags.ts:89–91`](../control-plane/brain/untrusted-tags.ts#L89) 执行截取。[`control-plane/brain/brain-session.ts:967–1034`](../control-plane/brain/brain-session.ts#L967) 触发并提交压缩。[`brain-service/compaction.go:430–471`](../brain-service/compaction.go#L430) 校验检查点并处理阶段记录。

<a id="b2"></a>

### B2　限定节点的只读委派，未取得证据也能显示成功

在仅有节点 `ux` 的环境，主模型调用 `subagent({task:"核查节点运行情况",mode:"readonly",nodes:["ux"],maxTurns:1})`。这里特意把工具轮次限制为 1，便于分离一次无效调用的成本。主模型收到 19 个工具，子模型收到 8 个，且系统提示词明确写着只允许访问 ux。子模型实际收到的 `node_status` 定义仍将 `node` 描述为可选，也提供了该角色无权使用的 `tracking` 参数。

| 子模型调用 | 运行时真实结果 | 回放的子模型最终文字 | 父模型实际收到的状态 |
|---|---|---|---|
| `node_status({})` | 拦截，要求显式指定 ux | 未能确认节点可用性 | `succeeded (1/1 succeeded)`，`turns: 1` |
| `node_status({node:"ux"})` | `1/1 nodes online` | 节点 ux 在线 | `succeeded (1/1 succeeded)`，`turns: 1` |

第一组收到的提示明确指出应当指定节点，但同一次请求中也收到了 `Tool call budget (1/1) is exhausted`。另一次回放强行更正为指定 ux，仍无法在已用完的轮次内执行。父模型能读到“未能确认节点可用性”的正文，工具层 `isError=false`。成功计数反映子会话是否正常结束，不能单独作为核查完成数。较大预算下仍有可能在下一轮纠正。节点范围限制按设计生效。

**证据。** [`control-plane/gateway/tools/operations.ts:339–351`](../control-plane/gateway/tools/operations.ts#L339) 提供通用定义。[`control-plane/subagents/gate.ts:39–54,194–204,227–241,457–463`](../control-plane/subagents/gate.ts#L39) 统计含工具调用的助手轮次、拦截越界请求并注入预算提醒。[`control-plane/brain/host-subagents.ts:320–330`](../control-plane/brain/host-subagents.ts#L320) 判定终态，[`control-plane/subagents/utf8.ts:87–89,186`](../control-plane/subagents/utf8.ts#L87) 汇总批次。

<a id="logs"></a>

## 模型如何查找构建错误

<a id="m1"></a>

### M1　读取失败日志时，实际页长与请求页长不同

使用真实 MCP 先执行 `cat <临时文件>; exit 1`。文件内容按下式生成，全部为 ASCII。分别读取 `resultRef` 的 stdout 并检查响应文本中是否含唯一标记。

```js
const log = '{"a":"1","b":"2","c":"3"}\n'.repeat(850)
  + 'MISSING-ERROR\n' + 'x'.repeat(50000)
```

| 读取位置 | 返回值 | 找到 MISSING-ERROR |
|---|---|---|
| 命令预览 | 头尾片段、退出码 1、结果引用 | 否 |
| MCP 读取 offset 0，limit 24576 | 正文 21,689 B | 否 |
| MCP 读取 offset 24576，相同 limit | 正文 24,576 B | 否 |
| MCP 读取 offset 21689，相同 limit | 正文 24,576 B | 是 |

直接读同一节点的 `/result/read`，第一页返回 `nextOffset=21689, eof=false, encoding=utf8`。双引号和换行经 JSON 转义后占用响应预算，节点缩短了实际页面。模型若把 limit 当成实际步长，跳过区间 [21689, 24576)，恰好包含偏移 22100 的错误。数据仍可取回。MCP 文本不提供下一页游标，需自行计算实际字节数。

**链路定位。** [`node-agent/result_store.go:515–566`](../node-agent/result_store.go#L515) 计算安全页长，[`control-plane/gateway/tools/files.ts:142–151`](../control-plane/gateway/tools/files.ts#L142) 将位置、编码和结束状态写到 details，[`control-plane/gateway/mcp-protocol.ts:313–343`](../control-plane/gateway/mcp-protocol.ts#L313) 只发送内容块和错误标志。原生会话实测见 B3。另将同一次真实 CLI 工具结果上下文送进安装版 Pi AI 的 `convertResponsesMessages`，产出的 `function_call_output` 同样无 nextOffset。此项只验证本地转换。

**编码对照。** 另一次用 `"中文".repeat(18000)` 作 stdout，读取 12 字节。offset 0 返回“中文中文”，offset 1 从汉字中间开始，MCP 返回 `uK3mlofkuK3mlofk`。节点用 base64 保全字节，但该页没有把编码说明带给 MCP 调用者。不能仅据字面内容判断它是不是原始日志。

<a id="b3"></a>

### B3　原生模型的结果分页与重启对照

复用 [M1 的 JSON 日志](#m1)和相同的两次分页请求，在原生会话中比较持久历史与本地模型 HTTP 端点实际收到的消息。

| 观察位置 | 第一页 | 第二页 |
|---|---|---|
| 主会话历史 `toolResult.details` | `nextOffset=21689, eof=false` | `nextOffset=49152, eof=false` |
| 原生模型 HTTP 工具消息 | 正文 21,689 B，无游标 | 正文 24,576 B，无游标 |

工具消息只有 `role`、`content` 和 `tool_call_id`。回放程序指定的第二页起点为 24,576，跨过了偏移 22,100 处的错误标记。

**重启对照。** 停止 Host，保留同一 Go Brain 服务和存储，再启动 Host。用相同输入及同一操作 ID `q1` 重发，在随后 250 ms 内没有新增模型请求。新操作 `q2` 输入“继续”后，新增一次请求，三条工具消息正文长度与重启前一致，均无 `nextOffset`。这将问题定位到模型可见内容和内部元数据之间的转换，未发现 Host 重启造成二次执行或新增缺页。

**证据。** [`control-plane/gateway/tools/files.ts:142–151`](../control-plane/gateway/tools/files.ts#L142) 将游标放在 details。[`control-plane/brain/history-messages.ts:81–83`](../control-plane/brain/history-messages.ts#L81) 保留工具结果对象，[`control-plane/brain/brain-session.ts:650–660,713–723`](../control-plane/brain/brain-session.ts#L650) 发送上下文。已安装的 `@earendil-works/pi-ai@0.84.2` 在 `dist/api/openai-completions.js:991–1015` 使用内容块生成工具消息。本次没有重启 Go 进程或模拟多副本切换。

<a id="m2"></a>

### M2　同一份日志按路径和按执行结果查询的差别

构造 9,000 行日志，第 4,501 行是唯一的 `ERROR: missing module`，其他行为从 0 开始的 `ok line N`。按换行拼接且无末尾换行。命令退出码 1，预览 10,645 个字符，不含错误。

- **文件路径。** `node_read({node,path,grep:"ERROR"})` 一次返回 165 个字符，含行号与错误。字符数包括当时的临时路径。
- **结果引用。** `node_read({resultRef,grep:"ERROR"})` 收到 JSON-RPC -32602，报缺少 node、path 和额外属性。按 stdout 顺序读三页才见错误，三次共 73,728 个字符。统计不含初次预览或失败请求。

差别发生于两种读取模式。文件模式支持搜索，结果模式只接受引用、区段、偏移和上限，见 [`control-plane/gateway/tools/files.ts:18–44,116–141`](../control-plane/gateway/tools/files.ts#L18)。这个样例刻意把错误放在中间，并非所有任务都需三次读取。字符数也不能换算成固定的模型成本。

<a id="files"></a>

## 文件搜索、编辑与跨节点交付

**复现环境。** 沿用 [`control-plane/gateway/http-contract.integration.ts:83–148`](../control-plane/gateway/http-contract.integration.ts#L83) 的启动方式，从调查时的 Go 源码编译后启动两个进程，分别为开放节点 `open` 和设有 `--root` 的 `sandboxed`。在回环地址启动真实 TS Gateway，通过 MCP `initialize` 和 `tools/call` 调用，对照 Go 的 `/read` 和目标磁盘。以下省略每次调用的临时绝对路径。两个节点均在 macOS arm64 上，未覆盖 Windows 文件系统或跨网链路。

<a id="f1"></a>

### F1　搜索报告“没有匹配”，原文件里有目标文字

在 `repo` 下写入 `main.txt`（ASCII 文本）和 `legacy.txt`（十六进制 `4552524f523a20d6d0cec40a`，即 GBK 的 `ERROR: 中文\n`）。用 `node_read` 对照同一文件。

| 调用 | 实际返回 |
|---|---|
| 默认读取或 `startLine:1` | HTTP 415，提示指定编码或读取原始字节 |
| 单文件搜索 `grep:"中文"` | 成功，`0 matches, 1 file scanned`，Go 原始响应为 `truncated:false` |
| 目录搜索 `grep:"中文"` | 成功，`0 matches, 2 files scanned` |
| 目录搜索 `grep:"ERROR"` | `legacy.txt:1: ERROR: ����` |
| 目录搜索 `grep:"中文",sourceEncoding:"gbk"` | `legacy.txt:1: ERROR: 中文` |

两种节点的目录搜索都复现。仅含三个损坏字节 `f0 9f 92` 的文件也能被 `grep:"�"` 命中。替换字符来自解码，原文件中没有它。普通读取检查解码告警，搜索路径直接使用解码后的内容，单文件检查了 NUL 却没有检查解码告警。见 [`node-agent/fs_read_stream.go:676–682,1302–1339,1626–1665`](../node-agent/fs_read_stream.go#L676)。

另一个漏查条件是权限。将只含 `marker` 的文件权限设为 `000`，同目录保留一个可读文件。非特权进程单独搜索前者得到 HTTP 404 和 `permission denied`，搜索目录却成功返回 `0 matches, 1 file scanned`。恢复到 `0644` 后返回 `1 match, 2 files scanned`。开放节点的目录遍历在打开失败时直接继续，见 [`node-agent/fs_read_stream.go:1492–1505`](../node-agent/fs_read_stream.go#L1492)。两种情况下，模型都无法从“零命中”证明目标内容不存在。

<a id="f2"></a>

### F2　模型请求文件哈希后，无法用该次 MCP 回包发起带哈希校验的修改

创建含 BOM 的 UTF-16LE 文件，正文为 `[开发]\r\nport=8000\r\n[生产]\r\nport=8000\r\n`。原文件 70 字节，解码后的 UTF-8 文本 42 字节。

- Go `/read` 使用 `hash:true,maxBytes:24576`，返回 `sourceEncoding:"utf16le",bom:true` 和完整 SHA-256（前缀 `b45b9458`）。
- MCP `node_read` 使用 `hash:true`，只得到路径、字节数及正文。另用 18 字节脚本分别试默认读、原始读、按行、尾部、文本字节切片，五次都请求了哈希，整个 MCP JSON 回包均不含核实过的摘要。

网关将哈希放在 `details.sha256`，MCP 只传递 `content` 和 `isError`。见 [`control-plane/gateway/tools/files.ts:130,246–247,277–278,350–351`](../control-plane/gateway/tools/files.ts#L130) 和 [`control-plane/gateway/mcp-protocol.ts:314–343`](../control-plane/gateway/mcp-protocol.ts#L314)。仅据返回正文计算摘要也无法复原这个样例的原始字节编码和 BOM。此结论限定于上述 MCP 路径。

**编辑对照。** 从夹具直接取得原始摘要并传给 `node_edit.expectedSha256`。只匹配 `port=8000` 被拒绝，提示两处重复。使用 `[开发]\nport=8000` 得到未匹配，改为实际 CRLF 后成功。逐字节比对确认只有开发端口变为 9000，BOM、编码、换行和生产端口均保留。继续拿旧摘要调用 `node_edit` 和 `node_write` 均返回 409，含预期值及实际值。冲突检查本身有效。

<a id="f3"></a>

### F3　目录传输中途失败时，已有文件可能已经被替换

源目录包含文件 `a`、`b`、`c`，内容分别为各自文件名。目标目录预先放入内容为 `previous` 的文件 `a` 和冲突目录 `b/`。调用 `node_transfer`，从 `open` 传到 `sandboxed`，设置 `recursive:true`。

1. MCP 工具错误显示节点 HTTP 400，正文只有 `target exists and is not a regular file: …/b`。
2. 检查磁盘，目标 `a` 已变成 `a`，`b/` 仍为目录，`c` 尚未创建。失败回执没有列出已经覆盖的文件。
3. 移除夹具中的空目录 `b/` 再调用，得到 `3 files, 3 bytes; 1 skipped`，目标包含三个文件。

每个文件独立提交，成功明细仅在全部循环结束后汇总，异常直接交给 `toolErrorResult`。见 [`control-plane/gateway/tools/transfer.ts:370–424`](../control-plane/gateway/tools/transfer.ts#L370)。只看失败回执，无法判断哪些旧内容已改变。

<a id="f4"></a>

### F4　内容校验通过的可执行文件，到达后不能直接启动

在临时源目录写入 `#!/bin/sh\necho ok\n`，设为 `0755`，传至此前不存在的目标路径。第一次回执为 `Transferred file … (1 file, 18 bytes; 0 skipped)`。源和目标 SHA-256 相同，目标模式为 `0644`，`node_fs stat` 也给出 `-rw-r--r--`。夹具在本机直接启动源脚本成功，直接启动目标得到 `EACCES`，没有经过节点命令白名单。再次传输得到 `Skipped file … (1 file, 18 bytes; 1 skipped)`，目标仍不可执行。

新目标默认使用 `0644`，已有目标沿用目标权限，见 [`node-agent/transfer_upload.go:250–275`](../node-agent/transfer_upload.go#L250)。只含空子目录的源返回 `Transferred directory … (0 files, 0 bytes; 0 skipped)`，目标目录未创建。另一个样例中普通文件复制成功、符号链接未复制、源删除的文件仍留在目标。[`FEATURES.md:30`](../FEATURES.md#L30) 已说明目录元数据、符号链接和空目录的边界。跳过文件的字节也计入回执，不能据此统计本次网络传输量，见 [`control-plane/gateway/transfer.ts:647–670,744`](../control-plane/gateway/transfer.ts#L647)。

<a id="reconnect"></a>

## 用户介入与断线重连

**WEB-1 至 WEB-4 的取证方法。** 将当前 `web/` 的 Vite 生产构建输出到临时目录，在隔离的 Chrome 158 无头浏览器中用 Playwright 操作真实页面。仅允许访问临时回环 HTTP 服务，读取浏览器 DOM、输入框值及发出的请求。SSE 帧由项目的 `buildAgUiStateSnapshot` 和 `createAgUiEventTranslator` 生成。会话历史、队列、HTTP 故障和媒体响应由夹具控制，不连接实际用户服务。下文的操作 ID 只保留前八位。这些实验验证了浏览器端行为，未验证实际模型是否重复执行远程命令。

<a id="web1"></a>

### WEB-1　运行中追加指令后，用户看不出指令是否还在排队

在会话 A 发送历史为「检查日志」、`runtime.isStreaming=true` 的快照。用户在输入框填写「只分析报错，不要重试」，按 Enter。服务端先接收指令，暂不让模型取走它。

| 步骤 | 请求和队列证据 | 页面可见反馈 |
|---|---|---|
| 发送 | `POST /sessions/A/input` 携带 `lane:"steer"`，返回 202，排队 1 条 | 输入框清空，正文仍只有「检查日志」 |
| 关闭 SSE 后自动重连 | 快照索引从 2 变到 3，`queue.steer` 仍有该条 | 没有待处理内容或数量 |
| 点击 Clear queued messages | 请求到达正确会话，夹具返回已清除的文本，排队数降到 0 | 正文与清除前相同，没有清除数量或文本 |

**影响。** 对于「停止后续步骤」之类的指令，用户在模型取走消息之前无法从页面确认它已到达、是否仍在排队，或已被清除。实测确认浏览器正确发送了 steer，不能据此认定模型漏收。

**定位。** [`control-plane/brain/ag-ui.ts:137–159`](../control-plane/brain/ag-ui.ts#L137) 把队列放进快照。[`web/src/ag-ui-state.ts:336–353`](../web/src/ag-ui-state.ts#L336) 重建状态时未保留队列，[`web/src/components/HecatosThread.tsx:280–295`](../web/src/components/HecatosThread.tsx#L280) 的 `items` 和 `steerItems` 都是空数组。[`control-plane/brain/brain-session.ts:473–483`](../control-plane/brain/brain-session.ts#L473) 的清除操作会返回被移除的文本，[`web/src/brain-api.ts:385–387`](../web/src/brain-api.ts#L385) 调用后未返回这些内容。

<a id="web2"></a>

### WEB-2　服务已收件但响应丢失，切换会话后重发同一句会生成新操作 ID

1. 在运行中的 A 发送「把编译结果归档一次」。夹具按 `operationId` 去重，入队后关闭 HTTP 连接，不返回确认。浏览器网络记录中两次相同 ID `fca53a9a` 的请求只对应队列中的一项。
2. 页面提示 `Brain leader is unavailable or recovering`，输入框已空。夹具的健康检查仍为正常，故障仅发生在该 POST 的回执阶段。这个提示不足以判断消息是否送达。
3. 切换到 B 后回到 A。快照含原指令，界面如 WEB-1 未显示排队内容。手动重新输入同一句后，新的 ID 为 `2ad8da62`，夹具队列变为两项。

**对照。** 另一次让输入接口直接返回 503。浏览器展示服务端错误，但输入框仍清空。在原会话立即手动重输相同文本，两次 ID 都是 `702e7968`。切换会话时，A 的未发送草稿也不会出现在 B，回到 A 后草稿为空。

**影响与边界。** 用户可能把已经接收的指令再次提交。这里复现了两个不同请求身份以及夹具中的两条待处理输入，未执行实际归档。生产 Host 按操作 ID 判断先前提交，文本相同不足以识别本次重发。切换会话本身没有自动发送指令。

**定位。** [`web/src/components/HecatosThread.tsx:233–264`](../web/src/components/HecatosThread.tsx#L233) 只在当前挂载的组件内暂存失败操作身份。[`web/src/App.tsx:642–651`](../web/src/App.tsx#L642) 按会话 ID 重新挂载组件。[`control-plane/brain/host.ts:1064–1078`](../control-plane/brain/host.ts#L1064) 先按操作 ID 查找历史，再核对输入。

<a id="h1"></a>

### H1　真实 Host 对照发现同一指令换 ID 后进入模型两次

[WEB-2](#web2) 的浏览器实验捕获了两种操作 ID 序列。单独在临时 CLI 的真实 Host 上重放，使用独立新会话，首条输入为“测试”。首个输入得到确认后，对同一个 `/sessions/:id/input` 追加 `lane:"steer"`、正文“把编译结果归档一次”。每组内部仅改变 operationId。可控模型分两次输出文字，每次间隔 210 ms，以便在完成前送入追加消息。

| 追加请求序列 | HTTP 状态 | 包含首轮在内的模型请求数 | 最后一轮上下文中的追加指令数 |
|---|---|---:|---:|
| A、A | 202、202 | 2 | 1 |
| A、A、B | 202、202、202 | 3 | 2 |

相同 ID 的重试确实只进入一次。切换会话后重发产生新 ID 时，服务会按两条意图处理。这里按两段实测拼接证据，浏览器夹具验证如何生成请求，真实 Host 验证请求如何消费。没有让模型执行归档，也没有观察到切换页面自动发送。另一次在不同会话复用前一组 ID 时收到 409，故正式对照的两组使用独立 ID。

<a id="web3"></a>

### WEB-3　部分回复中断后，重连会抹去失败提示

向真实 AG-UI 翻译器依次传入 `message_end` 和 `agent_end`，前者包含下列消息。关闭 SSE，重新订阅时把同一条已提交消息放进 `snapshot.history.entries`。

```json
{"role":"assistant","content":[{"type":"text","text":"已检查第一项，后续"}],"stopReason":"error","errorMessage":"上游中断"}
```

- 首次收到事件，正文显示「已检查第一项，后续」，输入框上方还有「上游中断」。
- 重连后，正文仍在，「上游中断」消失，历史消息状态被转换为 `complete / stop`。
- 对照组把 `content` 改为空数组，错误改为「模型不可用」。恢复历史仍能看到 `[Error] 模型不可用`。

**影响。** 相同的历史记录，对中断现场的用户和稍后返回的用户传达了不同的执行结果。只有已有部分正文时，历史中的失败标记才被这条逻辑遮蔽。

**定位。** [`control-plane/brain/ag-ui.ts:389–412`](../control-plane/brain/ag-ui.ts#L389) 同时发出提交消息与 `RUN_ERROR`。[`web/src/ag-ui-state.ts:351,555–560`](../web/src/ag-ui-state.ts#L351) 将错误存为临时状态并在快照恢复时清空。该文件第 614–618 行只在正文为空时把错误写入显示文本，第 745 行将所有非流式助手消息标为完成。

<a id="c1"></a>

### C1　单次 CLI 输出在重连后少字或多字，成功码不变

**复现。** 通过 `runHecatosCli` 的 `-p` 模式运行临时单节点 Brain、真实 Host 及 HTTP/SSE 客户端。固定模型依次发“完整”“答案”两个 text_delta，间隔 25 ms，最终消息为“完整答案”。在 fetch 的响应流外加读取包装器，只在第一次订阅的首个 TEXT_MESSAGE_CONTENT 交付后断开。保留服务器正常运行，第二次订阅直接读取真实快照。stdout 和 stderr 分开采集。

| 对照组 | SSE 订阅次数 | stdout，省略结尾换行 | 退出码 | stderr |
|---|---:|---|---:|---|
| 不干预 | 1 | 完整答案 | 0 | 空 |
| 读到正常 EOF | 2 | 完整 | 0 | 空 |
| 读取抛出 broken pipe | 2 | 完整完整答案 | 0 | 空 |
| 模型只送最终 done，无文字增量 | 1 | 空 | 0 | 空 |

每组用户输入与模型调用均各一次。两个断流组重连收到 STATE_SNAPSHOT，重连时回答已完成。最后一行是流适配器边界对照，没有证明常用供应商一定会只返回 done。

正常 EOF 时客户端重新订阅，未发 brain_disconnect，CLI 仍认为已写过本轮文本，跳过完整回复。异常断流会清除该标志，CLI 又把整个终态写到已输出的前缀之后。只发 done 时，RUN_FINISHED 分支不补写终态正文。重定向到文件的脚本仅检查退出码无法发现这些差别。

**定位。** [`control-plane/brain/client.ts:210–250`](../control-plane/brain/client.ts#L210) 的流结束及异常分支，[`control-plane/cli/hecatos-cli.ts:537–607`](../control-plane/cli/hecatos-cli.ts#L537) 的快照、文字写入、断流和结束分支。

<a id="delivery"></a>

## 用户如何确认作业完成与成果交付

<a id="u1"></a>

### U1　命令转后台、结束和文件传输的卡片文字

在 open 上运行 `sleep 1; echo failed >&2; exit 7`，将 waitTimeout 设为 0。MCP 第一次成功返回已接收、running 和 bgId，后续 `node_wait` 返回 isError=true、退出码 7 和 failed。另将与原生后台接收结果同型的 props 输入真实 ToolCard，用 React 静态渲染检查首次挂载即有结果的折叠视图。

| 输入 | 渲染出的可见文字 |
|---|---|
| command 为 sleep 1; exit 7，accepted、backgrounded 为真，status 为 running | `node_exec open $ sleep 1; exit 7 Done` |
| program 为 npm，args 为 ["test"]，成功 | `node_exec open Done` |
| mac 的 /a 传到 win 的 D:/a，成功 | `node_transfer Done` |

卡片按本次工具调用是否有结果和 isError 分支展示。标题只读 node、command、path 和 tasks，展开仍可见其他参数。终态回执另在会话里展示。此处两段实验相互独立，MCP 没有直接驱动 Web。CLI 交互模式显示工具结果首行，能读到转后台提示，单次模式的工具结果仅在 stderr 打印标志和名称。见 [`web/src/components/ToolCard.tsx:134–157,185–213`](../web/src/components/ToolCard.tsx#L134)、[`control-plane/cli/hecatos-cli.ts:376–384,592–599`](../control-plane/cli/hecatos-cli.ts#L376)。

<a id="u2"></a>

### U2　图片、视频和工具返回成功分别证明什么

在临时目录将 12 字节文本 `not an image` 保存为 sample.png。MCP 的 node_image_model 与默认 node_read 都成功返回 image/png 图像块，base64 字符串长度 16。原生 CLI 会话中另用同样内容调用 node_image，模型收到了 `Inline preview shown in the web UI.`，现场没有打开 Web。将 11 字节文本 `not a video` 写到 bad.mp4 后，node_video_model 只返回大小、video/mp4 和仅元数据说明。

[`control-plane/gateway/media.ts:28–39`](../control-plane/gateway/media.ts#L28) 对已知后缀优先采用扩展名，[`control-plane/gateway/tools/media.ts:20–40`](../control-plane/gateway/tools/media.ts#L20) 在浏览器请求之前构造图片回执。实验只证明附件类型和工具回执，未将这些字节发给外部模型。浏览器取图失败的另一条证据见 [WEB-4](#web4)。

<a id="web4"></a>

### WEB-4　工具已成功返回，用户仍可能看不到图片或需要等完整视频下载

使用一组与 `node_image`、`node_video` 成功返回一致的历史记录，分别引用节点 build 的 `/out.png` 和 `/out.mp4`。

- **图片。** 让后续媒体请求返回 404，同一张卡片同时出现 `Done`、`Media preview unavailable: Media fetch failed (404)` 及 `Inline preview shown in the web UI.`。工具结果声称图片已显示，实际浏览器取图发生在工具完成之后，取图失败也不会更新这句回执。
- **视频。** 首次打开会话时只有图片请求。点击加载视频后，浏览器请求未带 Range。夹具声明支持字节范围，先发 500 字节，1.2 秒后再发剩余 500 字节。半途页面显示加载中，DOM 中的 `video` 数量为 0，收完后才变为 1。这里只验证请求与挂载时机，测试字节不包含有效视频，未测试解码和播放。

**定位。** [`control-plane/gateway/tools/media.ts:34,75`](../control-plane/gateway/tools/media.ts#L34) 在工具输出中描述展示结果。[`web/src/components/ToolCard.tsx:77,109,127,222`](../web/src/components/ToolCard.tsx#L77) 分别处理取图、错误、视频挂载和原始输出。[`control-plane/brain/host-leader-proxy.ts:284,312–319`](../control-plane/brain/host-leader-proxy.ts#L284) 支持 Range 转发和流式传输，[`web/src/brain-api.ts:414–431`](../web/src/brain-api.ts#L414) 当前先等待整个 `res.blob()` 再生成播放地址。

### 节点执行的正反对照

下列行为用于区分工具自身的边界和使用者实际遭遇的错误。沿用 F1 的双节点配置，临时受限节点额外允许 echo、pwd、ls 并允许经过白名单检查的 shell。

| 现场任务 | 观察结果 | 结论 |
|---|---|---|
| 检查两台机器 | node_status 返回 2/2，受限机显示 allowlist(3) 和 26 项协议能力，未显示命令名称。执行 uname -a 得到 HTTP 403 | 限制生效，能力列表不足以判断具体命令是否允许 |
| 查询拼错的节点，再关停 open | 未知节点 isError=true，列出可选节点。指定已关停的 open 返回 isError=false、0/1 和 UNREACHABLE。查询全部为 1/2 | 检测完成与设备在线是两个判断 |
| 保持工作目录和环境 | node_session 创建时 MY_TEST=blue。执行 `cd sandbox && export MY_TEST=red; echo $MY_TEST` 得到 red。下次 pwd 在 sandbox，变量值为 blue | cwd 持续有效，子进程临时 export 不覆盖创建时环境 |
| 关闭后继续使用旧 sessionId | node_exec 返回 404 unknown session | 没有悄悄降级到其他工作目录 |
| 分两次给 /bin/cat 送中文 | keepStdin=true、waitTimeout=0。写入“第一条”及换行，node_wait 100 ms 返回仍在运行及 stdout 游标 10。带 EOF 写第二条，携带前一游标仅返回“第二条”，退出码 0。node_bg read 从头返回两行及游标 20 | 等待超时未结束作业，增量读取可续接。这里游标直接出现在文本中，与 M1 不同 |
| 等待不存在的后台任务 | node_wait timeoutMs=0 返回 404 unknown job | 未把不存在的作业当成正常结束 |
| 区分 stderr 和进程退出码 | `exit 7` 无输出，工具报错。向 stderr 输出 failed 后 exit 0，工具成功 | 工具按退出状态判断，不能仅靠正文中的单词判断成败 |

证据入口为 [`control-plane/gateway/tools/operations.ts:339–438`](../control-plane/gateway/tools/operations.ts#L339)、[`control-plane/gateway/execution.ts:934–999`](../control-plane/gateway/execution.ts#L934)、[`control-plane/gateway/mcp-wait-tool.ts:389–455`](../control-plane/gateway/mcp-wait-tool.ts#L389)。

<a id="prompt-review"></a>

## 提示词组织评审

**评审结论。** 主会话对“接到后台回执怎么办”写得具体，对“该不该委派、停止后还要不要等、拿什么证明用户要求已满足”写得较少。子代理的角色、范围和预算相对清楚。差距最明显的地方在主模型做选择之前，以及工具返回之后主模型向用户作结论之前。

本节把默认 system 文本、模型可见的工具定义、当轮消息和工具结果放在一起阅读。下文的取舍判断来自任务对照，未做真实模型行为 A/B 测试，不将模型可能的误判统计为已经发生的故障。

### 主模型第一轮先读到了什么

调用 [assembleHecatosSystemPrompt](../control-plane/hecatos-context.ts#L44)，传入 [DEFAULT_HOST_TOOLS](../control-plane/brain/host-lifecycle.ts#L24)，再按空行拆开。按实际顺序，默认文本共 2,936 个 UTF-8 字节。各段数字不含分隔空行，不代表注意力或计费比例。

| 顺序 | 实际内容 | 字节 | 在什么决策上有用 |
|---|---|---:|---|
| 1–2 | 使用远端工具完成任务、平台标题 | 55 + 41 | 给出工作方式，尚未区分解释与操作 |
| 3 | 纯文本直答、指定节点、运行时核实、Guard、破坏性操作确认、失败处理 | 774 | 六类判断写在同一段，包含首次行动前最重要的授权条件 |
| 4 | 主代理身份、两种 ID、接管核实 | 537 | 从旧会话继续时尤其有用 |
| 5–6 | 过期后台任务、回执响应、等待与唤醒 | 272 + 609 | 说明超时不会终止作业、不能重复启动，两个段落都要求对回执作答 |
| 7 | 多步骤调查和跨机并行优先委派 | 230 | 提供调用次数参考，但没有说明默认子代理能否完成所需操作 |
| 8 | 不可信远端数据及子代理报告 | 404 | 明确远端输出不能授予权限，关键事实需核实 |

将工具分别限定为只含 node_status 或只含 node_read、node_status，两份 system 均为 2,036 字节，仍包含接管和后台结果处理。历史作业可能在工具集合改变后回执，因此不能据此认定整段都该移除。更有区分度的是把“任何会话都可能接到旧结果”和“当前能主动采取哪些动作”分开。

### 五个决策时刻

#### 1．用户说“解释为什么构建失败，贴出的日志够用，不要连机器”

首句要求使用远程工具，下一段又明确纯文本问题直接答。后者足以给出正确路径，但读者先接收到执行倾向，再读到例外。涉及真实机器时，同一段的“运行时核实”也没有说明已有证据何时足够。比如 node_status 可确认平台和在线状态，却不能据此确认某条命令获准执行。首要判断应是用户授权了什么动作、缺什么证据，再决定是否需要访问设备。没有实测到模型因此多调用工具。

#### 2．用户说“查四个连续的构建步骤，定位失败原因”

当前主提示词用超过三次 read/exec 作为适合委派的例子。四次独立读日志与四次依赖上一步输出的命令都符合数量条件，但后者默认委派到 readonly 无法调用 node_exec。父模型可见的 mode 说明写了 readonly 是默认、act 必须指定节点，未列出 readonly 排除命令执行。[实际候选集合](../control-plane/subagents/types.ts#L46)和[执行限制](../control-plane/subagents/gate.ts#L336)明确排除。B2 还显示子代理可能耗尽预算后正常结束。判断委派是否合理，更可靠的依据是子任务能否独立闭合、所需工具是否可用、主模型需要什么证据。不能因为一条只读命令不在该角色的工具集中就默认扩大权限。

#### 3．用户说“停止这次构建，确认它确实停了”

在真实原生会话回放中，分别用 waitTimeout=0 启动两个临时 sleep 作业。系统提到 node_bg action=cancel 用于过时任务。模型可见的 action 枚举列出 kill 和 cancel，未解释回执差异。对第一个调用 cancel，返回“已请求停止……不会发送最终回执”。对第二个调用 kill，返回 watcher 将投递终态，随后模型收到标有 node-bg-result 的事件。两者的区别在选择之后才显现。[原生分支](../control-plane/gateway/execution.ts#L856)印证该现象。用户要确认终态时，这个区别应出现在动作选择处。保留回执也不等于已经确认停止。MCP 的行为单独看，不能照搬原生语义。

#### 4．用户说“把脚本传过去，确保可以运行”

工具描述突出可续传、并行、哈希验证和增量传输。目录逐文件独立提交写在 [promptGuidelines](../control-plane/gateway/tools/transfer.ts#L316) 中，P3 表明该字段没有自动传给原生模型。[F3](#f3) 和 [F4](#f4) 分别证实失败时已有文件可能改变，哈希一致时脚本也可能缺执行位。主提示词要求在接管和引用子代理报告时复核，却没有一个适用于普通任务的收尾判断。这个任务中应区分“内容到达”“权限正确”“已实际验证能运行”。若运行脚本不在授权范围，报告已验证的层次和剩余未知即可。

#### 5．用户说“停止后续操作，只汇总已经完成的部分”，此时旧回执到达

[历史转换](../control-plane/brain/history-messages.ts#L37)把用户指令和远端事件分隔，事件带不可信标记。实测 kill 后收到的确为这类带标签的消息。保留这层来源区分有实际价值。主提示词同时写了“分析结果并继续”和“回执必须追加答复”，对最新用户指令已经缩小任务范围、多个作业几乎同时结束时是否合并答复没有明确说明。应当保留回执作为事实，继续工作的范围仍由最新用户要求决定。该项是文字歧义，未观察到模型违背停止指令。

### 更适合这个项目的信息分工

| 出现位置 | 判断依据 | 对本项目的具体含义 |
|---|---|---|
| 主会话常驻规则 | 每次行动都要遵守 | 先识别用户目标和授权范围，区分可信指令与远端材料，明确何时确认、何时停止，按已验证事实报告结果 |
| 当前会话与任务上下文 | 随角色、工具范围、历史状态变化 | 接管时标出未核实操作，委派前说明当前模式能完成的工作。主提示词里的 orchestratorSessionId 和 nodeJobId 属于概念名，实际继续作业用 node + bgId，继承目录用 node + sessionId |
| 工具描述与参数 | 影响这一次选择且事后难以补救 | 解释 kill 与 cancel 的回执区别、目录逐文件提交、下载落在 Gateway 主机。保留现有图片工具对“给人看”和“给模型看”的清楚区分 |
| 回执与下一轮 | 只有执行后才知道 | 给出当前状态、真实游标和仍需验证的事实。M1 缺失的游标不能靠更长的系统说明补回 |

**保留现有设计的部分。** [子代理提示词](../control-plane/subagents/policy.ts#L319)已经用角色、允许节点、时间与轮次、报告要求组织内容，且不复制主会话的长期作业流程。[等待工具](../control-plane/gateway/tools/session.ts#L15)明确区分等待和取消。[MCP 初始化说明](../control-plane/gateway/mcp-server.ts#L319)按外部客户端能使用的 node_wait 介绍流程。三处都把说明放在特定角色需要的位置。仅将 11 组工具指导全部附加到主提示词，会把这些入口差异也一起带入。

<a id="scope"></a>

## 调查方法与覆盖范围

- **实机。** macOS arm64，Go 1.27.4，Node.js 22.23.2。当前源码编译的临时 Go 进程使用独立状态目录和回环地址。两台节点是同机不同进程。文件内容、权限和最终结果用目标磁盘或 Go 原始响应核对。
- **真实运行时与回放。** 单副本 Go Raft、Host、Gateway、工具执行和客户端均走项目代码。模型由本地 HTTP SSE 端点或可控流提供，故障由测试端注入。能证实进入模型的材料及运行时后果，不能估算真实模型犯错概率。
- **界面。** 浏览器测试使用生产构建和受控服务。另有 React 组件独立渲染、真实 CLI 客户端和 Host 交叉对照。各条记录标明证据来自哪一段。
- **边界。** 没有使用真实账号、用户设备或生产数据。没有做 Windows/Linux 实机对照、多副本换主、真实公网部署或升级卸载。本文记录当前能力与实际结果，未改动产品实现。仓库路径与行号按调查时工作树标注。

| 层次 | 本轮已验证 | 不能由本轮推出 |
|---|---|---|
| brain-service | 单副本真实 Raft 的会话提交、追加输入、压缩、Host 重启 | 多副本换主行为，Go 进程崩溃后的表现 |
| control-plane | 原生模型 HTTP 请求、MCP、工具运行时、子代理、CLI 断流 | 所有供应商和真实模型的自主选择、错误率或 Token 成本 |
| node-agent | 双节点命令、会话、标准输入、搜索、编辑、传输、结果存储和媒体 | 跨平台实机差异、长期负载、升级和卸载 |
| web | Chrome 生产构建、可控服务、组件渲染和发出的请求 | 真实公网时延、长视频解码、所有客户端联动 |
| contracts | 16 个共享样例的清单与形状，Go 生产侧与 TS 消费侧测试 | 字段离开网关后一定进入模型请求，或在界面被展示 |

**实际执行的现有测试。** 下列命令按仓库根目录执行。Go 两条契约测试、TS 契约 10/10、提示词组装 6/6 和 Web 43/43 均通过。专项临时实验与这些现有测试分开执行，未将临时回放程序写入产品或测试套件，未运行全部工程发布门禁。

```sh
(cd node-agent && go test -count=1 -run '^TestContractFixture' .)
(cd control-plane && node --import tsx --test node-gateway.fixtures.test.ts)
(cd control-plane && node --import tsx --test hecatos-context.test.ts)
(cd web && npm test)
```

**复现入口。** 双节点启动参考 [真实 HTTP 集成测试](../control-plane/gateway/http-contract.integration.ts#L83)，Go 二进制参考 [测试编译器](../control-plane/test-helpers/go-binaries.ts)，CLI 流式回放参考 [单次命令测试](../control-plane/cli/hecatos-cli.test.ts#L65)，浏览器快照与事件参考 [AG-UI 翻译器](../control-plane/brain/ag-ui.ts)。所有文件覆盖、权限变更和 EOF 注入均限定于可丢弃的本地夹具。工具输出中的路径、操作 ID 和随机引用已按需简写。
