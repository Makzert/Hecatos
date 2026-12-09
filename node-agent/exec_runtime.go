package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

// validateCwdWithConfig normalizes a requested cwd ("" allowed, meaning inherit
// or cfg.roots[0] when --root is configured) and rejects missing paths and
// non-directories. Shared by /exec, /session/exec, and /bg/start.
func validateCwdWithConfig(cfg *config, cwd string) (string, string, int) {
	if cwd == "" {
		if cfg != nil && len(cfg.roots) > 0 {
			cwd = cfg.roots[0]
		} else {
			return "", "", 0
		}
	}
	if strings.ContainsRune(cwd, '\x00') {
		return "", "cwd contains NUL byte", http.StatusBadRequest
	}
	if hasSandboxRoots(cfg) {
		resolved, errmsg, status := resolveSafePath(cfg, cwd, true)
		if status != 0 {
			return "", errmsg, status
		}
		cwd = resolved
	}
	if st, err := os.Stat(cwd); err != nil {
		return "", "cwd does not exist: " + cwd, http.StatusBadRequest
	} else if !st.IsDir() {
		return "", "cwd is not a directory: " + cwd, http.StatusBadRequest
	}
	if !filepath.IsAbs(cwd) {
		if abs, err := filepath.Abs(cwd); err == nil {
			cwd = abs
		}
	}
	return cwd, "", 0
}

// resolveTimeout clamps a requested ms timeout to [defaultTimeout, maxTimeout].
func resolveTimeout(req *int) time.Duration {
	timeout := defaultTimeout
	if req != nil && *req > 0 {
		timeout = time.Duration(*req) * time.Millisecond
		if timeout > maxTimeout {
			timeout = maxTimeout
		}
	}
	return timeout
}

type execResult struct {
	Stdout            string `json:"stdout"`
	Stderr            string `json:"stderr"`
	ExitCode          *int   `json:"exitCode"`
	TimedOut          bool   `json:"timedOut"`
	Truncated         bool   `json:"truncated"`
	DecodeWarning     bool   `json:"decodeWarning,omitempty"`
	RawOutputCaptured bool   `json:"rawOutputCaptured,omitempty"`
	OutputEncoding    string `json:"outputEncoding,omitempty"`
	Reason            string `json:"reason,omitempty"`
	Error             string `json:"error,omitempty"`
	JobId             string `json:"jobId,omitempty"`
	CommandId         string `json:"commandId,omitempty"`
	CommandSessionId  string `json:"commandSessionId,omitempty"`
	QueuedMs          int64  `json:"queuedMs,omitempty"`
}

// execReason values describe why a foreground exec ended the way it did, so the
// command journal can record a distinct status (canceled / timed_out) rather
// than lumping every non-success into failed.
const (
	reasonCompleted = "completed"
	reasonTimedOut  = "timed_out"
	reasonCanceled  = "canceled"
	reasonError     = "error"
)

func copyCapped(w *strings.Builder, r io.Reader) bool {
	truncated, _ := copyTextPreview(w, r, "auto")
	return truncated
}

type textPreviewResult struct{ truncated, warned bool }

func copyTextPreview(w *strings.Builder, r io.Reader, source string) (bool, bool) {
	decoder, err := newTextStreamDecoder(source)
	if err != nil {
		decoder, _ = newTextStreamDecoder("utf8")
	}
	buf := make([]byte, 32*1024)
	truncated := false
	for {
		n, err := r.Read(buf)
		if n > 0 {
			appendUTF8Preview(w, decoder.Write(buf[:n]), maxOutput, &truncated)
		}
		if err != nil {
			break
		}
	}
	appendUTF8Preview(w, decoder.Flush(), maxOutput, &truncated)
	return truncated, decoder.Warning()
}

type processStartedHookKey struct{}

func withProcessStartedHook(ctx context.Context, fn func(pid int)) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	if fn == nil {
		return ctx
	}
	return context.WithValue(ctx, processStartedHookKey{}, fn)
}

func notifyProcessStarted(ctx context.Context, pid int) {
	if ctx == nil || pid <= 0 {
		return
	}
	if fn, ok := ctx.Value(processStartedHookKey{}).(func(int)); ok && fn != nil {
		fn(pid)
	}
}

// runCommand runs a resolved command spec synchronously. The command is started
// in its own process group (unix) / Job Object (windows) via buildCmd+setJobDetach
// so a timeout or cancel tree-kills the whole process tree, not just the top
// process. This fixes the previous foreground bug where a timeout called only
// cmd.Process.Kill, orphansing the shell's children.
//
// ctx cancellation (client disconnect for foreground /exec, OR an explicit
// /job/cancel propagated through the job registry) triggers the same tree-kill
// as a timeout, reported as reasonCanceled rather than timed_out. The job is
// registered in the unified table (by jobId and commandId) so /job/cancel and
// /job/status can address this in-flight foreground command from another
// connection; it is unregistered on return.
func runCommand(spec commandSpec, timeout time.Duration, ctx context.Context, jobId, commandId string) execResult {
	attached := false
	defer func() {
		if !attached {
			releaseJobReservation(jobId)
		}
	}()
	cmd := buildCmd(spec)
	defer abandonManagedCommandPreparation(cmd)

	var stdinWriter io.WriteCloser
	var stdinCloser *onceCloser
	if spec.hasStdinData {
		var pipeErr error
		stdinWriter, pipeErr = commandStdinPipe(cmd)
		if pipeErr != nil {
			return execResult{Error: "stdin pipe: " + pipeErr.Error(), Reason: reasonError, JobId: jobId}
		}
		stdinCloser = newOnceCloser(stdinWriter)
		defer stdinCloser.Close()
	}

	stdoutPipe, stdoutWriter, err := os.Pipe()
	if err != nil {
		return execResult{Error: err.Error(), Reason: reasonError, JobId: jobId}
	}
	defer stdoutPipe.Close()
	defer stdoutWriter.Close()
	stderrPipe, stderrWriter, err := os.Pipe()
	if err != nil {
		return execResult{Error: err.Error(), Reason: reasonError, JobId: jobId}
	}
	defer stderrPipe.Close()
	defer stderrWriter.Close()
	cmd.Stdout = stdoutWriter
	cmd.Stderr = stderrWriter
	if err := startManagedCommand(cmd); err != nil {
		return execResult{Error: err.Error(), Reason: reasonError, JobId: jobId}
	}
	_ = stdoutWriter.Close()
	_ = stderrWriter.Close()

	tree, treeErr := newProcessTree(cmd)
	if treeErr != nil {
		// Could not bind a tree handle: kill the started process directly so it
		// does not leak, and surface the error.
		_ = cmd.Process.Kill()
		_ = waitManagedCommand(cmd)
		return execResult{Error: "process tree binding failed: " + treeErr.Error(), Reason: reasonError, JobId: jobId}
	}
	defer tree.close()
	if cmd.Process != nil && cmd.Process.Pid > 0 {
		notifyProcessStarted(ctx, cmd.Process.Pid)
	}

	// A child context lets /job/cancel propagate into the select below as a
	// cancellation (reasonCanceled), indistinguishable from a client disconnect
	// — both mean "the caller asked to stop", which is the correct report.
	jobCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	registerJob(jobId, commandId, tree, cancel, nil)
	attached = true

	if stdinCloser != nil {
		go func(w io.Writer, closer *onceCloser, data []byte) {
			defer closer.Close()
			written := 0
			for written < len(data) {
				n, wErr := w.Write(data[written:])
				if wErr != nil || n <= 0 {
					return
				}
				written += n
			}
		}(stdinWriter, stdinCloser, spec.stdinData)
	}

	var stdout, stderr strings.Builder
	outDone := make(chan textPreviewResult, 1)
	errDone := make(chan textPreviewResult, 1)
	outBuf := newBufferedCaptureWriter(spec.capture, "stdout", resultChunkBytes, 0)
	errBuf := newBufferedCaptureWriter(spec.capture, "stderr", resultChunkBytes, 0)
	go func() {
		truncated, warned := copyTextPreview(&stdout, io.TeeReader(stdoutPipe, outBuf), spec.sourceEncoding)
		outBuf.Close()
		outDone <- textPreviewResult{truncated, warned}
	}()
	go func() {
		truncated, warned := copyTextPreview(&stderr, io.TeeReader(stderrPipe, errBuf), spec.sourceEncoding)
		errBuf.Close()
		errDone <- textPreviewResult{truncated, warned}
	}()

	// reasonCh collects the winning terminal cause. The timer goroutine and
	// the ctx-cancel select branch both try to record their cause; the FIRST
	// writer wins (buffered channel of size 1), and a defined precedence is
	// applied afterwards when both actually fire. Using a channel instead of
	// naked bools means there is no shared mutable state the timer goroutine
	// writes behind the main goroutine's back — the race detector sees only
	// the channel send/receive pair, which is race-free.
	reasonCh := make(chan string, 1)
	var timer *time.Timer
	if timeout > 0 {
		timer = time.AfterFunc(timeout, func() {
			select {
			case reasonCh <- reasonTimedOut:
			default:
				// Another cause already won (cancel or natural exit); the timeout
				// is a no-op. We still kill the tree in case the process is still
				// alive, but the recorded reason stays the winner's.
			}
			tree.kill()
		})
	}

	waitCh := make(chan error, 1)
	go func() { waitCh <- waitManagedCommand(cmd) }()

	var waitErr error
	select {
	case waitErr = <-waitCh:
		// normal exit (or the timer's tree.kill already raced wait to completion)
	case <-jobCtx.Done():
		select {
		case reasonCh <- reasonCanceled:
		default:
		}
		if stdinCloser != nil {
			_ = stdinCloser.Close()
		}
		tree.kill()
		waitErr = <-waitCh
	}
	if stdinCloser != nil {
		_ = stdinCloser.Close()
	}
	if timer != nil {
		timer.Stop()
	}
	finishJob(jobId)

	// Drain the winning cause. The channel is buffered to 1 and each writer
	// (timer goroutine, ctx-cancel branch) sends at most once, so at most one
	// value is ever waiting — a single drain suffices. Precedence when both
	// timeout and cancel fire in the same window is FIRST-WRITER-WINS: the
	// buffered channel keeps the first cause, the second writer's non-blocking
	// send is dropped. The timeout goroutine tree-kills regardless, so the
	// process is dead either way; this only picks the reported reason +
	// journal status. If neither fired, the command exited on its own
	// (reasonCompleted).
	cause := reasonCompleted
	select {
	case cause = <-reasonCh:
	default:
	}
	if canceled, ok := waitErr.(interface{ Canceled() bool }); cause == reasonCompleted && ok && canceled.Canceled() {
		cause = reasonCanceled
	}

	var drainMu sync.Mutex
	drained := false
	drainTimer := time.AfterFunc(time.Second, func() {
		drainMu.Lock()
		defer drainMu.Unlock()
		if drained {
			return
		}
		_ = stdoutPipe.Close()
		_ = stderrPipe.Close()
		spec.capture.fail("output descriptors remained open after process exit")
	})
	outResult, errResult := <-outDone, <-errDone
	drainMu.Lock()
	drained = true
	drainMu.Unlock()
	drainTimer.Stop()
	trunc := outResult.truncated || errResult.truncated
	decodeWarning := outResult.warned || errResult.warned

	switch cause {
	case reasonCanceled:
		return execResult{Stdout: stdout.String(), Stderr: stderr.String(), ExitCode: nil, TimedOut: false, Truncated: trunc, DecodeWarning: decodeWarning, RawOutputCaptured: spec.capture != nil, OutputEncoding: "utf8", Reason: reasonCanceled, JobId: jobId}
	case reasonTimedOut:
		return execResult{Stdout: stdout.String(), Stderr: stderr.String(), ExitCode: nil, TimedOut: true, Truncated: trunc, DecodeWarning: decodeWarning, RawOutputCaptured: spec.capture != nil, OutputEncoding: "utf8", Reason: reasonTimedOut, JobId: jobId}
	}
	if waitErr != nil {
		if ee, ok := waitErr.(interface{ ExitCode() int }); ok {
			code := ee.ExitCode()
			return execResult{Stdout: stdout.String(), Stderr: stderr.String(), ExitCode: &code, Truncated: trunc, DecodeWarning: decodeWarning, RawOutputCaptured: spec.capture != nil, OutputEncoding: "utf8", Reason: reasonCompleted, JobId: jobId}
		}
		if errors.Is(waitErr, exec.ErrWaitDelay) && cmd.ProcessState != nil && cmd.ProcessState.Exited() {
			code := cmd.ProcessState.ExitCode()
			return execResult{Stdout: stdout.String(), Stderr: stderr.String(), ExitCode: &code, Truncated: trunc, DecodeWarning: decodeWarning, RawOutputCaptured: spec.capture != nil, OutputEncoding: "utf8", Reason: reasonCompleted, JobId: jobId}
		}
		return execResult{Stdout: stdout.String(), Stderr: stderr.String(), ExitCode: nil, Error: waitErr.Error(), Truncated: trunc, DecodeWarning: decodeWarning, RawOutputCaptured: spec.capture != nil, OutputEncoding: "utf8", Reason: reasonError, JobId: jobId}
	}
	code := 0
	return execResult{Stdout: stdout.String(), Stderr: stderr.String(), ExitCode: &code, Truncated: trunc, DecodeWarning: decodeWarning, RawOutputCaptured: spec.capture != nil, OutputEncoding: "utf8", Reason: reasonCompleted, JobId: jobId}
}

func commandIdentity(b reqBody) (commandId, commandSessionId string) {
	if b.CommandId != nil {
		commandId = strings.TrimSpace(*b.CommandId)
	}
	if b.CommandSessionId != nil {
		commandSessionId = strings.TrimSpace(*b.CommandSessionId)
	}
	return commandId, commandSessionId
}

func withCommandIdentity(result execResult, b reqBody) execResult {
	result.CommandId, result.CommandSessionId = commandIdentity(b)
	return result
}

func commandFields(commandId, commandSessionId string) map[string]any {
	fields := map[string]any{}
	if commandId != "" {
		fields["commandId"] = commandId
	}
	if commandSessionId != "" {
		fields["commandSessionId"] = commandSessionId
	}
	return fields
}

func handleExec(b reqBody, cfg *config, ctx context.Context) (execResult, int) {
	if b.SessionId != nil {
		if errmsg, status := checkSessionAllowlistPolicyForOS(cfg, runtime.GOOS); status != 0 {
			return execResult{Error: errmsg}, status
		}
	}
	if errmsg, status := checkPreResolveAllowlist(cfg, b); status != 0 {
		return execResult{Error: errmsg}, status
	}
	var sessLease *sessionLease
	if b.SessionId != nil {
		sessLease = b.admittedSessionLease
		if sessLease == nil {
			acquired, errPayload, status := acquireSessionAdmission(ctx, cfg, b, "exec", runtime.GOOS, resolveFallbackSessionWait(b))
			if status != 0 {
				msg, _ := errPayload["error"].(string)
				return execResult{Error: msg}, status
			}
			sessLease = acquired
		}
		defer sessLease.Release()
	}
	stdinBytes, hasStdin, stdinErrPayload, stdinStatus := prepareOneShotStdin(b, stringOrDefault(b.SourceEncoding, "auto"))
	if stdinStatus != 0 {
		msg, _ := stdinErrPayload["error"].(string)
		return execResult{Error: msg}, stdinStatus
	}
	spec, errmsg, status := resolveCommand(b)
	if status != 0 {
		return execResult{Error: errmsg}, status
	}
	spec.stdinData = stdinBytes
	spec.hasStdinData = hasStdin

	if sessLease != nil {
		if errmsg, status := prepareSessionCommand(cfg, sessLease.s, b, &spec, runtime.GOOS); status != 0 {
			spec.runCleanup()
			return execResult{Error: errmsg}, status
		}
		defer spec.runCleanup()
	} else {
		cwd, errmsg, status := validateCwdWithConfig(cfg, spec.cwd)
		if status != 0 {
			return execResult{Error: errmsg}, status
		}
		spec.cwd = cwd
		if errmsg, status := checkCommandAllowlist(cfg, b, spec); status != 0 {
			return execResult{Error: errmsg}, status
		}
	}
	timeout := resolveTimeout(b.Timeout)
	// jobId: prefer the caller-supplied one; otherwise mint one so the unified
	// job registry can address this foreground exec even when no commandId is
	// in play. commandId lets /job/cancel address it by audit identity.
	jobId := randHex(16)
	if b.JobId != nil && strings.TrimSpace(*b.JobId) != "" {
		jobId = strings.TrimSpace(*b.JobId)
	}
	commandId, _ := commandIdentity(b)
	if !tryReserveJob(jobId, commandId) {
		return execResult{Error: "jobId is already in flight", JobId: jobId}, http.StatusConflict
	}
	handedToRunCommand := false
	defer func() {
		if !handedToRunCommand {
			releaseJobReservation(jobId)
		}
	}()
	if sessLease != nil && !bindSessionActiveJob(sessLease, jobId, false) {
		return execResult{Error: "session is closed"}, http.StatusConflict
	}
	if cfg != nil && cfg.journal != nil {
		spec.capture = cfg.journal.capture("command", commandId, "foreground")
		if spec.capture != nil && spec.capture.err != nil {
			return execResult{Error: "result collection unavailable: " + spec.capture.err.Error(), Reason: reasonError}, http.StatusServiceUnavailable
		}
	}
	handedToRunCommand = true
	res := runCommand(spec, timeout, ctx, jobId, commandId)
	if sessLease != nil {
		if finStatus := finalizeForegroundSession(cfg, sessLease.s, &spec, &res); finStatus != http.StatusOK {
			return withCommandIdentity(res, b), finStatus
		}
	}
	return withCommandIdentity(res, b), http.StatusOK
}
