# Windows 节点命令执行策略

改 `node-agent` 的 Windows 执行层（`shell_windows.go` / `exec_cmd.go` / `session.go` / `shell_profile.go`）或在 Windows 节点上跑命令前读这篇。

## 默认执行策略（`pwsh-v1` 优先 + UTF-8 PowerShell 加固）

- **自动 `pwsh` 优先，其次 UTF-8 PowerShell 5.1**：在具备 `text-encoding-v1` 能力的 Windows `open` 模式节点上，`node_exec` 与 `node_bg({ action: "start", command })` 在未显式指定 `shellProfile` 时，若节点具备 `pwsh-v1`（已探测并验证 `pwsh.exe` 可用），网关自动注入 `shellProfile: "pwsh"`，否则回退 `shellProfile: "powershell"`。
- **PowerShell 5.1 加固**：`node-agent` 为 PowerShell 5.1 注入无 BOM UTF-8 编码（`[System.Text.UTF8Encoding]::new($false)`），并将 `[Console]::InputEncoding` / `[Console]::OutputEncoding` 赋值包入 `try { ... } catch {}` 以兼容无控制台服务环境，同时加固原生命令错误处理（屏蔽 `#< CLIXML` 噪音并保持原生子进程真实退出码），无需手拼 `cmd -> powershell` 多层转义，也不会出现 GBK 乱码。
- **直通 `argv` 模式（`exec-argv-v1`）与一次性 `stdin`（`exec-session-stdin-v1`）**：`node_exec` 与 `/bg/start`、`/exec` 均支持 `{ program, args }` 结构化直通模式，完全绕过 shell 引号转义（且**不会**自动注入 `shellProfile`）；同时支持一次性 `stdin`（协议层 `stdinData`，上限 256 KiB，写完自动发送 EOF；如需保持交互管道可配合 `keepStdin: true`）。在 Windows 上执行引号敏感命令或多行 Python/PowerShell/SQL 脚本（如 `{ program: "python", args: ["-"], stdin: "..." }`）时应优先使用 `program + args + stdin`，无需手写 `.ps1` 临时文件。
- **旁路元数据持久会话（`node_session`、`exec-session-stdin-v1`）与反引号/批处理边界**：Windows 节点原生支持 `/session/create`、`/session/exec`、`/session/state`、`/session/close`，并在 `/bg/start` 与 `/exec` 上完整支持 `sessionId`（可组合 `waitTimeout` 自动转后台、`1–600s` `timeout`、`program + args`、`stdin`、单次 `cwd`/`env` 覆盖及 `shellProfile`）：
  - **旁路元数据临时文件（`hecatos-smeta-*.txt`）**：会话命令退出时的 `cwd` 与 `rc` 写入独立临时文件，**零 `stdout` 污染**，不会触发 `/bg/read` 游标回退或 `utf16le` 混编乱码；显式传入的单次 `cwd`/`env` 覆盖不会改写会话持久状态。
  - **PowerShell / `pwsh` 会话**：采用单层包裹（`-EncodedCommand`，超过 28,000 Base64 字符自动落盘 UTF-8-BOM `.ps1` `-File`）+ `try / catch / finally` 旁路写入元数据，并在用户命令后附加 `\r\n\r\n` 安全边界，防止命令末尾反引号（`` ` ``）作为续行符吞掉换行与状态尾声。
  - **双文件 `cmd` 会话（`shellProfile: "cmd"`）**：生成独立 `user.cmd` 与 `wrapper.cmd` 双临时文件，对包装层路径中的 `%` 统一转义为 `%%`（防止 `%0`..`%9` 与 `%VAR%` 批处理展开破坏含 `%` 的合法目录），并通过 `call` 隔离 `exit /b`、为全部尾注语句添加 `@` 前缀（防止用户脚本执行 `echo on` 后泄露内部元数据命令）。
- **显式 `cmd` 回退、`allowlist` 节点与 CWD 劫持防护**：如需传统 `cmd.exe` 语义，可显式传 `shellProfile: "cmd"`；`cmd` profile 强制使用绝对系统路径 `%SystemRoot%\System32\chcp.com`（而非裸 `chcp`），且 `buildCmd()` 在 Windows 上合并调用方环境变量后强制注入 `NoDefaultCurrentDirectoryInExePath=1`（同时列入 `blockedAllowlistEnvKeys`），彻底阻止 `cmd.exe` 优先搜索当前工作目录引发的恶意 `.bat`/`.exe` 二进制劫持。`--allowlist` 默认强制仅允许 `argv` 模式（`program` + `args`），在所有操作系统上均对 shell `command` 模式与 `/session/*`（含带 `sessionId` 的 `/exec`、`/bg/start`）返回 HTTP 403；如需兼容传统 shell 命令或 Unix 会话，必须显式加启动标志 `--allowlist-allow-shell`（且 Windows 节点即使开启 `--allowlist-allow-shell` 也**始终**拒绝会话模式与 `powershell`/`pwsh` profile 注入）。`allowlist` 节点同时默认 fail-closed 拒绝所有调用方 `env`（仅放行 `--allow-env` 显式白名单键并强制 `^[A-Za-z_][A-Za-z0-9_]*$`），并在 Windows 上对 `argv` `.bat`/`.cmd`（含尾部点/空格、NTFS ADS、`LookPath` 及相对 `cwd` 解析）返回 403。
- **输出截断与进度条清理**：网关对 `\r` 覆盖式进度条自动折叠（保留 `\r\n`），终态输出默认返回最多 24 KiB 内联 + 4 KiB 不可变头部预览，超出部分附带 `resultRef` 分页指引，不再只留 4 KiB 尾部。

## 转译层与特殊场景

| 场景 | 做法 |
|---|---|
| 常规 PowerShell 命令 / 中文输出 / 管道 | 直接传给 `node_exec`（自动 `pwsh` 优先，其次加固 UTF-8 PowerShell 5.1） |
| 引号敏感命令或多行诊断脚本（如 Python / Node / SQL） | 使用 `{ program, args, stdin }`（如 `{ program: "python", args: ["-"], stdin: "..." }`），零 shell 转义、免落临时文件 |
| 需跨多步保持目录/环境变量（含长构建、自动转后台） | `node_session(start)` 后在 `node_exec` 传 `sessionId`（支持 `program + args`、`stdin`、`shellProfile: "cmd" \| "powershell" \| "pwsh"` 与 `waitTimeout`） |
| 需运行传统批处理或 `cmd` 内建语法 | 传 `shellProfile: "cmd"`，底层走 `cmd /d /s /c`（会话模式走双文件 `wrapper.cmd` + `user.cmd`）+ 绝对路径 `%SystemRoot%\System32\chcp.com` 与 `NoDefaultCurrentDirectoryInExePath=1` |
| 显式指定源编码（如遗留 GBK 工具） | 传 `sourceEncoding: "gbk"`（需节点具备 `text-encoding-v1`） |

## 常见 PowerShell 注意事项

- PowerShell 5.1 的字符串内转义引号是反引号 `` `" ``，**不是** `\"`；引号复杂或多行内联代码时直接改用 `{ program, args, stdin }`。
- 命令末尾含反引号 `` ` `` 时，一次性脚本与持久会话均已内置双换行隔离保护。
- `Add-Type` 内联 C# 代码时显式加 `using System;`，避免 `IntPtr` 等类型编译报错。
- Windows 文件原子替换内置 `ERROR_SHARING_VIOLATION` 指数退避重试，降低杀毒软件或索引器短时占用导致的失败率。
