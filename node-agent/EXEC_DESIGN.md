> **Historical Design Archive**: This document captures the original design notes for structured `argv` commands and cancellable process trees. Current behavior (including `--allowlist`, `--allow-env`, `--root`, `mutation-queue-v1`, Windows `argv` `.bat`/`.cmd` blocking, and PowerShell profiles) is documented in [node-agent/README.md](README.md) and implemented in `exec_cmd.go`, `exec_runtime.go`, `auth.go`, and `shell_*.go`.

# Design — Items 1 & 4: structured commands + cancellable process trees

Scope: ONLY checklist items 1 (structured argv commands) and 4 (cancel/timeout/process-tree).
No changes to workspace/manifest/patch/snapshot/rollback/changeset code.

## Item 1 — structured commands (strict argv)

- `reqBody` gains `Program *string` and `Args *[]string` (`Env` already exists).
- Mode is explicit by field, not a disguised flag:
  - `program` set  → **strict argv** (`exec.Command(program, args...)`). NEVER touches a
    shell. Metacharacters (`;`, `&&`, `|`, redirections, `$VAR`) in program/args are passed
    literally as argv elements — no interpretation.
  - `command` set  → **legacy shell** compat (`/bin/sh -c` unix, `cmd.exe /c` windows) —
    unchanged behaviour, explicitly the shell path.
  - both set / both empty → HTTP 400 with a clear message.
- Allowlist:
  - shell mode: unchanged prefix match on the command string (`allowed`).
  - argv mode: **exact match on the program binary path** (`allowedProgram`). A program is a
    single executable, so prefix semantics do not apply; exact match is safe and clear.
- `env` (map) is honoured in argv mode only: `cmd.Env = append(os.Environ(), "K=V"...)`,
  later entries override. Shell mode keeps current behaviour (sessions own env).
- Applies to `/exec`, `/session/exec` (sessions stay shell-based; argv there just skips the
  cwd meta marker), and `/bg/start`.
- New capability advertised in `/health`: **`exec-argv-v1`**. Gateway checks it before sending
  `program/args`. Legacy shell needs no new capability (it is the existing default).

## Item 4 — cancel / timeout / process-tree

Unified job identity = the existing `commandId`/`commandSessionId` (journal identity) plus an
internal job id. Foreground exec, session-exec, argv, and background all register an in-flight
`job` in one process-local table so cancel/timeout/status are uniform.

### platform tree handle (`processTree`, build-tag split)
- Unix (`!windows`): `cmd.SysProcAttr{Setsid:true}` for BOTH foreground and background
  (foreground currently does NOT setsid — **the bug**: timeout killed only the shell, orphaning
  children). `kill()` = `syscall.Kill(-pid, SIGKILL)` (whole group).
- Windows (`windows`): replace `taskkill /T` with a **Job Object**: `CreateJobObject` +
  `AssignProcessToJobObject` (right after `cmd.Start()`, Win8+ nested jobs) +
  `TerminateJobObject` on kill. No `KILL_ON_JOB_CLOSE` (parity with unix: kill only on
  explicit cancel/timeout/shutdown, not on normal completion, so daemons a command legitimately
  leaves running are not reaped).

### lifecycle
- Foreground `/exec` `/session/exec` argv: run in own group/job; watch `r.Context().Done()`
  (client disconnect) → tree-kill (reason `canceled`); watch timeout timer → tree-kill
  (reason `timed_out`); on normal exit → `completed`. `execResult` gains `Reason`
  (`completed|timed_out|canceled|error`, omitempty) and the existing `exitCode`/`timedOut`.
- Background `/bg/start`: unchanged node_bg API (start/status/kill/list); now also registered in
  the unified table by `bgId` AND `commandId`; timeout + `/bg/kill` + shutdown all tree-kill.
- Agent shutdown (`SIGINT/SIGTERM`): `killAllJobs()` tree-kills every running fg + bg job
  (extends current `killAllBg`).

### new endpoints (non-serialized, like `/bg/status` — they must bypass the per-node lane so a
cancel is not blocked behind the very exec it is cancelling)
- `POST /job/cancel { jobId? | commandId? }` → tree-kill the in-flight job; idempotent
  (duplicate cancel on a finished job returns 200 with the current status, not an error);
  unknown job → 404.
- `POST /job/status { jobId? | commandId? }` → unified status (running/done/canceled/timed_out/error,
  exitCode, pid, reason; for bg also stdout/stderr tail).
- New capability advertised: **`job-cancel-v1`**.

### audit (command-journal) — does NOT bypass existing audit
- Foreground cancel: the in-flight `/exec` handler still owns its journal row (opened at
  `commandJournalBegin`, finished at `commandJournalFinish`). When the tree is killed, that
  handler returns with `Reason=canceled` and finishes the row as **`canceled`** (new distinct
  journal status instead of the old lumped `failed`). Timeout finishes as **`timed_out`**.
- Background: the `/bg/start` HTTP handler opens the journal row (`commandJournalBegin`
  + `markRunning`) but does **NOT** finish it at start-return on a successful launch. The
  background `cmd.Wait` goroutine owns the terminal finish: it calls `cj.finish` with the
  correct status (`succeeded`/`failed`/`timed_out`/`canceled`), exit code, and `timed_out`
  flag once the process exits. Only a *start-time failure* (e.g. the command could not be
  launched) is finished by the start handler wrapper, as `failed` — because in that case no
  wait goroutine was ever started and `job.cjh` was never set, so the wrapper is the sole
  finisher and the no-double-finish invariant holds. This makes a background cancel/timeout
  record as `canceled`/`timed_out` — never `succeeded`. `/job/cancel` and `/bg/kill` are
  operational signals on an already-journaled command, like `/bg/status` — they do not open
  a parallel audit row.
- `journalRequest` hashes the body minus identity fields, so new `Program`/`Args` are covered
  automatically; preview gains an argv branch.

## tests (build-tagged)
- `exec_argv_test.go` (`!windows`): argv passes metacharacters literally; legacy shell still
  interprets them; argv allowlist exact-match; env honoured; mutually-exclusive 400.
- `exec_tree_test.go` (`!windows`): timeout kills the whole tree (orphan check); explicit
  `/job/cancel` kills the whole tree; client-disconnect (ctx cancel) kills the foreground tree;
  duplicate cancel idempotent; unknown job 404.
- `shell_windows_test.go` (`windows`): the Job-Object helper compiles and the API surface is
  exercised via stubs (cannot spawn real processes when cross-compiling); guarantees the
  Windows tree path builds.
- Cross-compile `GOOS=windows GOARCH=amd64/arm64` + linux/darwin to prove all 6 targets build.

## risks needing human review
- Windows Job-Object binding: the assign-after-start race is **closed** via `CREATE_SUSPENDED`
  (`SysProcAttr.CreationFlags |= 0x4`) — `os/exec` *does* expose `CreationFlags`, so this does
  not require re-implementing `CreateProcess`. `setJobDetach` ORs `CREATE_SUSPENDED` onto the
  caller's existing flags (composes, never clobbers); `newProcessTree` creates the Job Object,
  `AssignProcessToJobObject`s the still-suspended child, and only **then** resumes the main
  thread via a `CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD)` + `Thread32First/Next` +
  `OpenThread(THREAD_SUSPEND_RESUME)` + `ResumeThread` pass (os/exec closes the original thread
  handle in `exec_windows`, so it must be re-acquired from the snapshot). On any bind/resume
  failure the still-suspended child is `TerminateProcess`d (`killSuspended`) so it cannot leak
  untracked. This is a **best-effort hardening, not an absolute guarantee**; residual risks that
  still need human verification on real Windows:
  - The resume path finds the suspended thread by `OwnerProcessID` and swallows per-thread
    `OpenThread`/`ResumeThread` errors while scanning; if every thread open/resume fails the
    function returns `nil` and the process could be left suspended. Needs verification against
    a real `cmd.exe` child on Windows.
  - `AssignProcessToJobObject` can fail if the process is already in a non-breakaway job; the
    failure path kills the suspended child and surfaces the error, but the failure mode itself
    should be exercised on a real Windows host.
  - Go's `os/exec` could in a future version stop closing `pi.Thread`, which would make the
    snapshot-based re-acquire redundant (harmless) — or change `CreationFlags` handling, which
    would need revisiting.
- Foreground now runs in its own session/group (`setsid`): signals sent to the agent no longer
  reach the foreground command. Acceptable (cancel/timeout/shutdown handle it explicitly) but a
  behaviour change for anyone relying on Ctrl-C propagation to the foreground child.
