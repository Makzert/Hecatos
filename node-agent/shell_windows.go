//go:build windows

package main

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// newShellCmd runs `command` through cmd.exe /d /s /c — the unified translation
// layer for Windows exec.
//
// Why: exec.Command("cmd.exe", "/c", command) lets Go escape args with the
// CommandLineToArgvW rules, but cmd.exe parses its own command line with the
// legacy quote-stripping rules — the two disagree, which mangled inner quotes:
// findstr "x" errored, start "" "url" failed, and powershell $vars were eaten.
//
// Fix: assemble the full command line manually (SysProcAttr.CmdLine bypasses
// Go's escaping). cmd /S strips exactly ONE outer quote pair; everything inside
// (quotes, $, &, |, ...) is passed through to the child byte-for-byte.
func newShellCmd(command, cwd string, profiles ...string) *exec.Cmd {
	profile := ""
	if len(profiles) > 0 {
		profile = profiles[0]
	}
	if profile == "powershell" || profile == "pwsh" {
		program := "powershell.exe"
		if profile == "pwsh" {
			program = "pwsh.exe"
		}
		cmd := exec.Command(program, powershellUTF8Arguments(command)...)
		cmd.Dir = cwd
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		return cmd
	}
	cmd := exec.Command("cmd.exe")
	if cwd != "" {
		cmd.Dir = cwd
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CmdLine: windowsCmdLine(command, profile, os.Getenv("SystemRoot")),
	}
	if profile == "cmd" {
		cmd.SysProcAttr.CreationFlags |= createNewConsoleFlag
		cmd.SysProcAttr.HideWindow = true
	}
	return cmd
}

// newRawShellCmd executes a pre-wrapped shell script (such as a Windows
// PowerShell session script that already contains powershellPreamble and
// powershellExitCodeExpr) without adding a second preamble/epilogue layer.
func newRawShellCmd(script, cwd, profile string) *exec.Cmd {
	if profile == "powershell" || profile == "pwsh" {
		program := "powershell.exe"
		if profile == "pwsh" {
			program = "pwsh.exe"
		}
		cmd := exec.Command(program, powershellRawUTF8Arguments(script)...)
		cmd.Dir = cwd
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		return cmd
	}
	return newShellCmd(script, cwd, profile)
}

func newRawScriptFileCmd(scriptPath, cwd, profile string) *exec.Cmd {
	if profile == "powershell" || profile == "pwsh" {
		program := "powershell.exe"
		if profile == "pwsh" {
			program = "pwsh.exe"
		}
		cmd := exec.Command(program, "-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-ExecutionPolicy", "Bypass", "-File", scriptPath)
		cmd.Dir = cwd
		cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
		return cmd
	}
	cmd := exec.Command("cmd.exe")
	if cwd != "" {
		cmd.Dir = cwd
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CmdLine:       `cmd.exe /d /c "` + scriptPath + `"`,
		CreationFlags: createNewConsoleFlag,
		HideWindow:    true,
	}
	return cmd
}

// createNewConsoleFlag is CREATE_NEW_CONSOLE (0x00000010), used by the cmd
// UTF-8 profile so chcp 65001 modifies only a private hidden console.
const createNewConsoleFlag = 0x00000010

// createSuspendedFlag is CREATE_SUSPENDED (0x4). The child process is created
// with its main thread suspended so we can bind it to a Job Object BEFORE it
// runs a single instruction — closing the assign-after-start race where a
// fast-spawning child could escape the job between Start and Assign. os/exec on
// Windows does expose CreationFlags (syscall.SysProcAttr.CreationFlags), so this
// does NOT require re-implementing CreateProcess.
const createSuspendedFlag = 0x00000004

// createNoWindowFlag is CREATE_NO_WINDOW (0x08000000), kept for parity with the
// self-delete/update helpers below (no console window flashes).
const createNoWindowFlag = 0x08000000

// setJobDetach flags the command so newProcessTree can bind a Job Object to the
// process before it runs. Unlike unix (which setsid's here), on Windows the
// actual binding happens in newProcessTree via CREATE_SUSPENDED + resume: the
// job must exist and be assigned before the main thread is resumed, so the
// child cannot spawn a grandchild outside the job in the gap after Start.
//
// We OR CREATE_SUSPENDED onto whatever CreationFlags the caller already set
// (cmd.exe shell mode sets none; argv mode sets none). newProcessTree resumes
// the thread once assignment succeeds, and on any failure kills the suspended
// process so it never runs untracked.
func setJobDetach(cmd *exec.Cmd) {
	if cmd.SysProcAttr == nil {
		cmd.SysProcAttr = &syscall.SysProcAttr{}
	}
	cmd.SysProcAttr.CreationFlags |= createSuspendedFlag
}

func setHiddenProbeAttrs(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: createNoWindowFlag,
		HideWindow:    true,
	}
}

// processTree tracks a started command via a Windows Job Object so the whole
// tree can be killed wholesale. With CREATE_SUSPENDED, the job is created and
// the process assigned to it BEFORE the main thread is resumed, so there is no
// window in which a descendant can escape the job. TerminateJobObject then reaps
// the entire tracked tree on timeout/cancel/shutdown.
//
// Why a Job Object and not taskkill /T: taskkill enumerates children at call
// time and can miss fast-spawning grandchildren. A Job Object tracks the
// process tree by construction, so TerminateJobObject kills every descendant.
//
// close (on normal completion) closes the job handle without terminating; the
// tracked processes keep running (parity with unix close). We deliberately do
// NOT set JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: the close-on-last-handle would
// reap legitimate daemons a command leaves behind, and unix close does not kill
// either — kill is explicit only.
type processTree struct {
	mu  sync.Mutex
	job windows.Handle
}

// newProcessTree binds the just-started (CREATE_SUSPENDED) command to a fresh
// Job Object, then resumes the process's main thread so it actually runs. The
// resume happens ONLY after assignment succeeds, so the child cannot spawn a
// grandchild that escapes the job — this is the fix for the assign-after-start
// race. On any failure we TerminateProcess the still-suspended child (it has
// not run yet) so it cannot leak as an untracked process.
func newProcessTree(cmd *exec.Cmd) (*processTree, error) {
	if cmd.Process == nil {
		return nil, fmt.Errorf("process not started")
	}

	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, fmt.Errorf("create job object: %w", err)
	}

	// Open the process with the rights AssignProcessToJobObject needs
	// (PROCESS_SET_QUOTA | PROCESS_TERMINATE). PROCESS_TERMINATE is also what we
	// use to kill the suspended child on a bind failure.
	const jobAssignRights = windows.PROCESS_SET_QUOTA | windows.PROCESS_TERMINATE
	hProc, err := windows.OpenProcess(jobAssignRights, false, uint32(cmd.Process.Pid))
	if err != nil {
		_ = windows.CloseHandle(job)
		killSuspended(cmd)
		return nil, fmt.Errorf("open process for job assignment: %w", err)
	}
	defer windows.CloseHandle(hProc)

	if err := windows.AssignProcessToJobObject(job, hProc); err != nil {
		_ = windows.CloseHandle(job)
		killSuspended(cmd)
		return nil, fmt.Errorf("assign process to job object: %w", err)
	}

	// Assignment succeeded and the child is still suspended: now resume its main
	// thread so it actually starts executing. This is the moment the job begins
	// tracking the process tree, and from here on any descendant is in the job.
	if err := resumeMainThread(cmd); err != nil {
		// Resume failed: the process cannot run, and it is still assigned to the
		// (now tracked) job. Terminate the job to reap the dead-suspended
		// process and close the handle.
		_ = windows.TerminateJobObject(job, 1)
		_ = windows.CloseHandle(job)
		// cmd.Wait() will observe the termination; let the caller's defer handle Wait.
		return nil, fmt.Errorf("resume main thread: %w", err)
	}

	return &processTree{job: job}, nil
}

// resumeMainThread resumes the CREATE_SUSPENDED child's main thread. Go's
// os/exec creates the child suspended but immediately closes the thread handle
// it got from CreateProcess (syscall.exec_windows.go defers
// CloseHandle(pi.Thread)), so by the time we get here that handle is gone. We
// re-acquire it by snapshotting the process's threads (CreateToolhelp32Snapshot
// + Thread32First/Next), opening the one whose OwnerProcessID matches, resuming
// it, and closing it. If the process was not started suspended (older code path
// or a future os/exec change) the snapshot simply finds nothing to resume and
// we return nil — the process is already running.
func resumeMainThread(cmd *exec.Cmd) error {
	pid := uint32(cmd.Process.Pid)
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPTHREAD, 0)
	if err != nil {
		return err
	}
	defer windows.CloseHandle(snap)

	var entry windows.ThreadEntry32
	entry.Size = uint32(unsafe.Sizeof(entry))
	if err := windows.Thread32First(snap, &entry); err != nil {
		return fmt.Errorf("enumerate suspended process threads: %w", err)
	}
	sawRunning := false
	hadErr := false
	for {
		if entry.OwnerProcessID == pid {
			thread, err := windows.OpenThread(windows.THREAD_SUSPEND_RESUME, false, entry.ThreadID)
			if err != nil {
				hadErr = true
				if err := windows.Thread32Next(snap, &entry); err != nil {
					break
				}
				continue
			}
			prev, err := windows.ResumeThread(thread)
			_ = windows.CloseHandle(thread)
			if err != nil {
				hadErr = true
				if err := windows.Thread32Next(snap, &entry); err != nil {
					break
				}
				continue
			}
			// prev > 0 means this thread was actually suspended (our CREATE_SUSPENDED
			// main thread) and has now been resumed. If prev == 0 (e.g. an EDR-injected
			// helper thread that was already running), keep scanning for the main thread.
			if prev > 0 {
				return nil
			}
			sawRunning = true
		}
		if err := windows.Thread32Next(snap, &entry); err != nil {
			break
		}
	}
	if sawRunning && !hadErr {
		return nil
	}
	return fmt.Errorf("no suspended thread resumed for process %d", pid)
}

// killSuspended terminates a process that is still in the suspended (pre-resume)
// state after a job-bind failure, so it cannot run untracked. It is best-effort:
// the process may already be terminating via cmd.Process.Kill elsewhere.
func killSuspended(cmd *exec.Cmd) {
	if cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}

// kill terminates the entire tracked process tree. Idempotent.
func (t *processTree) kill() {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.job == 0 {
		return
	}
	_ = windows.TerminateJobObject(t.job, 1)
}

// close releases the job handle without terminating anything. Descendants a
// command legitimately leaves running survive (parity with unix close). Called
// on normal completion.
func (t *processTree) close() {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.job == 0 {
		return
	}
	_ = windows.CloseHandle(t.job)
	t.job = 0
}

func buildSelfDeleteCmd(exe string) *exec.Cmd {
	if exe == "" || strings.ContainsRune(exe, '\x00') {
		return nil
	}
	cmd := exec.Command(
		"powershell.exe",
		"-NoProfile",
		"-NonInteractive",
		"-WindowStyle", "Hidden",
		"-Command", "Start-Sleep -Seconds 2; Remove-Item -LiteralPath $env:HECATOS_SELF_DELETE -Force -ErrorAction SilentlyContinue",
	)
	cmd.Env = append(os.Environ(), "HECATOS_SELF_DELETE="+exe)
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNoWindowFlag} // CREATE_NO_WINDOW
	return cmd
}

// scheduleSelfDelete schedules deletion of a running exe a few seconds later
// (Windows locks running executables). Passes exe via environment variable +
// -LiteralPath so special characters cannot inject shell commands or be expanded.
func scheduleSelfDelete(exe string) {
	if cmd := buildSelfDeleteCmd(exe); cmd != nil {
		_ = cmd.Start()
	}
}

type windowsUpdatePayload struct {
	PID     int    `json:"pid"`
	Self    string `json:"self"`
	Tmp     string `json:"tmp"`
	ArgLine string `json:"argLine"`
}

func buildWindowsUpdateArgLine(argv []string) string {
	if len(argv) == 0 {
		return ""
	}
	escaped := make([]string, 0, len(argv))
	for _, a := range argv {
		escaped = append(escaped, syscall.EscapeArg(a))
	}
	return strings.Join(escaped, " ")
}

func buildWindowsUpdateScript() string {
	var sb strings.Builder
	// Write UTF-8 BOM + pure ASCII script body and receive $argsFile via
	// UTF-16 Win32 CLI argument so PowerShell 5.1 preserves non-ASCII paths
	// on any system ANSI code page.
	sb.WriteString("\xef\xbb\xbf")
	sb.WriteString("param([Parameter(Mandatory=$true)][string]$argsFile)\r\n")
	sb.WriteString("$ErrorActionPreference = 'Stop'\r\n")
	sb.WriteString("try {\r\n")
	sb.WriteString("  $cfg = Get-Content -Raw -LiteralPath $argsFile -Encoding UTF8 | ConvertFrom-Json\r\n")
	sb.WriteString("  $oldPid = [int]$cfg.pid\r\n")
	sb.WriteString("  $selfPath = [string]$cfg.self\r\n")
	sb.WriteString("  $tmpPath = [string]$cfg.tmp\r\n")
	sb.WriteString("  $argLine = [string]$cfg.argLine\r\n")
	sb.WriteString("  $bakPath = $selfPath + '.bak'\r\n")
	sb.WriteString("  if ($oldPid -gt 0) {\r\n")
	sb.WriteString("    Wait-Process -Id $oldPid -Timeout 10 -ErrorAction SilentlyContinue\r\n")
	sb.WriteString("    if (Get-Process -Id $oldPid -ErrorAction SilentlyContinue) {\r\n")
	sb.WriteString("      Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue\r\n")
	sb.WriteString("      Wait-Process -Id $oldPid -Timeout 5 -ErrorAction SilentlyContinue\r\n")
	sb.WriteString("    }\r\n")
	sb.WriteString("  }\r\n")
	sb.WriteString("  for ($i = 0; $i -lt 10; $i++) {\r\n")
	sb.WriteString("    try {\r\n")
	sb.WriteString("      Copy-Item -LiteralPath $selfPath -Destination $bakPath -Force\r\n")
	sb.WriteString("      break\r\n")
	sb.WriteString("    } catch {\r\n")
	sb.WriteString("      Start-Sleep -Milliseconds 200\r\n")
	sb.WriteString("    }\r\n")
	sb.WriteString("  }\r\n")
	sb.WriteString("  $moved = $false\r\n")
	sb.WriteString("  for ($i = 0; $i -lt 10; $i++) {\r\n")
	sb.WriteString("    try {\r\n")
	sb.WriteString("      Move-Item -LiteralPath $tmpPath -Destination $selfPath -Force\r\n")
	sb.WriteString("      $moved = $true\r\n")
	sb.WriteString("      break\r\n")
	sb.WriteString("    } catch {\r\n")
	sb.WriteString("      Start-Sleep -Milliseconds 200\r\n")
	sb.WriteString("    }\r\n")
	sb.WriteString("  }\r\n")
	sb.WriteString("  if (-not $moved) {\r\n")
	sb.WriteString("    throw 'Failed to replace executable'\r\n")
	sb.WriteString("  }\r\n")
	sb.WriteString("  if ($argLine -ne '') {\r\n")
	sb.WriteString("    Start-Process -FilePath $selfPath -ArgumentList $argLine -WindowStyle Hidden\r\n")
	sb.WriteString("  } else {\r\n")
	sb.WriteString("    Start-Process -FilePath $selfPath -WindowStyle Hidden\r\n")
	sb.WriteString("  }\r\n")
	sb.WriteString("} finally {\r\n")
	sb.WriteString("  Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $argsFile, $PSCommandPath\r\n")
	sb.WriteString("}\r\n")
	return sb.String()
}

func buildWindowsUpdateCmd(ps1Path, argsPath string) *exec.Cmd {
	cmd := exec.Command(
		"powershell.exe",
		"-NoProfile",
		"-NonInteractive",
		"-ExecutionPolicy", "Bypass",
		"-WindowStyle", "Hidden",
		"-File", ps1Path,
		argsPath,
	)
	cmd.Env = restartEnv(os.Environ())
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: createNoWindowFlag}
	return cmd
}

func currentExecutablePath() (string, error) {
	return os.Executable()
}

func openUpdateSourceNoFollow(path string) (*os.File, os.FileInfo, error) {
	lst, err := os.Lstat(path)
	if err != nil {
		return nil, nil, err
	}
	isLink, linkErr := isLinkOrJunction(path, lst)
	if linkErr != nil {
		return nil, nil, linkErr
	}
	if isLink {
		return nil, nil, fmt.Errorf("%w: %s", errUpdateSourceSymlink, path)
	}
	if !lst.Mode().IsRegular() {
		return nil, nil, fmt.Errorf("%w: %s", errUpdateSourceNotRegular, path)
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, nil, err
	}
	fst, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	if !os.SameFile(lst, fst) {
		_ = f.Close()
		return nil, nil, fmt.Errorf("update source changed during open: %s", path)
	}
	if !fst.Mode().IsRegular() {
		_ = f.Close()
		return nil, nil, fmt.Errorf("%w: %s", errUpdateSourceNotRegular, path)
	}
	if fst.Size() > maxTransferBytes {
		_ = f.Close()
		return nil, nil, fmt.Errorf("%w (%d > %d bytes)", errUpdateSourceTooLarge, fst.Size(), maxTransferBytes)
	}
	return f, fst, nil
}

func setStageFileMode(_ *os.File) error {
	return nil
}

// installStagedUpdate replaces the running agent via private randomized
// PowerShell and JSON files placed beside the executable. stagePath is already
// staged privately in filepath.Dir(self), closed before this call, and will be
// moved onto self by the helper after exit. Only after cmd.Start() succeeds is
// origPath removed (and never when origPath resolves to self).
func installStagedUpdate(self, stagePath, origPath string) error {
	dir := filepath.Dir(self)

	argsFile, err := os.CreateTemp(dir, ".node-agent-args-*.json")
	if err != nil {
		return fmt.Errorf("create update args file: %w", err)
	}
	argsPath := argsFile.Name()
	cleanupArgs := true
	defer func() {
		if cleanupArgs {
			_ = os.Remove(argsPath)
		}
	}()

	payload := windowsUpdatePayload{
		PID:     os.Getpid(),
		Self:    self,
		Tmp:     stagePath,
		ArgLine: buildWindowsUpdateArgLine(os.Args[1:]),
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		_ = argsFile.Close()
		return fmt.Errorf("encode update args: %w", err)
	}
	if _, err := argsFile.Write(encoded); err != nil {
		_ = argsFile.Close()
		return fmt.Errorf("write update args: %w", err)
	}
	if err := argsFile.Close(); err != nil {
		return fmt.Errorf("close update args: %w", err)
	}

	ps1File, err := os.CreateTemp(dir, ".node-agent-update-*.ps1")
	if err != nil {
		return fmt.Errorf("create update script: %w", err)
	}
	ps1Path := ps1File.Name()
	cleanupPS1 := true
	defer func() {
		if cleanupPS1 {
			_ = os.Remove(ps1Path)
		}
	}()

	if _, err := ps1File.WriteString(buildWindowsUpdateScript()); err != nil {
		_ = ps1File.Close()
		return fmt.Errorf("write update script: %w", err)
	}
	if err := ps1File.Close(); err != nil {
		return fmt.Errorf("close update script: %w", err)
	}

	cmd := buildWindowsUpdateCmd(ps1Path, argsPath)
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start update helper: %w", err)
	}
	cleanupArgs = false
	cleanupPS1 = false
	if origPath != "" && !samePathOrFile(origPath, self) {
		_ = os.Remove(origPath)
	}
	return nil
}

func resetPendingUpdateForTest() {}

// restartAfterUpdate triggers a graceful shutdown of the running Windows
// process (closing the HTTP server, jobs, SQLite journal, and runtime lock) so
// the detached PowerShell helper's Wait-Process returns immediately without
// stalling or falling back to Stop-Process -Force.
func restartAfterUpdate() error {
	if !requestGracefulShutdown() {
		killAllJobs()
		os.Exit(0)
	}
	return nil
}

// execPendingUpdate is a no-op on Windows, where installUpdate spawns a
// detached PowerShell helper that swaps and restarts the binary after exit.
func execPendingUpdate() error {
	return nil
}

var (
	pwshProbeOnce         sync.Once
	pwshStandardSupported atomic.Bool
)

// startPwshStandardProbe asynchronously checks whether PowerShell 7.3+ (pwsh.exe,
// which supports PSNativeCommandArgumentPassing = Standard) is installed.
// Running asynchronously at startup guarantees /health never blocks on a cold
// .NET subprocess start.
func startPwshStandardProbe() {
	pwshProbeOnce.Do(func() {
		go func() {
			exe, err := exec.LookPath("pwsh.exe")
			if err != nil || strings.TrimSpace(exe) == "" {
				return
			}
			ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
			defer cancel()
			cmd := exec.CommandContext(
				ctx,
				exe,
				"-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text",
				"-Command",
				"$v=$PSVersionTable.PSVersion; if ($v.Major -gt 7 -or ($v.Major -eq 7 -and $v.Minor -ge 3)) { Write-Output 'ok' }",
			)
			cmd.SysProcAttr = &syscall.SysProcAttr{
				CreationFlags: createNoWindowFlag,
				HideWindow:    true,
			}
			out, err := cmd.Output()
			if err == nil && strings.TrimSpace(string(out)) == "ok" {
				pwshStandardSupported.Store(true)
			}
		}()
	})
}

func detectPwshStandardSupport() bool {
	return pwshStandardSupported.Load()
}
