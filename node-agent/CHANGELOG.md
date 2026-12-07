# 更新记录

## 未发布 — 2026-09-09 第一轮职责拆分

- 基于 `17a3f44`；修改前确认本地 `main` 与 `origin/pi` 一致。保持 Node Runtime `0.4.0`，不改变版本、协议或存储格式。
- 将原 `main.go` 的 HTTP 契约、鉴权、路由、执行、节点健康/升级、文件、会话、后台任务和兼容传输迁至同包职责文件；函数体与请求字段顺序不变。
- TS 抽出 `gateway/node-client.ts`，保留网关原导出；watcher、序列管理、工具参数及接入流程不变。
- 增加 HTTP 路由/请求校验和节点客户端回归测试；保留已有契约 fixture。
- 增加根目录 [架构说明](../ARCHITECTURE.md) 与 [功能清单](../FEATURES.md)，区分默认功能、可选扩展、既有安全限制。
- 不包含新权限策略、目录沙箱、分块内容校验改造或远端部署。

## 未发布 — onboarding 鉴权收口

- 匿名 `/install`、`/install.ps1` 统一返回 HTTP `410 Gone`；旧的 `curl -f ... | bash` 不再承诺显示迁移正文或返回非零管道状态。
- 新安装必须使用 `/node-onboard invite` 生成的 `/i/<邀请码>`（Windows 为 `/i/<邀请码>.ps1`）命令，安装脚本自动携带邀请码完成资源下载和注册。
- 新增 `windows-latest` PowerShell 集成 CI，覆盖 Header/body 邀请码、下载重试和失败后重新执行。

## 2026-08-15 — `0.4.0-bfe3948`

基于主线提交 `bfe3948`（merge: include Windows and TypeScript verification fixes）。SemVer minor 升级：本次合入多项兼容能力，属 backward-compatible 的 minor release。

### 功能

- 增加结构化 `program + args` 执行模式，避免 shell 拼接风险。
- 统一前台/后台 job 生命周期、取消、超时、退出码和进程树回收。
- Windows 使用 Job Object 加固进程树管理。
- 增加 command journal、`commandId`/`requestHash` 幂等回放与崩溃后 reconcile。
- 增加 retry 分级：read-only、idempotent-mutation、unknown-after-crash。
- 增加 upload/transfer resume、range 状态与 reconcile，避免重复副作用。
- 修复后台任务 retention、kill 竞态和 journal finish 顺序。
- 整合 transfer-v2、atomic write、ACL/xattr/ADS 及跨平台 capability negotiation。
- 同步 Gateway 的 capability、jobId、reason 和 retry 字段契约。

### 修复

- 修复 Windows（shell/ACL/exec_tree）与 TypeScript（pi-extension / gateway）校验问题。
- 修复 `node_read`/`node_image` 工具与跨平台测试期望。

### 验证

- `gofmt -l`、`go vet ./...`、`go test -count=1 ./...`、`go test -race -count=1 ./...` 通过。
- Linux/Windows amd64/arm64 交叉构建通过（`build-all.sh`）。
- `build-all.sh` / `deploy.sh` 版本输出为 `0.4.0-<short hash>`。

> 注：`gateway-bootstrap` 仍保持其独立的 `0.1.0` 版本，不受 node-agent 版本提升影响。

---

## 2026-08-15 — `0.3.0-ce51219`

同日早于 `0.4.0-bfe3948` 的过渡构建（主线提交 `ce512199a21a9206ca4382f04a4638969f03d27b`），功能集与其上方的 `0.4.0-bfe3948` 条目一致，明细不再重复列出。
