package main

import (
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode"
)

// ------------------------------------------------------------------ background jobs

// Background jobs let long-running commands outlive a single exec call.
// Each job runs detached in its own process group (setsid) so kill() takes
// down the whole tree. Output is kept in ring buffers; status returns a tail.

// A prior durable reconciliation may disagree with the observed process exit.
// This is diagnostic information, not a storage failure or a retry obligation.
type bgJournalConflict struct {
	JournalStatus string `json:"journalStatus"`
	ProcessStatus string `json:"processStatus"`
}

type bgJob struct {
	id               string
	commandId        string
	commandSessionId string
	osPid            int
	mode             string // "shell" | "argv"
	command          string
	cwd              string
	runtimeTaskID    string
	retention        string
	ownerId          string
	stopReason       string
	input            *bgInput
	// status vocabulary: running | done | canceled | timed_out. A canceled or
	// timed-out job keeps that terminal status (set by killBgTree) rather than
	// collapsing to "done"; the wait goroutine only records exit info on top of
	// it. This is what stops cancel/timeout from being reported as a normal exit.
	status       string
	exitCode     *int
	stdout       *ringBuf
	stderr       *ringBuf
	started      time.Time
	ended        time.Time
	tree         *processTree
	timeoutTimer *time.Timer // guarded by bgMu
	leaseTimer   *time.Timer // guarded by bgMu
	// done is set true ONLY at the very end of the wait goroutine, after the
	// durable journal row has been finalized. It is the gate for the bounded
	// background retention reaper (reapFinishedBackground): a job is evictable
	// once both its process has exited AND its journal finish has landed, so
	// the durable record is never lost and the in-memory tail/cache can be
	// freed without breaking a late replay/status by commandId.
	done            bool
	persistMu       sync.Mutex         // serializes terminal journal retries; acquire before bgMu
	pendingFinish   func() error       // guarded by bgMu
	journalError    string             // guarded by bgMu
	journalConflict *bgJournalConflict // immutable once published; guarded by bgMu
	// cj/cjh hold the durable command-journal row opened by /bg/start so the
	// wait goroutine — the true process-exit path — can finish it with the
	// correct terminal status (done/canceled/timed_out). The HTTP handler does
	// NOT finish the row at start-return: at that point the command has only
	// been launched, not completed, so finishing as "succeeded" would lie about
	// a job that is later canceled or times out. nil when the journal is
	// disabled or on a start-time failure (already finished as "failed").
	cj            *commandJournal
	cjh           *journalHandle
	mutationLease *mutationLease // immutable once published; released before job.done = true
}

const (
	maxBgTailBytes          int64 = 64 << 20
	bgTerminalInlineMax     int64 = 24 << 10
	bgTerminalStdoutTail          = 6 << 10
	bgTerminalStderrTail          = 4 << 10
	bgTerminalStderrHeadMax       = 2 << 10
)

var (
	bgMu                 sync.Mutex
	bgJobs               = map[string]*bgJob{}
	bgStartingCount      int
	bgTailBytes          atomic.Int64
	maxRunningBackground = 64
	bgWaitGroup          sync.WaitGroup
)

func waitBgDrain(timeout time.Duration) {
	done := make(chan struct{})
	go func() {
		bgWaitGroup.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(timeout):
	}
}

func getBg(id string) *bgJob {
	bgMu.Lock()
	defer bgMu.Unlock()
	return bgJobs[id]
}

// killBgTree tree-kills a running background job and marks its terminal
// status. `status` is the terminal cause: "canceled" (explicit /bg/kill,
// /job/cancel, or agent shutdown) or "timed_out" (auto-timeout). It is
// idempotent: a second call on an already-terminal job is a no-op (the caller
// still observes the current status). Platform-specific: setsid group SIGKILL
// on unix, TerminateJobObject on windows.
func killBgTree(id, status string) {
	bgMu.Lock()
	job, ok := bgJobs[id]
	if !ok {
		bgMu.Unlock()
		return
	}
	tree := killBgTreeLocked(job, status)
	bgMu.Unlock()
	if tree != nil {
		tree.kill()
	}
}

// killBgTreeLocked does the killBgTree work for an already-resolved job.
// Caller MUST hold bgMu. It only transitions a still-running job to the
// terminal cause and snapshots the tree (the actual tree.kill happens outside
// the lock, matching the original killBgTree shape); a second call on an
// already-terminal job is a no-op. Splitting the lookup from the kill lets
// handleBgKill resolve existence + transition + read the resulting status in
// a single critical section (the MAJOR-1 race fix: previously it read
// job.status unlocked after the kill, racing the wait goroutine's write).
func killBgTreeLocked(job *bgJob, status string) *processTree {
	if job.status != "running" {
		return nil
	}
	job.status = status
	if job.timeoutTimer != nil {
		job.timeoutTimer.Stop()
		job.timeoutTimer = nil
	}
	if job.input != nil {
		bgWaitGroup.Add(1)
		go func(in *bgInput) {
			defer bgWaitGroup.Done()
			in.close()
		}(job.input)
	}
	tree := job.tree
	return tree
}

// killAllBg tree-kills every running background job (called on agent shutdown
// so setsid'd children do not survive as orphans after a restart). Foreground
// exec runs synchronously inside its request handler, so at shutdown none are
// in flight; background jobs are the long-lived ones that must be reaped.
// Shutdown is an operator-initiated stop, so the terminal status is canceled.
func killAllBg() {
	bgMu.Lock()
	ids := make([]string, 0, len(bgJobs))
	for id, j := range bgJobs {
		if j.status == "running" {
			ids = append(ids, id)
		}
	}
	bgMu.Unlock()
	for _, id := range ids {
		killBgTree(id, "canceled")
	}
}

var bgStdinPipe = commandStdinPipe

func handleBgStart(b reqBody, cfg *config, bgJournalHandle *journalHandle) (map[string]any, int) {
	res, status, _ := handleBgStartWithLease(b, cfg, bgJournalHandle, nil)
	return res, status
}

func handleBgStartWithLease(b reqBody, cfg *config, bgJournalHandle *journalHandle, lease *mutationLease) (map[string]any, int, bool) {
	if err := retryPendingBgJournals(); err != nil {
		return map[string]any{"error": err.Error(), "errorCode": "bg_journal_unavailable"}, http.StatusServiceUnavailable, false
	}
	if errmsg, status := checkPreResolveAllowlist(cfg, b); status != 0 {
		return map[string]any{"error": errmsg}, status, false
	}
	spec, errmsg, status := resolveCommand(b)
	if status != 0 {
		return map[string]any{"error": errmsg}, status, false
	}
	cwd, errmsg, status := validateCwdWithConfig(cfg, spec.cwd)
	if status != 0 {
		return map[string]any{"error": errmsg}, status, false
	}
	spec.cwd = cwd
	if errmsg, status := checkCommandAllowlist(cfg, b, spec); status != 0 {
		return map[string]any{"error": errmsg}, status, false
	}
	source := spec.sourceEncoding
	if source == "" {
		source = "auto"
	}
	if b.SourceEncoding != nil {
		source = *b.SourceEncoding
	}
	outRing, err := newBgTextRing(1<<20, source)
	if err != nil {
		return map[string]any{"errorCode": "invalid_source_encoding", "error": err.Error()}, http.StatusBadRequest, false
	}
	errRing, err := newBgTextRing(1<<20, source)
	if err != nil {
		return map[string]any{"errorCode": "invalid_source_encoding", "error": err.Error()}, http.StatusBadRequest, false
	}
	outRing.budget, outRing.budgetMax = &bgTailBytes, maxBgTailBytes
	errRing.budget, errRing.budgetMax = &bgTailBytes, maxBgTailBytes
	retention := "manual"
	if b.Retention != nil {
		retention = *b.Retention
	}
	if retention != "auto" && retention != "manual" {
		return map[string]any{"errorCode": "invalid_retention"}, 400, false
	}
	owner := ""
	if b.OwnerId != nil {
		owner = *b.OwnerId
	}
	if len(owner) > 128 || strings.IndexFunc(owner, unicode.IsControl) >= 0 || retention == "auto" && owner == "" {
		return map[string]any{"errorCode": "invalid_retention_owner"}, 400, false
	}

	bgMu.Lock()
	runningCount := bgStartingCount
	for _, existing := range bgJobs {
		if existing.status == "running" {
			runningCount++
		}
	}
	if runningCount >= maxRunningBackground {
		bgMu.Unlock()
		return map[string]any{"error": "too many running background jobs", "errorCode": "bg_capacity_exhausted"}, http.StatusTooManyRequests, false
	}
	bgStartingCount++
	bgMu.Unlock()
	committed := false
	defer func() {
		if !committed {
			bgMu.Lock()
			bgStartingCount--
			bgMu.Unlock()
		}
	}()

	id := randHex(16)
	commandId, commandSessionId := commandIdentity(b)
	job := &bgJob{
		id:               id,
		commandId:        commandId,
		commandSessionId: commandSessionId,
		mode:             spec.mode,
		command:          spec.program,
		cwd:              cwd,
		runtimeTaskID:    b.runtimeTaskID,
		retention:        retention,
		ownerId:          owner,
		status:           "running",
		stdout:           outRing,
		stderr:           errRing,
		started:          time.Now(),
	}
	cmd := buildCmd(spec)
	defer abandonManagedCommandPreparation(cmd)
	if b.Stdin != nil && *b.Stdin {
		writer, pipeErr := bgStdinPipe(cmd)
		if pipeErr != nil {
			return map[string]any{"error": "stdin pipe: " + pipeErr.Error()}, 500, false
		}
		job.input = newBgInput(writer, source)
	}
	capture := cfg.journal.capture("command", commandId, "background")
	if capture != nil && capture.err != nil {
		if job.input != nil {
			job.input.close()
		}
		return map[string]any{"error": "result collection unavailable: " + capture.err.Error(), "errorCode": "result_store_unavailable"}, http.StatusServiceUnavailable, false
	}
	outBuf := newBufferedCaptureWriter(capture, "stdout", resultChunkBytes, 200*time.Millisecond)
	errBuf := newBufferedCaptureWriter(capture, "stderr", resultChunkBytes, 200*time.Millisecond)
	cmd.Stdout = bgOutputWriter{live: job.stdout, raw: outBuf}
	cmd.Stderr = bgOutputWriter{live: job.stderr, raw: errBuf}
	if err := startManagedCommand(cmd); err != nil {
		outBuf.Close()
		errBuf.Close()
		if job.input != nil {
			job.input.close()
		}
		return map[string]any{"error": "failed to start: " + err.Error()}, http.StatusInternalServerError, false
	}
	job.osPid = cmd.Process.Pid
	tree, treeErr := newProcessTree(cmd)
	if treeErr != nil {
		// Could not bind a tree handle: kill the started process and surface
		// the error so the caller does not get an un-killable job.
		_ = cmd.Process.Kill()
		_ = waitManagedCommand(cmd)
		outBuf.Close()
		errBuf.Close()
		job.stdout.Reset()
		job.stderr.Reset()
		if job.input != nil {
			job.input.close()
		}
		return map[string]any{"error": "process tree binding failed: " + treeErr.Error()}, http.StatusInternalServerError, false
	}
	job.tree = tree
	if cfg != nil && cfg.journal != nil && cmd.Process != nil && cmd.Process.Pid > 0 {
		if err := cfg.journal.recordPID(bgJournalHandle, job.osPid); err != nil {
			fmt.Fprintf(os.Stderr, "[node-agent] bg command journal recordPID failed: %v\n", err)
		}
	}
	if job.input != nil {
		bgWaitGroup.Add(1)
		go func(in *bgInput) {
			defer bgWaitGroup.Done()
			in.run()
		}(job.input)
	}
	// The journal row was opened by the HTTP wrapper (commandJournalBegin /
	// beginRunning) before calling handleBgStart, and the wrapper passes its
	// handle here. We stash it on the job so the wait goroutine — the true
	// process-exit path — can finish it with the correct terminal status. The
	// wrapper does NOT finish the row on a 200; only on a start-time failure.
	// See the /bg/start handler for the rationale.
	job.cj = cfg.journal
	job.cjh = bgJournalHandle
	job.mutationLease = lease
	timeout := resolveTimeout(b.Timeout)
	holdDur := resolveLeaseHoldDuration(b.LeaseHoldMs)
	// Attach bgId to the mutation lease BEFORE acquiring bgMu or starting
	// leaseTimer / spawning the wait goroutine so a short leaseHoldMs or fast
	// process exit can never race AttachBgID or corrupt the next waiter's holder,
	// and we never nest mq.mu inside bgMu.
	if lease != nil {
		lease.AttachBgID(id)
	}
	bgMu.Lock()
	if b.Timeout != nil && *b.Timeout > 0 {
		job.timeoutTimer = time.AfterFunc(timeout, func() { killBgTree(id, "timed_out") })
	}
	if lease != nil && holdDur > 0 {
		job.leaseTimer = time.AfterFunc(holdDur, func() { lease.Release() })
	}
	bgJobs[id] = job
	bgStartingCount--
	committed = true
	bgMu.Unlock()
	// Register in the unified job table so /job/cancel and /job/status can
	// address this background command too. The bg job owns its own tree; the
	// registry keeps a pointer to the bgJob so status can return the
	// stdout/stderr tail. No ctx cancel for background (it has no foreground
	// handler to signal); cancel goes through tree.kill() + killBgTree().
	registerJob(id, commandId, tree, nil, job)

	bgWaitGroup.Add(1)
	go waitBgJob(cmd, job, tree, lease, outBuf, errBuf)

	response := map[string]any{
		"bgId":      id,
		"osPid":     job.osPid,
		"jobId":     id,
		"status":    "running",
		"mode":      spec.mode,
		"command":   spec.program,
		"cwd":       cwd,
		"startedAt": job.started,
		"stdin":     job.input != nil,
		"retention": job.retention,
		"ownerId":   job.ownerId,
		"taskId":    job.runtimeTaskID,
	}
	for key, value := range commandFields(commandId, commandSessionId) {
		response[key] = value
	}
	return response, http.StatusOK, lease != nil
}

func waitBgJob(cmd *exec.Cmd, job *bgJob, tree *processTree, lease *mutationLease, outBuf, errBuf *bufferedCaptureWriter) {
	defer bgWaitGroup.Done()
	defer lease.Release()
	id := job.id
	waitErr := waitManagedCommand(cmd)
	outBuf.Close()
	errBuf.Close()
	if job.input != nil {
		job.input.close()
	}
	job.stdout.closeText()
	job.stderr.closeText()
	bgMu.Lock()
	if job.timeoutTimer != nil {
		job.timeoutTimer.Stop()
		job.timeoutTimer = nil
	}
	if job.leaseTimer != nil {
		job.leaseTimer.Stop()
		job.leaseTimer = nil
	}
	tree.close()
	job.ended = time.Now()
	// Determine terminal status. The bg command vocabulary is:
	//   done       — exited on its own (success or non-zero)
	//   canceled   — reaped by an explicit cancel (/bg/kill, /job/cancel)
	//   timed_out  — reaped by the auto-timeout
	// A job already marked canceled/timed_out by killBgTree keeps that
	// terminal status; we only record exit info on top of it. This is what
	// stops a canceled or timed-out background job from being reported as
	// "done" (the old code collapsed every killed branch onto "done").
	var exitCode *int
	var canceled interface{ Canceled() bool }
	if job.status == "running" && errors.As(waitErr, &canceled) && canceled.Canceled() {
		job.status = "canceled"
	}
	var stopped interface{ StopReason() string }
	if errors.As(waitErr, &stopped) {
		job.stopReason = stopped.StopReason()
	}
	switch {
	case waitErr == nil && job.status == "running":
		job.status = "done"
		c := 0
		exitCode = &c
	case errors.Is(waitErr, exec.ErrWaitDelay) && job.status == "running":
		// A detached grandchild held stdout/stderr open past cmd.WaitDelay,
		// so Wait returned ErrWaitDelay even though the direct child had
		// already exited. Recover the child's actual exit status when
		// available so a clean exit 0 is recorded as succeeded.
		if cmd.ProcessState != nil && cmd.ProcessState.Exited() {
			c := cmd.ProcessState.ExitCode()
			exitCode = &c
			if c == 0 {
				waitErr = nil
			}
		}
		job.status = "done"
	case job.status == "running":
		// Exited with an error on its own, not killed: keep "done" for a
		// natural (possibly non-zero) exit and capture the exit code.
		var ee interface{ ExitCode() int }
		if errors.As(waitErr, &ee) {
			c := ee.ExitCode()
			exitCode = &c
		}
		job.status = "done"
	default:
		// canceled or timed_out: preserve the terminal status set by
		// killBgTree. The kill is SIGKILL/TerminateJobObject, so there is
		// no meaningful child exit code — leave it nil.
		exitCode = nil
	}
	job.exitCode = exitCode
	// Snapshot everything the journal finish needs under the same lock that
	// resolved the terminal status, so the row's status cannot drift from
	// the bgJob's status between unlock and the finish call.
	finalStatus := job.status
	stopReason := job.stopReason
	cj, jh := job.cj, job.cjh
	bgMu.Unlock()
	finishJob(id)
	// The HTTP handler only opened the journal row in a single transaction
	// (commandJournalBegin / beginRunning); it did NOT finish it at start-return,
	// because at that point the command had merely launched. This is the true
	// process-exit path, so it owns the terminal journal finish with the correct
	// status (succeeded/failed/canceled/timed_out), exit code, and timed_out flag.
	// /job/cancel and /bg/kill are operational signals that do not open
	// their own journal row — the cancel is recorded here via the terminal
	// status they left on the bgJob.
	completeBgJournal(job, func() error {
		if cj == nil || jh == nil {
			return nil
		}
		jStatus := journalBgStatus(finalStatus, exitCode)
		payload := map[string]any{"bgId": id, "jobId": id, "commandId": job.commandId, "commandSessionId": job.commandSessionId, "status": finalStatus, "exitCode": exitCode, "stdout": job.stdout.Tail(4096), "stderr": job.stderr.Tail(4096), "outputTruncated": job.stdout.WasTruncated() || job.stderr.WasTruncated()}
		payload["outputEncoding"], payload["rawOutputCaptured"] = "utf8", true
		if stopReason != "" {
			payload["stopReason"] = stopReason
		}
		if err := cj.finish(jh, jStatus, payload, exitCode, finalStatus == "timed_out", bgExitError(finalStatus, waitErr)); err != nil {
			var conflict *journalTerminalConflict
			if !errors.As(err, &conflict) {
				return err
			}
		}
		row, err := cj.commandStatus(job.commandId)
		if err != nil {
			return err
		}
		if row["status"] != jStatus {
			persisted, _ := row["status"].(string)
			switch persisted {
			case "succeeded", "failed", "canceled", "timed_out":
				// Reconcile already durably finalized this command. Keep that
				// decision and expose the differing process result, but do not
				// poison global BG admission with an unresolvable write retry.
				bgMu.Lock()
				job.journalConflict = &bgJournalConflict{JournalStatus: persisted, ProcessStatus: jStatus}
				bgMu.Unlock()
			default:
				return fmt.Errorf("journal completion is not durable: %v", row["status"])
			}
		}
		return nil
	})
}

func handleBgStatus(b reqBody) (map[string]any, int) {
	if hasPendingBgJournals() {
		ensureBgJournalRetryLoop()
	}
	if b.BgId == nil || *b.BgId == "" {
		return map[string]any{"error": "bgId is required"}, http.StatusBadRequest
	}
	job := getBg(*b.BgId)
	if job == nil {
		return map[string]any{"error": "unknown job: " + *b.BgId}, http.StatusNotFound
	}
	// Snapshot the fields the wait goroutine mutates (status/exitCode/ended)
	// under bgMu. Reading them without the lock races the wait goroutine's
	// writes — the same shared-state hazard the process-lifecycle review
	// flagged for runCommand; bgJob fields are no different. The immutable
	// fields (id/osPid/command/commandId/commandSessionId/started) are written
	// once before the job is published to bgJobs, so they are safe to read
	// outside the lock.
	bgMu.Lock()
	status := job.status
	exitCode := job.exitCode
	ended := job.ended
	journalError := job.journalError
	journalConflict := job.journalConflict
	stopReason := job.stopReason
	done := job.done
	bgMu.Unlock()
	runningMs := time.Since(job.started).Milliseconds()
	if !ended.IsZero() {
		runningMs = ended.Sub(job.started).Milliseconds()
	}
	const runningTail = 4 * 1024
	stdoutTextBytes, stderrTextBytes := job.stdout.textBytes(), job.stderr.textBytes()
	outputTruncated := job.stdout.WasTruncated() || job.stderr.WasTruncated()
	var stdoutTail, stderrTail, stdoutHead, stderrHead string
	if status != "running" && done {
		if !outputTruncated && stdoutTextBytes+stderrTextBytes <= bgTerminalInlineMax {
			stdoutTail = job.stdout.Tail(int(bgTerminalInlineMax))
			stderrTail = job.stderr.Tail(int(bgTerminalInlineMax))
		} else {
			stdoutTail = job.stdout.Tail(bgTerminalStdoutTail)
			stderrTail = job.stderr.Tail(bgTerminalStderrTail)
			if stdoutOmitted := stdoutTextBytes - int64(len(stdoutTail)); stdoutOmitted > 0 {
				if head := job.stdout.Head(min(bgHeadPreviewBytes, int(stdoutOmitted))); head != "" {
					stdoutHead = head
				}
			}
			if stderrOmitted := stderrTextBytes - int64(len(stderrTail)); stderrOmitted > 0 {
				if head := job.stderr.Head(min(bgTerminalStderrHeadMax, int(stderrOmitted))); head != "" {
					stderrHead = head
				}
			}
		}
	} else {
		stdoutTail, stderrTail = job.stdout.Tail(runningTail), job.stderr.Tail(runningTail)
	}
	response := map[string]any{
		"bgId":            job.id,
		"osPid":           job.osPid,
		"command":         job.command,
		"status":          status,
		"exitCode":        exitCode,
		"runningMs":       runningMs,
		"startedAt":       job.started,
		"endedAt":         ended,
		"stdout":          stdoutTail,
		"stderr":          stderrTail,
		"stdoutBytes":     job.stdout.Len(),
		"stderrBytes":     job.stderr.Len(),
		"stdoutTextBytes": stdoutTextBytes,
		"stderrTextBytes": stderrTextBytes,
		"tailTruncated":   stdoutTextBytes > int64(len(stdoutTail)) || stderrTextBytes > int64(len(stderrTail)),
		"outputTruncated": outputTruncated,
		"stdin":           job.input != nil,
		"retention":       job.retention,
		"ownerId":         job.ownerId,
		"taskId":          job.runtimeTaskID,
		"input":           job.input.snapshot(),
		"finalizing":      status != "running" && !done,
	}
	if stdoutHead != "" {
		response["stdoutHead"] = stdoutHead
	}
	if stderrHead != "" {
		response["stderrHead"] = stderrHead
	}
	if journalConflict != nil {
		response["journalConflict"] = journalConflict
	}
	if stopReason != "" {
		response["stopReason"] = stopReason
	}
	if journalError != "" {
		response["journalError"] = journalError
		response["journalPending"] = true
	}
	for key, value := range commandFields(job.commandId, job.commandSessionId) {
		response[key] = value
	}
	if job.cj != nil {
		if terminal := job.cj.storedEnvelope("command", job.commandId, nil); terminal != nil {
			if value, ok := terminal.(map[string]any); ok {
				for _, key := range []string{"resultRef", "resultMode", "resultBytes", "resultState", "captureComplete"} {
					response[key] = value[key]
				}
			}
		}
	}
	return response, http.StatusOK
}

func handleBgKill(b reqBody) (map[string]any, int) {
	if b.BgId == nil || *b.BgId == "" {
		return map[string]any{"error": "bgId is required"}, http.StatusBadRequest
	}
	// Resolve existence, transition running→canceled, and read the resulting
	// status in a SINGLE bgMu critical section. The wait goroutine writes
	// bgJob.status after cmd.Wait() returns; the original code read job.status
	// unlocked after killBgTree, which was a data race with that write and let
	// the response status drift between the unlock and the read. By
	// transition + snapshot under one lock we observe the terminal state that
	// the kill (or the concurrently-racing wait goroutine) actually landed, so
	// the response status is consistent with the persisted terminal status.
	// The actual tree.kill happens after the unlock, matching killBgTree.
	bgMu.Lock()
	job, ok := bgJobs[*b.BgId]
	if !ok {
		bgMu.Unlock()
		return map[string]any{"error": "unknown job: " + *b.BgId}, http.StatusNotFound
	}
	tree := killBgTreeLocked(job, "canceled")
	status := job.status
	bgMu.Unlock()
	if tree != nil {
		tree.kill()
	}
	return map[string]any{"killed": true, "bgId": *b.BgId, "status": status}, http.StatusOK
}

func handleBgList(b reqBody) (map[string]any, int) {
	if hasPendingBgJournals() {
		ensureBgJournalRetryLoop()
	}
	bgMu.Lock()
	defer bgMu.Unlock()
	type row struct {
		BgId             string     `json:"bgId"`
		OsPid            int        `json:"osPid"`
		Command          string     `json:"command"`
		CommandId        string     `json:"commandId,omitempty"`
		CommandSessionId string     `json:"commandSessionId,omitempty"`
		Status           string     `json:"status"`
		ExitCode         *int       `json:"exitCode"`
		Started          time.Time  `json:"startedAt"`
		Ended            *time.Time `json:"endedAt"`
		Stdin            bool       `json:"stdin"`
		Retention        string     `json:"retention"`
	}
	rows := make([]row, 0, len(bgJobs))
	for _, j := range bgJobs {
		var ended *time.Time
		if !j.ended.IsZero() {
			e := j.ended
			ended = &e
		}
		rows = append(rows, row{BgId: j.id, OsPid: j.osPid, Command: j.command, CommandId: j.commandId, CommandSessionId: j.commandSessionId, Status: j.status, ExitCode: j.exitCode, Started: j.started, Ended: ended, Stdin: j.input != nil, Retention: j.retention})
	}
	return map[string]any{"jobs": rows}, http.StatusOK
}
