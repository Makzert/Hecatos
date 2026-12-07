# 持续集成

根目录 `.github/workflows/ci.yml` 在所有 PR、推送到 `main` / `pi` 分支以及手动触发时运行。初期不按路径过滤，避免 Go、控制平面、Web 前端与契约 fixtures 的跨目录变更漏检。

| 检查名称 | 覆盖范围 |
|---|---|
| Go race and contracts | `node-agent` 下 `go test -race -count=1 ./...`，包含 gateway-bootstrap 与契约回归测试 |
| Brain Raft and recovery | `brain-service` 的 race/vet、真实三副本复制、切主、全体重启、快照和少数派验收 |
| Extensions and contracts | `control-plane` 下 `npm ci`、严格类型检查、全部单元测试（含 CLI / AG-UI / 契约消费者）、真实三副本 + 嵌入式单节点 Raft 集成及 Gateway / MCP ↔ 真实 Go `node-agent` 契约集成（`npm run test:gateway:integration`） |
| Web frontend | `web` 下 `npm ci`、AG-UI 状态机单元测试、`tsc --noEmit` 与 Vite 生产构建 |
| Six-platform build | Linux、macOS、Windows × amd64/arm64 的交叉编译 |
| Windows onboarding | Windows runner 构建 exe 后，执行 Go 测试、PowerShell 安装、下载重试、重跑及注册集成测试 |
| macOS Go race tests (`macos-go-tests`) | macOS runner 上 `node-agent` 的 `go vet ./...` 与 `go test -race -count=1 ./...` |

Go 版本分别读取 `node-agent/go.mod` 和 `brain-service/go.mod`；Node 使用 22.x。依赖缓存按 `go.sum` / `package-lock.json` 定位。GitHub Actions 固定到已核验的 commit SHA，升级时需同步更新版本注释。

## 本地复现

在仓库根目录运行（Go race 测试需要本机 C 编译器）：

```sh
(cd node-agent && go test -race -count=1 ./...)
(cd brain-service && go test -race -count=1 ./... && go vet ./...)
(cd control-plane && npm ci && npm run typecheck && npm test && npm run test:brain:integration && npm run test:gateway:integration)
(cd web && npm ci && npm test && npm run build)
bash node-agent/build-all.sh
```

Windows onboarding 需要 Windows、Go 和 Windows PowerShell；从 `node-agent` 目录运行：

```powershell
go build -o node-agent-windows-amd64.exe .
./gateway-bootstrap/windows_install_integration.ps1
```

该安装测试会创建并清理 node-agent 进程与计划任务，只在专用测试环境或临时 runner 上运行。跨平台编译不能替代目标系统运行测试；本地 macOS/Linux 验证不能证明 Windows 安装测试已通过。
