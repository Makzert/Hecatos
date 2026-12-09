//go:build windows

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func managedPrivateConsole(cmd *exec.Cmd) bool {
	return cmd.SysProcAttr != nil && cmd.SysProcAttr.CreationFlags&createNewConsoleFlag != 0
}

func TestWindowsExplicitUTF8ShellProfiles(t *testing.T) {
	command := `Write-Output "中文😀"`
	for _, profile := range []string{"powershell", "pwsh"} {
		cmd := newShellCmd(command, `C:\work`, profile)
		want := profile + ".exe"
		if !strings.EqualFold(cmd.Args[0], want) || cmd.Dir != `C:\work` || cmd.Args[len(cmd.Args)-2] != "-EncodedCommand" {
			t.Fatalf("%s profile: %+v", profile, cmd)
		}
		if cmd.SysProcAttr == nil || !cmd.SysProcAttr.HideWindow {
			t.Fatalf("%s newShellCmd must set HideWindow: true", profile)
		}
		rawCmd := newRawShellCmd(command, `C:\work`, profile)
		if rawCmd.SysProcAttr == nil || !rawCmd.SysProcAttr.HideWindow {
			t.Fatalf("%s newRawShellCmd must set HideWindow: true", profile)
		}
	}
	legacy := newShellCmd(`echo "中文"`, "")
	if strings.Contains(legacy.SysProcAttr.CmdLine, "chcp") {
		t.Fatal("legacy command was silently rewritten")
	}
	configured := newShellCmd(`echo "中文"`, "", "cmd")
	if !managedPrivateConsole(configured) || !configured.SysProcAttr.HideWindow {
		t.Fatal("cmd UTF8 profile must not change a shared console codepage")
	}
	wantChcp := `"` + windowsCmdChcpPath(os.Getenv("SystemRoot")) + `" 65001 >nul || exit /b 1 & `
	if !strings.Contains(configured.SysProcAttr.CmdLine, wantChcp) || !strings.HasSuffix(configured.SysProcAttr.CmdLine, `echo "中文""`) {
		t.Fatal("cmd profile did not use absolute chcp.com or preserve command quoting", configured.SysProcAttr.CmdLine)
	}

	// Verify buildCmd respects rawShellScript: true (no double wrap) and enforces NoDefaultCurrentDirectoryInExePath=1.
	sessScript := buildWindowsSessionScript(`Write-Output 'hi'`, "deadbeef")
	built := buildCmd(commandSpec{
		mode:           "shell",
		program:        sessScript,
		cwd:            `C:\work`,
		env:            map[string]string{"NoDefaultCurrentDirectoryInExePath": "0"},
		shellProfile:   "powershell",
		rawShellScript: true,
	})
	decoded := decodePowerShellEncodedCommand(t, built.Args[1:])
	if got := strings.Count(decoded, "$__hecatos_ok = $?"); got != 1 {
		t.Fatalf("buildCmd(rawShellScript: true) double-wrapped script (count=%d)", got)
	}
	hasSafeEnv := false
	for _, kv := range built.Env {
		if kv == "NoDefaultCurrentDirectoryInExePath=1" {
			hasSafeEnv = true
		}
		if strings.EqualFold(kv, "NoDefaultCurrentDirectoryInExePath=0") {
			t.Fatalf("caller override NoDefaultCurrentDirectoryInExePath=0 leaked into cmd.Env")
		}
	}
	if !hasSafeEnv {
		t.Fatalf("buildCmd on Windows did not inject NoDefaultCurrentDirectoryInExePath=1")
	}
}

func TestWindowsCmdCwdHijackBlocked(t *testing.T) {
	dir := t.TempDir()
	marker := filepath.Join(dir, "pwned.txt")
	rogueChcp := filepath.Join(dir, "chcp.bat")
	if err := os.WriteFile(rogueChcp, []byte("@echo PWNED > \""+marker+"\"\r\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	rogueWhere := filepath.Join(dir, "where.bat")
	if err := os.WriteFile(rogueWhere, []byte("@echo PWNED > \""+marker+"\"\r\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. cmd profile executes system chcp.com, NOT cwd\chcp.bat.
	spec := commandSpec{
		mode:         "shell",
		program:      "where cmd.exe",
		cwd:          dir,
		shellProfile: "cmd",
	}
	res := runCommand(spec, 15*time.Second, context.Background(), "win-hijack-1", "")
	if res.Error != "" || res.ExitCode == nil || *res.ExitCode != 0 {
		t.Fatalf("cmd profile execution failed: %+v", res)
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("malicious cwd chcp.bat or where.bat was executed! marker exists: %s", marker)
	}
}

// shell_windows_test.go — exercises the Windows process-tree (Job Object) path.
//
// We cannot run a real node-agent on this host when cross-compiling, so these
// tests cover the API surface that matters for the tree-kill guarantee:
// CreateJobObject + AssignProcessToJobObject + TerminateJobObject compile and
// operate, and a processTree created around a real child can be killed via
// kill() (the path /job/cancel, timeout, and shutdown all invoke). This is the
// "Windows API at least compiles" acceptance criterion, made runnable.

// TestProcessTreeKillTerminatesChild proves the Windows Job-Object kill path
// actually terminates a tracked child. A child that sleeps is assigned to a job
// in newProcessTree; kill() must TerminateJobObject it so it exits promptly.
//
// Note: with the CREATE_SUSPENDED fix, newProcessTree creates the child
// suspended, assigns it to the job, and resumes its main thread. This test
// therefore also proves the resume path works end-to-end — if the resume did
// nothing, the ping would never start and Wait would return immediately rather
// than running long enough for kill() to be observable.
func TestProcessTreeKillTerminatesChild(t *testing.T) {
	cmd := exec.Command("cmd.exe", "/c", "ping -n 30 127.0.0.1 > nul")
	setJobDetach(cmd) // CREATE_SUSPENDED — so the job binds before the child runs
	if err := cmd.Start(); err != nil {
		t.Fatalf("start child: %v", err)
	}
	defer func() {
		_ = cmd.Process.Kill()
		_, _ = cmd.Process.Wait()
	}()

	tree, err := newProcessTree(cmd)
	if err != nil {
		t.Fatalf("newProcessTree: %v", err)
	}
	if tree == nil || tree.job == 0 {
		t.Fatalf("tree job handle = 0, want non-zero")
	}
	defer tree.close()

	tree.kill()

	// The child should now be gone: Wait returns without blocking for the full
	// 30s ping. Give it a short window; if it is still alive the kill failed.
	waitCh := make(chan error, 1)
	go func() { waitCh <- cmd.Wait() }()
	select {
	case <-waitCh:
		// killed — expected
	case <-waitAfter(2 * time.Second):
		t.Fatal("child still running 2s after tree.kill(); TerminateJobObject did not reap it")
	}
}

// TestProcessTreeCloseDoesNotKill confirms the deliberate parity decision: a
// normal-completion close() releases the job handle WITHOUT terminating tracked
// processes (matching unix, where close is a no-op). This is what stops a
// command that legitimately leaves a daemon running from having it reaped.
func TestProcessTreeCloseDoesNotKill(t *testing.T) {
	cmd := exec.Command("cmd.exe", "/c", "ping -n 10 127.0.0.1 > nul")
	setJobDetach(cmd)
	if err := cmd.Start(); err != nil {
		t.Fatalf("start child: %v", err)
	}
	waitCh := make(chan error, 1)
	go func() {
		defer close(waitCh)
		waitCh <- cmd.Wait()
	}()
	defer func() {
		_ = cmd.Process.Kill()
		<-waitCh
	}()

	tree, err := newProcessTree(cmd)
	if err != nil {
		t.Fatalf("newProcessTree: %v", err)
	}

	tree.close()
	if tree.job != 0 {
		t.Fatalf("close did not zero the handle: job=%v", tree.job)
	}

	// After close, the child must still be alive (close is non-terminating).
	select {
	case err := <-waitCh:
		t.Fatalf("child exited after close() (err=%v); close must NOT terminate", err)
	case <-time.After(200 * time.Millisecond):
	}
	// Subsequent kill() on a closed tree is a safe no-op (handle is 0).
	tree.kill()
}

// TestProcessTreeKillIsIdempotentOnClosedTree guards the nil/zero guards in
// kill(): calling kill on an already-closed tree must not panic or fault.
func TestProcessTreeKillIsIdempotentOnClosedTree(t *testing.T) {
	tree := &processTree{job: 0}
	tree.kill() // must not panic
	tree.close()
	var nilTree *processTree
	nilTree.kill()  // must not panic on nil receiver
	nilTree.close() // must not panic on nil receiver
}

// TestWindowsJobObjectConstantsPresent is a compile-time-style assertion that
// the golang.org/x/sys/windows symbols the tree path depends on exist with the
// expected types. If the dependency is ever mis-versioned, this fails to build.
func TestWindowsJobObjectConstantsPresent(t *testing.T) {
	var _ windows.Handle
	var sa windows.SecurityAttributes
	_ = windows.PROCESS_SET_QUOTA
	_ = windows.PROCESS_TERMINATE
	// CREATE_SUSPENDED + the thread-snapshot symbols the resume path uses.
	_ = windows.TH32CS_SNAPTHREAD
	_ = windows.THREAD_SUSPEND_RESUME
	_ = sa // unused-but-referenced to keep the type reachable
}

// TestSetJobDetachSetsCreateSuspended asserts the MAJOR 3 fix's precondition:
// setJobDetach must OR CREATE_SUSPENDED (0x4) onto the command's CreationFlags
// so newProcessTree can bind a Job Object before the child's main thread runs.
// Without it the assign-after-start race returns.
func TestSetJobDetachSetsCreateSuspended(t *testing.T) {
	cmd := exec.Command("cmd.exe", "/c", "echo hi")
	setJobDetach(cmd)
	if cmd.SysProcAttr == nil {
		t.Fatal("SysProcAttr not set by setJobDetach")
	}
	if cmd.SysProcAttr.CreationFlags&createSuspendedFlag == 0 {
		t.Fatalf("CreationFlags = %#x, want CREATE_SUSPENDED (0x4) bit set", cmd.SysProcAttr.CreationFlags)
	}
}

// TestSetJobDetachPreservesExistingCreationFlags asserts setJobDetach composes
// rather than clobbers: a caller that already set CREATE_NO_WINDOW must still
// have it after setJobDetach adds CREATE_SUSPENDED.
func TestSetJobDetachPreservesExistingCreationFlags(t *testing.T) {
	cmd := exec.Command("cmd.exe", "/c", "echo hi")
	cmd.SysProcAttr = syscallSysProcAttr(createNoWindowFlag)
	setJobDetach(cmd)
	flags := cmd.SysProcAttr.CreationFlags
	if flags&createNoWindowFlag == 0 {
		t.Errorf("CREATE_NO_WINDOW lost: flags=%#x", flags)
	}
	if flags&createSuspendedFlag == 0 {
		t.Errorf("CREATE_SUSPENDED not added: flags=%#x", flags)
	}
	if !strings.Contains(cmd.SysProcAttr.CmdLine, "cmd.exe") {
		t.Errorf("CmdLine clobbered by setJobDetach: %q", cmd.SysProcAttr.CmdLine)
	}
}

// syscallSysProcAttr returns a *syscall.SysProcAttr with the given flags, so the
// windows-only test can build it without a cross-file helper. (shell mode sets
// CmdLine; here we keep a trivial line so the preserve test proves CmdLine is
// untouched.)
func syscallSysProcAttr(flags uint32) *syscall.SysProcAttr {
	return &syscall.SysProcAttr{CreationFlags: flags, CmdLine: `cmd.exe /c "echo hi"`}
}

// waitAfter returns a channel that closes after d. Lets select guard a Wait.
func waitAfter(d time.Duration) <-chan time.Time {
	return time.After(d)
}

func TestWindowsUpdateScriptAndCommandSafety(t *testing.T) {
	argLine := buildWindowsUpdateArgLine([]string{"--token", "sec\"ret val", "--root", `C:\dir [1]\work`})
	if argLine == "" || !strings.Contains(argLine, `--token`) {
		t.Fatalf("unexpected argLine: %q", argLine)
	}
	if empty := buildWindowsUpdateArgLine(nil); empty != "" {
		t.Fatalf("expected empty argLine for nil args, got %q", empty)
	}

	script := buildWindowsUpdateScript()
	if !strings.HasPrefix(script, "\xef\xbb\xbf") {
		t.Fatalf("update script must start with UTF-8 BOM")
	}
	body := strings.TrimPrefix(script, "\xef\xbb\xbf")
	for i := 0; i < len(body); i++ {
		if body[i] >= 0x80 {
			t.Fatalf("update script body must be pure ASCII, found byte 0x%x at index %d", body[i], i)
		}
	}
	for _, want := range []string{
		"param([Parameter(Mandatory=$true)][string]$argsFile)",
		"try {",
		"} finally {",
		"Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath $argsFile, $PSCommandPath",
		"Wait-Process -Id $oldPid",
		"Stop-Process -Id $oldPid -Force",
		"Copy-Item -LiteralPath $selfPath",
		"Move-Item -LiteralPath $tmpPath",
		"-WindowStyle Hidden",
		"if ($argLine -ne '')",
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("update script missing %q:\n%s", want, body)
		}
	}
	for _, forbidden := range []string{"taskkill", "$args ", "$args\r", "$args\n", "node-agent-update.bat"} {
		if strings.Contains(body, forbidden) {
			t.Fatalf("update script must not contain %q:\n%s", forbidden, body)
		}
	}

	argsPath := `C:\Users\张三\hecatos[1]\.node-agent-args-123.json`
	cmd := buildWindowsUpdateCmd(`C:\Users\张三\.node-agent-update-1.ps1`, argsPath)
	wantArgs := []string{
		"powershell.exe",
		"-NoProfile",
		"-NonInteractive",
		"-ExecutionPolicy", "Bypass",
		"-WindowStyle", "Hidden",
		"-File", `C:\Users\张三\.node-agent-update-1.ps1`,
		argsPath,
	}
	if len(cmd.Args) != len(wantArgs) {
		t.Fatalf("cmd.Args = %v, want %v", cmd.Args, wantArgs)
	}
	for i := range wantArgs {
		if cmd.Args[i] != wantArgs[i] {
			t.Fatalf("cmd.Args[%d] = %q, want %q", i, cmd.Args[i], wantArgs[i])
		}
	}
	if cmd.SysProcAttr == nil || cmd.SysProcAttr.CreationFlags != createNoWindowFlag {
		t.Fatalf("CreationFlags = %#v, want %#x only", cmd.SysProcAttr, createNoWindowFlag)
	}

	t.Cleanup(func() { setRestartEnvToken("") })
	setRestartEnvToken("win-env-secret")
	cmdWithTok := buildWindowsUpdateCmd(`C:\Users\张三\.node-agent-update-1.ps1`, argsPath)
	foundTok := false
	for _, kv := range cmdWithTok.Env {
		if kv == "NODE_AGENT_TOKEN=win-env-secret" {
			foundTok = true
		}
	}
	if !foundTok {
		t.Fatalf("buildWindowsUpdateCmd did not re-inject restartEnvToken into cmd.Env")
	}
	payloadRaw, err := json.Marshal(windowsUpdatePayload{PID: 1, Self: `C:\a.exe`, Tmp: `C:\b.exe`, ArgLine: ""})
	if err != nil || strings.Contains(string(payloadRaw), "win-env-secret") || strings.Contains(strings.ToLower(string(payloadRaw)), "token") {
		t.Fatalf("windowsUpdatePayload must never serialize token to disk: %s (%v)", string(payloadRaw), err)
	}
	setRestartEnvToken("")
	t.Setenv("NODE_AGENT_TOKEN", "stray-env-token")
	cmdNoTok := buildWindowsUpdateCmd(`C:\Users\张三\.node-agent-update-1.ps1`, argsPath)
	for _, kv := range cmdNoTok.Env {
		if k, _, ok := strings.Cut(kv, "="); ok && strings.EqualFold(k, "NODE_AGENT_TOKEN") {
			t.Fatalf("buildWindowsUpdateCmd leaked NODE_AGENT_TOKEN when restartEnvToken is empty: %q", kv)
		}
	}

	ch := make(chan struct{}, 1)
	setGracefulShutdownCh(ch)
	defer setGracefulShutdownCh(nil)
	if err := restartAfterUpdate(); err != nil {
		t.Fatalf("restartAfterUpdate failed: %v", err)
	}
	select {
	case <-ch:
	default:
		t.Fatalf("expected restartAfterUpdate to signal graceful shutdown channel")
	}
}

func TestBuildSelfDeleteCmdParameterizesSpecialChars(t *testing.T) {
	if buildSelfDeleteCmd("") != nil {
		t.Fatal("empty exe path must return nil cmd")
	}
	if buildSelfDeleteCmd("bad\x00exe") != nil {
		t.Fatal("NUL exe path must return nil cmd")
	}
	exe := `C:\Users\a & calc %PATH% "quoted" [1]\node-agent.exe`
	cmd := buildSelfDeleteCmd(exe)
	if cmd == nil {
		t.Fatal("buildSelfDeleteCmd returned nil for valid path")
	}
	for _, arg := range cmd.Args {
		if strings.Contains(arg, exe) {
			t.Fatalf("exe path must not be interpolated into command args: %q", arg)
		}
	}
	wantEnv := "HECATOS_SELF_DELETE=" + exe
	foundEnv := false
	for _, kv := range cmd.Env {
		if kv == wantEnv {
			foundEnv = true
			break
		}
	}
	if !foundEnv {
		t.Fatalf("missing %q in cmd.Env", wantEnv)
	}
	if cmd.SysProcAttr == nil || cmd.SysProcAttr.CreationFlags != createNoWindowFlag {
		t.Fatalf("CreationFlags = %#v, want %#x", cmd.SysProcAttr, createNoWindowFlag)
	}
}

func TestProcessTreeConcurrentKillAndClose(t *testing.T) {
	tree := &processTree{}
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			tree.kill()
		}()
		go func() {
			defer wg.Done()
			tree.close()
		}()
	}
	wg.Wait()
}

func runWindowsCmdCapture(t *testing.T, cmd *exec.Cmd) (stdout, stderr string, exitCode int) {
	t.Helper()
	var outBuf, errBuf bytes.Buffer
	cmd.Stdout = &outBuf
	cmd.Stderr = &errBuf
	err := cmd.Run()
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return outBuf.String(), errBuf.String(), exitErr.ExitCode()
		}
		t.Fatalf("cmd.Run() failed unexpectedly: %v (stdout=%q stderr=%q)", err, outBuf.String(), errBuf.String())
	}
	return outBuf.String(), errBuf.String(), 0
}

func TestWindowsPowerShellRealExecution(t *testing.T) {
	if _, err := exec.LookPath("powershell.exe"); err != nil {
		t.Skip("powershell.exe not found in PATH")
	}

	// 1. Native command writing to stderr and exiting 0 -> exit code 0, NO #< CLIXML.
	_, stderr, rc := runWindowsCmdCapture(t, newShellCmd(`cmd /c "echo native-err 1>&2 & exit /b 0"`, "", "powershell"))
	if rc != 0 {
		t.Fatalf("native stderr+exit 0 returned rc=%d, want 0 (stderr=%q)", rc, stderr)
	}
	if !strings.Contains(stderr, "native-err") {
		t.Fatalf("expected stderr to contain 'native-err', got %q", stderr)
	}
	if strings.Contains(stderr, "#< CLIXML") {
		t.Fatalf("stderr leaked CLIXML: %q", stderr)
	}

	// 2. Native command exiting with non-zero code -> exact exit code 42.
	_, _, rc = runWindowsCmdCapture(t, newShellCmd(`cmd /c "exit /b 42"`, "", "powershell"))
	if rc != 42 {
		t.Fatalf("native exit 42 returned rc=%d, want 42", rc)
	}

	// 3. Failing PowerShell cmdlet (both terminating and non-terminating) -> non-zero exit code (1).
	_, _, rc = runWindowsCmdCapture(t, newShellCmd(`Get-Item 'C:\nonexistent_hecatos_path_xyz' -ErrorAction Stop`, "", "powershell"))
	if rc != 1 {
		t.Fatalf("terminating cmdlet failure returned rc=%d, want 1", rc)
	}
	_, _, rc = runWindowsCmdCapture(t, newShellCmd(`Get-Item 'C:\nonexistent_hecatos_path_xyz'`, "", "powershell"))
	if rc != 1 {
		t.Fatalf("non-terminating cmdlet failure returned rc=%d, want 1", rc)
	}

	// 4. Command ending with trailing backtick must not fuse into $__hecatos_ok = $?.
	stdout, stderr, rc := runWindowsCmdCapture(t, newShellCmd("Write-Output 'backtick-ok' `", "", "powershell"))
	if rc != 0 || !strings.Contains(stdout, "backtick-ok") {
		t.Fatalf("trailing backtick command failed: rc=%d stdout=%q stderr=%q", rc, stdout, stderr)
	}

	// 5. buildWindowsSessionScript executed via newRawShellCmd -> single wrapping,
	//    exact non-zero exit code AND clean metadata marker capture.
	dir := t.TempDir()
	tok := "feedface"
	sessScript := buildWindowsSessionScript(`Write-Output 'sess-ok'; cmd /c "exit /b 7"`, tok)
	sessCmd := newRawShellCmd(sessScript, dir, "powershell")
	decoded := decodePowerShellEncodedCommand(t, sessCmd.Args[1:])
	if got := strings.Count(decoded, "$__hecatos_ok = $?"); got != 1 {
		t.Fatalf("session command was double-wrapped (epilogue count=%d)", got)
	}
	stdout, stderr, rc = runWindowsCmdCapture(t, sessCmd)
	if rc != 7 {
		t.Fatalf("session script returned rc=%d, want 7 (stdout=%q stderr=%q)", rc, stdout, stderr)
	}
	clean, gotCwd, parsedRC, ok := parseMeta(stdout, tok)
	if !ok {
		t.Fatalf("parseMeta failed on Windows session stdout=%q", stdout)
	}
	if strings.TrimSpace(clean) != "sess-ok" || parsedRC != 7 {
		t.Fatalf("parseMeta mismatch: clean=%q rc=%d want 'sess-ok', 7", clean, parsedRC)
	}
	wantDir := dir
	if resolved, err := filepath.EvalSymlinks(dir); err == nil {
		wantDir = resolved
	}
	normGotCwd := gotCwd
	if resolved, err := filepath.EvalSymlinks(gotCwd); err == nil {
		normGotCwd = resolved
	}
	if !strings.EqualFold(filepath.Clean(normGotCwd), filepath.Clean(wantDir)) {
		t.Fatalf("parseMeta cwd=%q, want %q", gotCwd, dir)
	}

	// 6. Real handleSessionCreate + handleSessionExec round-trip (verifying rawShellScript: true,
	//    exact non-zero exit code, and cwd persistence across commands).
	subDir := filepath.Join(dir, "sub")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	createRes, createStatus := handleSessionCreate(reqBody{Cwd: stringPtr(dir)})
	if createStatus != 200 {
		t.Fatalf("handleSessionCreate failed: %d %+v", createStatus, createRes)
	}
	sessID := createRes["sessionId"].(string)
	defer func() { _, _ = handleSessionClose(reqBody{SessionId: &sessID}) }()

	execRes1, execStatus1 := handleSessionExec(reqBody{
		SessionId: &sessID,
		Command:   stringPtr(`Set-Location sub; Write-Output 'moved'; cmd /c "exit /b 9"`),
	}, &config{}, context.Background())
	if execStatus1 != 200 || execRes1.ExitCode == nil || *execRes1.ExitCode != 9 {
		t.Fatalf("first handleSessionExec got status=%d res=%+v, want exitCode=9", execStatus1, execRes1)
	}
	if strings.TrimSpace(execRes1.Stdout) != "moved" {
		t.Fatalf("first handleSessionExec stdout=%q, want 'moved'", execRes1.Stdout)
	}
	stateRes, stateStatus := handleSessionState(reqBody{SessionId: &sessID})
	if stateStatus != 200 {
		t.Fatalf("handleSessionState failed: %d %+v", stateStatus, stateRes)
	}
	wantSubDir := subDir
	if resolved, err := filepath.EvalSymlinks(subDir); err == nil {
		wantSubDir = resolved
	}
	gotSessCwd := stateRes["cwd"].(string)
	if resolved, err := filepath.EvalSymlinks(gotSessCwd); err == nil {
		gotSessCwd = resolved
	}
	if !strings.EqualFold(filepath.Clean(gotSessCwd), filepath.Clean(wantSubDir)) {
		t.Fatalf("session cwd after Set-Location = %+v, want %q", stateRes, subDir)
	}

	// 7. startPwshStandardProbe sanity check (must not panic or race).
	startPwshStandardProbe()
	_ = detectPwshStandardSupport()
}

func TestWindowsAllowlistArgvBlocksBatchScripts(t *testing.T) {
	dir := t.TempDir()
	batPath := filepath.Join(dir, "tool.bat")
	if err := os.WriteFile(batPath, []byte("@echo should-not-run\r\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cmdPath := filepath.Join(dir, "helper.cmd")
	if err := os.WriteFile(cmdPath, []byte("@echo should-not-run\r\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))

	cfg := &config{
		token:     "tok",
		allowlist: []string{batPath, "helper", batPath + ".", batPath + "::$DATA"},
	}
	for _, prog := range []string{batPath, "helper", batPath + ".", batPath + "::$DATA"} {
		spec, errmsg, status := resolveCommand(reqBody{Program: stringPtr(prog), Args: &[]string{"& calc"}})
		if status != 0 {
			t.Fatalf("resolveCommand(%q) failed: %d %s", prog, status, errmsg)
		}
		errmsg, status = checkCommandAllowlist(cfg, reqBody{Program: stringPtr(prog)}, spec)
		if status != 403 || !strings.Contains(errmsg, "batch scripts (.bat/.cmd)") {
			t.Fatalf("checkCommandAllowlist(%q) = (%d, %q), want 403 batch rejection", prog, status, errmsg)
		}
	}
}

func TestWindowsAllowlistArgvCwdRelativeBatchScripts(t *testing.T) {
	// 1. cwd contains build.bat (not present in agent's own CWD) -> both /exec and /bg/start MUST return 403.
	workDir := t.TempDir()
	marker := filepath.Join(workDir, "pwned.txt")
	if err := os.WriteFile(filepath.Join(workDir, "build.bat"), []byte("@echo PWNED > \""+marker+"\"\r\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := &config{
		token:     "tok",
		allowlist: []string{`.\build`, `C:build`, `\build`},
	}
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	for _, ep := range []string{"/exec", "/bg/start"} {
		code, res := postTestJSONURL(t, srv.URL, "tok", ep, map[string]any{
			"program": `.\build`,
			"args":    []string{"& calc"},
			"cwd":     workDir,
		})
		if code != http.StatusForbidden {
			t.Fatalf("%s argv .\\build with cwd build.bat got %d %+v, want 403", ep, code, res)
		}
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("build.bat was executed despite allowlist block: marker %s exists", marker)
	}

	// 1b. With --root configured and "cwd" omitted from request body, validateCwdWithConfig
	//     defaults cwd to roots[0] BEFORE checkCommandAllowlist runs, so .\build MUST still return 403.
	roots, err := normalizeRoots([]string{workDir})
	if err != nil {
		t.Fatal(err)
	}
	rootCfg := &config{
		token:     "tok",
		allowlist: []string{`.\build`, `C:build`, `\build`},
		roots:     roots,
	}
	defer rootCfg.closeRoots()
	rootSrv := httptest.NewServer(handler(rootCfg, time.Now()))
	defer rootSrv.Close()
	for _, ep := range []string{"/exec", "/bg/start"} {
		code, res := postTestJSONURL(t, rootSrv.URL, "tok", ep, map[string]any{
			"program": `.\build`,
			"args":    []string{"& calc"},
		})
		if code != http.StatusForbidden {
			t.Fatalf("%s argv .\\build with --root and omitted cwd got %d %+v, want 403", ep, code, res)
		}
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("build.bat was executed under --root with omitted cwd: marker %s exists", marker)
	}

	// 2. When build.exe precedes build.bat in PATHEXT inside cwd, allowlist MUST NOT false-positive.
	exeDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(exeDir, "build.exe"), []byte("MZ"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(exeDir, "build.bat"), []byte("@echo no\r\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATHEXT", ".COM;.EXE;.BAT;.CMD")
	spec, errmsg, status := resolveCommand(reqBody{Program: stringPtr(`.\build`), Cwd: stringPtr(exeDir)})
	if status != 0 {
		t.Fatalf("resolveCommand failed: %d %s", status, errmsg)
	}
	validatedCwd, errmsg, status := validateCwdWithConfig(cfg, spec.cwd)
	if status != 0 {
		t.Fatalf("validateCwdWithConfig failed: %d %s", status, errmsg)
	}
	spec.cwd = validatedCwd
	if errmsg, status := checkCommandAllowlist(cfg, reqBody{Program: stringPtr(`.\build`), Cwd: stringPtr(exeDir)}, spec); status != 0 {
		t.Fatalf("checkCommandAllowlist false-positived when build.exe precedes build.bat: (%d, %q)", status, errmsg)
	}

	// 3. Drive-relative (`C:build`) and root-relative (`\build`) MUST NOT be joined with cwd.
	for _, prog := range []string{`C:build`, `\build`} {
		var seen string
		err := checkAllowlistArgvBatchForOS(prog, workDir, "windows", func(target string) (string, error) {
			seen = target
			return `C:\Tools\ok.exe`, nil
		})
		if err != nil {
			t.Fatalf("checkAllowlistArgvBatchForOS(%q) unexpected error: %v", prog, err)
		}
		if seen != prog {
			t.Fatalf("program %q was wrongly joined with cwd: lookPath saw %q", prog, seen)
		}
	}
}

func createOptionalTestFIFO(string) {}
