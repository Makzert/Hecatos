# contracts — 两端互认契约 fixture

本目录固化 **Node Runtime（`node-agent`，Go）** 与 **控制平面 Gateway（`control-plane/node-gateway.ts`，TypeScript）** 之间跨进程边界的响应契约。每一份 fixture 是一个 HTTP 端点响应体的确定性快照：Go 侧探针用真实构造函数现场生成同样形状与之比对，TS 侧测试把快照喂给真实消费函数（投影/渲染/门禁）断言行为。

## 目录结构

```text
contracts/
├── ssrf-vectors.json              # 双端共享 /register URL 与 SSRF/IMDS/Tailscale 安全分类向量
├── onboarding-vectors.json        # 双端共享引导接入契约（HMAC 签名、Host 头校验、二进制白名单、模板占位符与 HTTP 路由状态码）
└── fixtures/
    ├── index.json                     # 案例清单（cases ↔ 磁盘文件双向一致，测试强制）
    ├── health/                        # /health 能力协商（linux 全量 / windows ADS）
    ├── command-status/                # /command/status 记录（succeeded at-most-once / unknown after crash）
    ├── command-head/                  # /command/head 流头（被在途 upload 阻塞时的 blockedBy 记录）
    ├── journal-conflict/              # 409 request_hash_mismatch 冲突体
    ├── journal-observe/               # 409 command_observation_required 仅观察在途命令
    ├── journal-replay/                # 幂等重放 200（replayed:true）
    ├── file-publication/              # 500 file_publication_unknown 发布持久性未知
    ├── transfer-resume/               # /transfer/upload/start 断点续传（resumed:true + ranges）
    ├── transfer-upload-status/        # /transfer/upload/status 中途快照（ranges 去重回传）
    ├── upload-reconcile/              # 409 in_flight_session_lost 对账体
    ├── bg-status/                     # /bg/status 终态 + 截断尾部
    └── mutation-queue/                # 独占变更队列错误契约（busy-409 / draining-409 / queue-full-429）
```

## fixture 文件格式

顶层键：

| 键 | 必填 | 说明 |
|---|---|---|
| `meta` | 是 | `schemaVersion`（恒 1）、`kind`、`endpoint`、`httpStatus`、`id`（与 index 一致）、`description`、`producer`（恒 `"go"`）、`consumers[]`、`generatedFrom{file,symbol,commit}`、`volatileNote` |
| `request` | 否 | 触发该响应的请求体示意（说明性，不做机器断言） |
| `expectedParsedKeys` | 是 | dot-path → 规则 的薄断言表（见下） |
| `assert` | 否 | `goProbe`：Go 具名探针名；`tsAssert`：TS 消费断言的文字说明 |
| `payload` | 是 | 生产者真实形状，确定性定值 |

### expectedParsedKeys（dot-path DSL）

- 路径：`.` 分隔；数组下标用数字段（`payload.ranges.0.end`）。
- 规则两类：
  - 类型词：`string` `number` `integer` `boolean` `array` `object` `null` `exists`（`integer` = number 且为整数；`exists` = 键存在即可）；
  - 字面量：`=＜JSON 字面量＞`，如 `="succeeded"`、`=0`、`=true`。
- Go（`node-agent/contract_fixtures_test.go` 的 `checkDotPath`）与 TS（`control-plane/node-gateway.fixtures.test.ts` 的 walker）为同构实现。

## producer = go，单向权威

**`payload` 的形状由 Go 构造函数单向权威生成**，TS 只消费、不反向定义。下表列出当前实现位置（`meta.generatedFrom` 保留历史生成提交与路径）：

| fixture | 当前实现 |
|---|---|
| `health/*` | `node-agent/node_lifecycle.go` → `handleHealth` |
| `command-status/*` | `node-agent/journal_queries.go` → `journalCommandMap` |
| `command-head/*` | `node-agent/journal_queries.go` → `head` |
| `journal-conflict/*` | `node-agent/journal_queries.go` → `journalConflictPayload` |
| `journal-observe/*` | `node-agent/journal_http.go` → `resumePayload` |
| `journal-replay/*` | `node-agent/journal_http.go` → `replayPayload` |
| `file-publication/*` | `node-agent/fs_handlers.go` / `atomic_write.go` |
| `transfer-resume/*` | `node-agent/journal_http.go` → `resumeTransferUploadPayload` |
| `transfer-upload-status/*` | `node-agent/transfer_upload.go` → `handleTransferUploadStatus` |
| `upload-reconcile/*` | `node-agent/journal_http.go` → `resumeUploadReconcile` |
| `bg-status/*` | `node-agent/background.go` → `handleBgStatus` |
| `mutation-queue/busy-409.json` | `node-agent/mutation_queue.go` → `(*mutationQueue).busyErrorLocked` |
| `mutation-queue/draining-409.json` | `node-agent/mutation_queue.go` → `(*mutationQueue).drainingErrorLocked` |
| `mutation-queue/queue-full-429.json` | `node-agent/mutation_queue.go` → `(*mutationQueue).busyErrorLocked` |

Go 探针**只调用真实构造函数，禁止手抄形状**。普通 `go test` 只读盘比对，不自动改写 fixture。

## 再生命令（手工流程）

当 producer 契约有意变更时，需手工再生成对应 fixture：

1. `git rev-parse --short HEAD` 取当前短哈希，更新 `meta.generatedFrom.commit`。
2. 用 `meta.generatedFrom.symbol` 指向的构造函数重新生成 payload。
3. 把易变字段（`hostname`/`exe`/`uptime`/时间戳/真实哈希等）替换为确定性占位，并在 `meta.volatileNote` 说明，同时同步 `expectedParsedKeys`。
4. 运行双端门禁通过后随契约变更同 commit 提交。

## 运行门禁

```sh
# Go 侧（清单一致 + dot-path + 具名探针）
cd node-agent && go test -count=1 -run 'TestContractFixture' ./...

# TS 侧（清单一致 + dot-path walker + 消费函数注入测试）
cd control-plane && npm test
```
