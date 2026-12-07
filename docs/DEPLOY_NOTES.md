# 部署与接入的隐性决策（README 里没有的部分）

改 `install.sh` / `install.ps1` / `deploy.sh` / `install-bootstrap.sh` 或重跑接入前先读。
安装命令与构建步骤本体见仓库根 `README.md`（快速开始、开发与构建）。

## token 复用（最容易踩）

节点**重跑 install 默认复用已有 token**，只有 `--force` 才轮换。
原因：避免"agent 带新 token、网关还存旧 token"的错位——那种情况下 `/nodes` 会 401。
注册完成后网关会主动 `verified` 校验一次。

## 安装位置与免 sudo

桌面环境（macOS / Linux 桌面）装到 `~/.local/bin` + `systemd --user`，**不需要 sudo**；
只有服务器 / 容器才走 sudo 系统级安装。Windows 用计划任务（ONLOGON），同样无需管理员。

## 进程自愈机制（三平台不同）

| 平台 | 机制 |
|---|---|
| Linux | systemd unit `Restart=on-failure` |
| macOS | launchd `KeepAlive` |
| Windows | `schtasks ONLOGON` **本身不 keep-alive**；靠 `install.ps1` 另建的 `node-agent-watchdog` 计划任务——每 3 分钟 `Get-Process` 检查，挂了拉起 |

> ⚠️ 改 `install.ps1` 时**不要删 watchdog 那段**，删了 Windows 节点重启后就没人拉起来了。

## 欢迎页

可通过 `gateway-bootstrap` 的 `--welcome-file` 参数指定自定义欢迎页 HTML（实时服务在 `/welcome`，桌面节点接入后自动打开；修改该文件无需重新构建）。

## 常驻守护进程

`gateway-bootstrap`：launchd 服务 `com.pi.gateway-bootstrap`，端口 **8888**。
主进程未启动时也能接入新节点（`/i/<邀请码>` 由它服务）。重装：`node-agent/install-bootstrap.sh`。
