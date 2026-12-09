//go:build !windows

package main

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"syscall"
)

// newShellCmd builds a command that runs `command` through /bin/sh -c.
func newShellCmd(command, cwd string, profile ...string) *exec.Cmd {
	cmd := exec.Command("/bin/sh", "-c", command)
	if cwd != "" {
		cmd.Dir = cwd
	}
	return cmd
}

func newRawShellCmd(script, cwd, profile string) *exec.Cmd {
	return newShellCmd(script, cwd, profile)
}

func newRawScriptFileCmd(scriptPath, cwd, _ string) *exec.Cmd {
	cmd := exec.Command("/bin/sh", scriptPath)
	if cwd != "" {
		cmd.Dir = cwd
	}
	return cmd
}

func startPwshStandardProbe() {}

func detectPwshStandardSupport() bool { return false }

// setJobDetach runs a command in its own process group (setsid) so the whole
// tree can be killed later via (*processTree).kill. Used for BOTH foreground
// and background exec: foreground previously did not setsid, so a timeout
// killed only the shell (cmd.Process.Kill) and orphaned its children. With
// setsid the command leads its own group and Kill(-pid) reaps the entire tree.
func setJobDetach(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
}

func setHiddenProbeAttrs(_ *exec.Cmd) {}

// processTree captures a started command's process group so the whole tree can
// be killed wholesale on timeout, cancel, or shutdown. Unix: setsid made the
// command its own process-group leader, so Kill(-pid, SIGKILL) reaps it and
// every descendant. close is a no-op on unix (children survive normal
// completion, matching legacy behaviour).
type processTree struct {
	mu     sync.Mutex
	pid    int
	closed bool
}

// newProcessTree wraps a just-started command. Called after cmd.Start.
func newProcessTree(cmd *exec.Cmd) (*processTree, error) {
	return &processTree{pid: cmd.Process.Pid}, nil
}

// kill terminates the entire process tree. Idempotent and safe against PID reuse
// once close() has been called after process Wait().
func (t *processTree) kill() {
	if t == nil {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed || t.pid == 0 {
		return
	}
	_ = syscall.Kill(-t.pid, syscall.SIGKILL)
}

// close marks the process group as reaped so a delayed kill cannot hit an
// unrelated process that reused the PID. Descendants left running on normal
// completion are not killed.
func (t *processTree) close() {
	if t == nil {
		return
	}
	t.mu.Lock()
	t.closed = true
	t.mu.Unlock()
}

// scheduleSelfDelete is a no-op on unix: running binaries can be unlinked
// directly, so the file is removed in the normal cleanup pass.
func scheduleSelfDelete(_ string) {}

// updatedExecutable is captured before the running binary is atomically
// replaced. On Linux, os.Executable() may resolve to the old inode with a
// "(deleted)" suffix after the rename, which would make syscall.Exec fail.
var (
	updateMu          sync.Mutex
	updatedExecutable string
	pendingExecPath   string
)

// currentExecutablePath returns the active agent executable path, respecting
// updatedExecutable under updateMu without holding updateMu across staging I/O.
func currentExecutablePath() (string, error) {
	updateMu.Lock()
	self := updatedExecutable
	updateMu.Unlock()
	if self != "" {
		return self, nil
	}
	return os.Executable()
}

func openUpdateSourceNoFollow(path string) (*os.File, os.FileInfo, error) {
	lst, err := os.Lstat(path)
	if err != nil {
		return nil, nil, err
	}
	if lst.Mode()&os.ModeSymlink != 0 {
		return nil, nil, fmt.Errorf("%w: %s", errUpdateSourceSymlink, path)
	}
	if !lst.Mode().IsRegular() {
		return nil, nil, fmt.Errorf("%w: %s", errUpdateSourceNotRegular, path)
	}
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		if errors.Is(err, syscall.ELOOP) {
			return nil, nil, fmt.Errorf("%w: %s", errUpdateSourceSymlink, path)
		}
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

func setStageFileMode(f *os.File) error {
	return f.Chmod(0o755)
}

// installStagedUpdate replaces the running agent binary with a verified staging
// file in filepath.Dir(self) but does not start a second process. Starting a
// child before the current listener is gone creates a port-bind race; the HTTP
// handler calls restartAfterUpdate only after the update response has been flushed.
func installStagedUpdate(self, stagePath, origPath string) error {
	updateMu.Lock()
	defer updateMu.Unlock()

	if updatedExecutable != "" {
		self = updatedExecutable
	}
	// Keep a rollback copy next to the binary.
	_ = os.Remove(self + ".bak")
	if err := copyFile(self, self+".bak"); err != nil {
		return err
	}
	if err := os.Rename(stagePath, self); err != nil {
		return err
	}
	updatedExecutable = self
	if err := syncDirectory(filepath.Dir(self)); err != nil {
		return err
	}
	if origPath != "" && !samePathOrFile(origPath, self) {
		_ = os.Remove(origPath)
	}
	return nil
}

func resetPendingUpdateForTest() {
	updateMu.Lock()
	pendingExecPath = ""
	updateMu.Unlock()
}

// restartAfterUpdate marks the updated executable for in-place execve and
// triggers a graceful shutdown so HTTP handlers, running jobs, SQLite journal,
// listener, and runtime lock all drain and close cleanly before execPendingUpdate
// runs syscall.Exec in main().
func restartAfterUpdate() error {
	updateMu.Lock()
	self := updatedExecutable
	if self == "" {
		if exe, err := os.Executable(); err == nil {
			self = exe
		}
	}
	pendingExecPath = self
	updateMu.Unlock()
	if requestGracefulShutdown() {
		return nil
	}
	// Fallback when invoked outside main()'s run() loop (e.g. direct unit test).
	return execPendingUpdate()
}

// execPendingUpdate performs the deferred syscall.Exec after run() has returned
// and all defers (resultGC, SQLite journal, listener, instance lock) have closed.
func execPendingUpdate() error {
	updateMu.Lock()
	self := pendingExecPath
	pendingExecPath = ""
	updateMu.Unlock()
	if self == "" {
		return nil
	}
	argv := append([]string{self}, os.Args[1:]...)
	return syscall.Exec(self, argv, restartEnv(os.Environ()))
}
