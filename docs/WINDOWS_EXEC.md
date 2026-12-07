# Windows 节点命令执行策略

改 `node-agent` 的 Windows 执行层（`shell_windows.go` / `exec_cmd.go` / `session.go` / `shell_profile.go`）或在 Windows 节点上跑命令前读这篇。

## 默认执行策略（`pwsh-v1` 优先 + UTF-8 PowerShell 加固）

- **自动 `pwsh` 优先，其次 UTF-8 PowerShell 5.1**：在具备 `text-encoding-v1` 能力的 Windows `open` 模式节点上，`node_exec` 与 `node_bg({ action: "start", command })` 在未显式指定 `shellProfile` 时，若节点具备 `pwsh-v1`（已探测并验证 `pwsh.exe` 可用），网关自动注入 `shellProfile: "pwsh"`，否则回退 `shellProfile: "powershell"`。
- **PowerShell 5.1 加固**：`node-agent` 为 PowerShell 5.1 注入无 BOM UTF-8 编码（`[System.Text.UTF8Encoding]::new($false)`），并将 `[Console]::InputEncoding` / `[Console]::OutputEncoding` 赋值包入 `try { ... } catch {}` 以兼容无控制台服务环境，同时加固原生命令错误处理（屏蔽 `#< CLIXML` 噪音并保持原生子进程真实退出码），无需手拼 `cmd -> powershell` 多层转义，也不会出现 GBK 乱码。
- **直通 `argv` 模式（`exec-argv-v1`）**：`node_exec` 与 `node_bg({ action: "start" })` 均支持 `{ program, args }` 结构化直通模式，完全绕过 shell 引号转义（且**不会**自动注入 `shellProfile`）；在 PowerShell 5.1 上执行引号敏感命令（如 `python -c ...`）时应优先使用 `program + args`。
- **单层包裹持久会话（`node_session`）与末尾反引号边界**：Windows 节点原生支持 `/session/create`、`/session/exec`、`/session/state`、`/session/close`（基于 PowerShell 持久化 `cwd` 与 `env`），统一采用**单层**脚本 preamble/epilogue 包裹（避免双重包裹导致超 100 KB 截断丢退出码）；一次性脚本与持久会话脚本均在用户命令后附加 `\r\n\r\n` 安全边界，防止命令末尾反引号（`` ` ``）作为续行符吞掉换行与状态尾声。
- **显式 `cmd` 回退、`allowlist` 节点与 CWD 劫持防护**：如需传统 `cmd.exe` 语义，可显式传 `shellProfile: "cmd"`；`cmd` profile 强制使用绝对系统路径 `%SystemRoot%\System32\chcp.com`（而非裸 `chcp`），且 `buildCmd()` 在 Windows 上合并调用方环境变量后强制注入 `NoDefaultCurrentDirectoryInExePath=1`（同时列入 `blockedAllowlistEnvKeys`），彻底阻止 `cmd.exe` 优先搜索当前工作目录引发的恶意 `.bat`/`.exe` 二进制劫持。`--allowlist` 默认强制仅允许 `argv` 模式（`program` + `args`），在所有操作系统上均对 shell `command` 模式与 `/session/*` 返回 HTTP 403；如需兼容传统 shell 命令或 Unix `/session/*`，必须显式加启动标志 `--allowlist-allow-shell`（且 Windows 节点即使开启 `--allowlist-allow-shell` 也**始终**对 `/session/create` 与 `/session/exec` 返回 403，并拒绝 `powershell`/`pwsh` profile 注入）。`allowlist` 节点同时默认 fail-closed 拒绝所有调用方 `env`（仅放行 `--allow-env` 显式白名单键并强制 `^[A-Za-z_][A-Za-z0-9_]*$`），并在 Windows 上对 `argv` `.bat`/`.cmd`（含尾部点/空格、NTFS ADS、`LookPath` 及相对 `cwd` 解析）返回 403。
- **输出截断与进度条清理**：网关对 `\r` 覆盖式进度条自动折叠（保留 `\r\n`），终态输出默认返回最多 24 KiB 内联 + 4 KiB 不可变头部预览，超出部分附带 `resultRef` 分页指引，不再只留 4 KiB 尾部。

## 转译层与特殊场景

| 场景 | 做法 |
|---|---|
| 常规 PowerShell 命令 / 中文输出 / 管道 | 直接传给 `node_exec` 或 `node_bg(start)`（自动 `pwsh` 优先，其次加固 UTF-8 PowerShell 5.1） |
| 引号敏感的单行命令（如 `python -c`、`git commit -m`） | 使用 `{ program, args }`（需 `exec-argv-v1`），完全绕过 shell 转义 |
| 需运行传统批处理或 `cmd` 内建语法 | 传 `shellProfile: "cmd"`，底层走 `cmd /d /s /c` + 绝对路径 `%SystemRoot%\System32\chcp.com` 与 `NoDefaultCurrentDirectoryInExePath=1` |
| 复杂多行脚本 | 使用 `node_write` 落盘 `.ps1` / `.py` 后执行，或使用 `program + args` |
| 显式指定源编码（如遗留 GBK 工具） | 传 `sourceEncoding: "gbk"`（需节点具备 `text-encoding-v1`） |

## 常见 PowerShell 注意事项

- PowerShell 5.1 的字符串内转义引号是反引号 `` `" ``，**不是** `\"`；引号复杂时直接改用 `{ program, args }`。
- 命令末尾含反引号 `` ` `` 时，持久会话已内置换行隔离保护，但普通多行脚本仍建议写文件执行。
- `Add-Type` 内联 C# 代码时显式加 `using System;`，避免 `IntPtr` 等类型编译报错。
- Windows 文件原子替换内置 `ERROR_SHARING_VIOLATION` 指数退避重试，降低杀毒软件或索引器短时占用导致的失败率。
