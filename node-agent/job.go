package main

import (
	"context"
	"net/http"
	"strings"
	"sync"
	"time"
)

// job.go — unified in-flight job registry for foreground exec, session-exec,
// argv, and background commands.
//
// Why a separate registry: background jobs already live in bgJobs (with a
// ring-buffered stdout/stderr and a Wait goroutine). Foreground exec runs
// synchronously inside its HTTP handler, owns its own *processTree, and has no
// bgJob row. To let /job/cancel and /job/status address ANY in-flight command
// uniformly — whether foreground or background — we register a lightweight
// inFlightJob here keyed by BOTH jobId (the randHex assigned at start) and
// commandId (the audit identity from the request). Foreground handlers
// register on Start and unregister on return; background handlers register on
// start and keep the entry for status after completion.
//
// /job/cancel and /job/status are NON-serialized (like /bg/status): they must
// bypass the per-node command lane so a cancel is never blocked behind the very
// exec it is cancelling. They do NOT open their own command-journal row — the
// owning exec/bg-start handler already did, and an operational signal on an
// already-journaled command should not create a parallel audit row.

// inFlightJob is the unified handle for one running (or recently finished)
// command. For background jobs, `bg` points at the full bgJob so status can
// return its stdout/stderr tail; for foreground jobs, bg is nil and only the
// tree + cancel + status fields are used.
type inFlightJob struct {
	id         string // jobId assigned at start (== bgJob.id for bg jobs)
	commandId  string
	tree       *processTree       // nil if tree binding failed or job already finished
	cancel     context.CancelFunc // foreground only: cancels the runCommand ctx so it reports reasonCanceled
	canceled   bool
	finished   bool
	finishTime time.Time
	bg         *bgJob // non-nil for background jobs
	// bgDone is set ONLY after the background job's process has exited AND its
	// durable command-journal row has been finalized (see finishBgJob). It is
	// the eviction gate for background jobs: reapFinishedBackgroundLocked only
	// reaps jobs that are finished && bgDone, so a job is never dropped from the
	// registry while its journal finish is still pending (which would lose the
	// durable terminal record and break a late replay/status by commandId).
	bgDone bool
}

var (
	jobMu  sync.Mutex
	jobs   = map[string]*inFlightJob{} // by jobId
	jobsCI = map[string]*inFlightJob{} // by commandId (first writer wins on collision)
)

// tryReserveJob atomically claims jobId in the unified registry before a
// foreground command spawns, rejecting concurrent reuse of an active jobId.
func tryReserveJob(id, commandId string) bool {
	if id == "" {
		return false
	}
	jobMu.Lock()
	defer jobMu.Unlock()
	if existing, ok := jobs[id]; ok && !existing.finished {
		return false
	}
	j := &inFlightJob{id: id, commandId: commandId}
	jobs[id] = j
	if commandId != "" {
		if _, dup := jobsCI[commandId]; !dup {
			jobsCI[commandId] = j
		}
	}
	return true
}

// releaseJobReservation cleans up an unattached tryReserveJob placeholder when
// command setup or spawn fails before registerJob attaches a live process tree.
func releaseJobReservation(id string) {
	if id == "" {
		return
	}
	jobMu.Lock()
	defer jobMu.Unlock()
	if j, ok := jobs[id]; ok && !j.finished && j.tree == nil && j.bg == nil && j.cancel == nil {
		delete(jobs, id)
		if j.commandId != "" {
			if cur, ok := jobsCI[j.commandId]; ok && cur == j {
				delete(jobsCI, j.commandId)
			}
		}
	}
}

// registerJob adds an in-flight job under both its jobId and commandId (or
// attaches tree/cancel/bg onto an existing tryReserveJob reservation). It is
// called right after the process tree is bound (so cancel has a tree to kill)
// and the owning handler is responsible for calling finishJob when it returns.
// `cancel` (foreground only) lets /job/cancel propagate into runCommand as a
// ctx cancellation so the exec reports reasonCanceled rather than dying as an
// unexplained killed process. A collision on commandId (the same commandId
// reused for a second in-flight command) keeps the FIRST registration: the
// second caller is registered by id only, which is fine because commandId reuse
// for overlapping commands is itself a client bug the journal already rejects.
func registerJob(id, commandId string, tree *processTree, cancel context.CancelFunc, bg *bgJob) bool {
	var (
		ciOK        = true
		wasCanceled bool
	)
	jobMu.Lock()
	if existing, ok := jobs[id]; ok && !existing.finished {
		existing.tree = tree
		existing.cancel = cancel
		existing.bg = bg
		if existing.commandId == "" && commandId != "" {
			existing.commandId = commandId
		}
		if commandId != "" {
			if cur, dup := jobsCI[commandId]; dup && cur != existing {
				ciOK = false
			} else {
				jobsCI[commandId] = existing
			}
		}
		wasCanceled = existing.canceled
	} else {
		j := &inFlightJob{id: id, commandId: commandId, tree: tree, cancel: cancel, bg: bg}
		jobs[id] = j
		if commandId != "" {
			if _, dup := jobsCI[commandId]; dup {
				ciOK = false
			} else {
				jobsCI[commandId] = j
			}
		}
	}
	reapFinishedForegroundLocked()
	reapFinishedBackgroundLocked()
	jobMu.Unlock()

	if wasCanceled {
		if cancel != nil {
			cancel()
		}
		if bg != nil {
			bgMu.Lock()
			bTree := killBgTreeLocked(bg, "canceled")
			bgMu.Unlock()
			if bTree != nil {
				bTree.kill()
			} else if tree != nil {
				tree.kill()
			}
		} else if tree != nil {
			tree.kill()
		}
	}
	return ciOK
}

// finishJob marks a job finished (so cancel becomes idempotent) and drops the
// process-tree reference (foreground jobs close their own tree via defer). The
// commandId index entry is retained so a late /job/status by commandId still
// resolves; entries are eventually reaped when a new job reuses the id.
func finishJob(id string) {
	jobMu.Lock()
	defer jobMu.Unlock()
	if j, ok := jobs[id]; ok {
		j.finished = true
		j.finishTime = time.Now()
		j.tree = nil
	}
}

// finishBgJob marks a background job's unified registry entry finished-after-
// journal. It is called from the background wait goroutine ONLY AFTER the
// durable command-journal row has been finalized, so the registry's bgDone flag
// is the contract that "the durable record is safe and the in-memory entry may
// be evicted." Idempotent. Caller must NOT hold jobMu or bgMu.
func finishBgJob(id string) {
	jobMu.Lock()
	defer jobMu.Unlock()
	if j, ok := jobs[id]; ok && j.bg != nil {
		j.bgDone = true
		// Trim now that a new background job has completed and become
		// evictable, so the cap is enforced on completion (not only on the
		// next registration).
		reapFinishedBackgroundLocked()
	}
}

// maxFinishedForeground caps how many completed foreground jobs the registry
// retains for late idempotent cancels/status. Well above realistic in-flight
// concurrency; bounded so a long-lived agent does not leak.
const maxFinishedForeground = 512

// maxFinishedBackground caps how many COMPLETED background jobs (process exited
// AND journal-finalized) the registry retains as queryable in-memory rows. Each
// finished bg job keeps its bgJob (status/exit) plus ~2x1MB of retained
// stdout/stderr output cache; without a cap a long-lived agent that launches
// many short bg commands would grow bgJobs and the output caches without bound
// (MAJOR-3). The cap is bounded and interpretable; a client that needs history
// older than the in-memory window uses the durable command journal
// (/command/status by commandId), which is never affected by this reaping.
//
// The reaper only evicts jobs that are finished && bgDone (journal finalized),
// so a running task, a just-exited task whose journal finish is still pending,
// or a task whose commandId is still within the recent-terminal window is never
// dropped. This preserves the short-window idempotent cancel/status/replay
// contract: a duplicate cancel or a status poll on a recently-finished job
// still resolves in-memory and returns 200 + the terminal status rather than
// 404.
var maxFinishedBackground = 256

// reapFinishedForeground trims finished foreground entries (bg==nil) to the cap,
// evicting oldest by finishTime. Called from registerJob so the registry is
// trimmed opportunistically on each new registration without a separate timer.
// Caller MUST hold jobMu.
func reapFinishedForegroundLocked() {
	finished := 0
	for _, j := range jobs {
		if j.bg == nil && j.finished {
			finished++
		}
	}
	if finished <= maxFinishedForeground {
		return
	}
	// Evict the oldest finished-foreground entries until back under the cap.
	// finishTime is zero until finishJob sets it, but finishJob is always
	// called before reap observes finished==true, so the time is populated.
	type ev struct {
		id string
		ts time.Time
	}
	cands := make([]ev, 0, finished)
	for id, j := range jobs {
		if j.bg == nil && j.finished {
			cands = append(cands, ev{id, j.finishTime})
		}
	}
	// simple selection: drop the (finished - cap) oldest.
	drop := finished - maxFinishedForeground
	for n := 0; n < drop; n++ {
		var oldest int = -1
		for i := range cands {
			if cands[i].id == "" {
				continue
			}
			if oldest == -1 || cands[i].ts.Before(cands[oldest].ts) {
				oldest = i
			}
		}
		if oldest == -1 {
			break
		}
		id := cands[oldest].id
		if j, ok := jobs[id]; ok {
			delete(jobs, id)
			if j.commandId != "" {
				if cur, ok := jobsCI[j.commandId]; ok && cur == j {
					delete(jobsCI, j.commandId)
				}
			}
		}
		cands[oldest].id = "" // mark consumed
	}
}

// reapFinishedBackgroundLocked trims COMPLETED background entries (bg!=nil,
// finished, bgDone — i.e. process exited AND durable journal row finalized)
// to maxFinishedBackground, evicting the oldest by finishTime. Called from
// registerJob/finishBgJob so the registry is trimmed opportunistically on each
// new bg registration or completion, without a separate timer.
//
// Safety contract (MAJOR-2/MAJOR-3):
//   - Only finished && bgDone jobs are candidates. A running task, a task
//     whose process has exited but whose journal finish is still pending, or
//     any task still within the recent-terminal retention window is NEVER
//     evicted, so in-flight cancel/status/replay and the durable reconcile
//     path are never broken.
//   - On eviction, the bgJob's output caches are released (bgJob.stdout/
//     stderr Reset) and the bgJob is dropped from bgJobs, so the ~2x1MB ring
//     buffers do not linger; the unified jobs/jobsCI index entries are removed
//     in the same pass, keeping the two indexes consistent. A late /bg/kill or
//     /bg/status on an evicted id then returns 404 (the durable record in the
//     command journal, not the in-memory row, is the source of truth for old
//     history).
//
// Lock order: the caller holds jobMu. This function briefly takes bgMu NESTED
// under jobMu to mutate bgJobs/release caches. That order (jobMu -> bgMu) is
// safe because no path in the process ever takes bgMu and then jobMu while
// holding bgMu: the bg wait goroutine releases bgMu before calling
// finishJob/finishBgJob (jobMu), and cancelJob releases jobMu before taking
// bgMu via killBgTree. So nesting jobMu->bgMu here cannot deadlock.
func reapFinishedBackgroundLocked() {
	type ev struct {
		id string
		ts time.Time
		bg *bgJob
	}
	cands := make([]ev, 0, 8)
	for id, j := range jobs {
		if j.bg != nil && j.finished && j.bgDone {
			cands = append(cands, ev{id, j.finishTime, j.bg})
		}
	}
	if len(cands) <= maxFinishedBackground {
		return
	}
	// Drop the (len - cap) oldest finished-background entries. finishTime is
	// populated by finishJob before bgDone can ever be set (finishJob runs
	// before the journal finish which gates bgDone), so every candidate has a
	// usable ordering timestamp.
	drop := len(cands) - maxFinishedBackground
	type eviction struct {
		id string
		bg *bgJob
	}
	evicted := make([]eviction, 0, drop)
	for n := 0; n < drop; n++ {
		var oldest int = -1
		for i := range cands {
			if cands[i].id == "" {
				continue
			}
			if oldest == -1 || cands[i].ts.Before(cands[oldest].ts) {
				oldest = i
			}
		}
		if oldest == -1 {
			break
		}
		id := cands[oldest].id
		if j, ok := jobs[id]; ok {
			delete(jobs, id)
			if j.commandId != "" {
				if cur, ok := jobsCI[j.commandId]; ok && cur == j {
					delete(jobsCI, j.commandId)
				}
			}
			evicted = append(evicted, eviction{id, cands[oldest].bg})
		}
		cands[oldest].id = "" // mark consumed
	}
	if len(evicted) == 0 {
		return
	}
	// Release the evicted bgJobs' output caches and drop them from bgJobs.
	// bgMu is taken nested under jobMu (see the lock-order note above). The
	// bgJob pointers were captured under jobMu and stay valid for the cache
	// release even though the jobs-map entries are already gone.
	bgMu.Lock()
	for _, e := range evicted {
		if e.bg.stdout != nil {
			e.bg.stdout.Reset()
		}
		if e.bg.stderr != nil {
			e.bg.stderr.Reset()
		}
		delete(bgJobs, e.id)
	}
	bgMu.Unlock()
}

// findJob resolves a job by jobId or commandId (jobId preferred).
func findJob(jobId, commandId string) (*inFlightJob, bool) {
	jobMu.Lock()
	defer jobMu.Unlock()
	if jobId != "" {
		if j, ok := jobs[jobId]; ok {
			return j, true
		}
	}
	if commandId != "" {
		if j, ok := jobsCI[commandId]; ok {
			return j, true
		}
	}
	return nil, false
}

// cancelJob tree-kills an in-flight job. Idempotent: cancelling an already
// finished job is a no-op that returns the current status (so a duplicate
// cancel is 200, not an error). For foreground jobs it also fires the ctx
// cancel so runCommand reports reasonCanceled; for background jobs it runs the
// bg kill path so the bgJob status flips to "canceled". Returns the job (or
// nil) and whether it existed.
func cancelJob(jobId, commandId string) (*inFlightJob, bool) {
	j, ok := findJob(jobId, commandId)
	if !ok {
		return nil, false
	}
	jobMu.Lock()
	if j.finished {
		jobMu.Unlock()
		return j, true
	}
	j.canceled = true
	tree := j.tree
	bg := j.bg
	cancel := j.cancel
	jobMu.Unlock()
	if cancel != nil {
		cancel()
	}
	if bg != nil {
		// /job/cancel on a background job MUST transition bg.status to
		// "canceled" under bgMu BEFORE killing the process tree, otherwise the
		// wait goroutine can race ahead on process exit and persist "done".
		bgMu.Lock()
		bTree := killBgTreeLocked(bg, "canceled")
		bgMu.Unlock()
		if bTree != nil {
			bTree.kill()
		} else if tree != nil {
			tree.kill()
		}
	} else if tree != nil {
		tree.kill()
	}
	return j, true
}

// jobStatusFor returns the unified status payload for a job. Mirrors the
// journal's terminal status vocabulary (running/done/canceled/timed_out/error)
// plus exit code, pid, and reason; for background jobs it also returns the
// stdout/stderr tail like /bg/status.
func jobStatusFor(j *inFlightJob) map[string]any {
	jobMu.Lock()
	finished := j.finished
	canceled := j.canceled
	tree := j.tree
	bg := j.bg
	jobMu.Unlock()

	status := "running"
	reason := reasonCompleted
	exitCode := (*int)(nil)
	osPid := 0
	if bg != nil {
		bgMu.Lock()
		status = bg.status
		exitCode = bg.exitCode
		osPid = bg.osPid
		bgMu.Unlock()
		// Mirror the bg terminal cause into `reason` so the unified status
		// payload's reason is consistent with its status (a timed-out or
		// canceled background job previously kept status=timed_out/canceled
		// but reported reason="completed", which was contradictory). A
		// foreground cancel still overrides both below.
		switch status {
		case "canceled":
			reason = reasonCanceled
		case "timed_out":
			reason = reasonTimedOut
		case "done":
			reason = reasonCompleted
		}
	}
	if finished && status == "running" {
		status = "done"
	}
	if canceled {
		status = "canceled"
		reason = reasonCanceled
	}
	out := map[string]any{
		"jobId":     j.id,
		"commandId": j.commandId,
		"status":    status,
		"reason":    reason,
		"osPid":     osPid,
		"exitCode":  exitCode,
		"finished":  finished,
	}
	if bg != nil {
		const tail = 4 * 1024
		bgMu.Lock()
		out["stdout"] = bg.stdout.Tail(tail)
		out["stderr"] = bg.stderr.Tail(tail)
		out["stdoutBytes"] = bg.stdout.Len()
		out["stderrBytes"] = bg.stderr.Len()
		bgMu.Unlock()
	}
	_ = tree
	return out
}

// requireJobIdOrCommandId validates that at least one of jobId/commandId was
// supplied and returns a trimmed value pair.
func requireJobIdOrCommandId(b reqBody) (jobId, commandId string, errmsg string, status int) {
	if b.JobId != nil {
		jobId = strings.TrimSpace(*b.JobId)
	}
	if b.CommandId != nil {
		commandId = strings.TrimSpace(*b.CommandId)
	}
	if jobId == "" && commandId == "" {
		return "", "", "jobId or commandId is required", http.StatusBadRequest
	}
	return jobId, commandId, "", 0
}

// killAllJobs tree-kills every in-flight job (foreground + background) on
// agent shutdown, so process-grouped children do not survive as orphans after
// a restart. Foreground exec runs synchronously in its handler; at shutdown
// the server drains in-flight handlers, and cancelling their ctx lets each
// return promptly with reasonCanceled instead of hanging until timeout.
func killAllJobs() {
	jobMu.Lock()
	all := make([]*inFlightJob, 0, len(jobs))
	for _, j := range jobs {
		all = append(all, j)
	}
	jobMu.Unlock()
	for _, j := range all {
		cancelJob(j.id, "")
	}
}

// handleJobCancel is the /job/cancel endpoint. NON-serialized (registered via
// jsonEndpoint-style handler, not commandEndpoint) so a cancel is not queued
// behind the per-node lane it is cancelling. It does not journal its own row.
func handleJobCancel(b reqBody) (map[string]any, int) {
	jobId, commandId, errmsg, status := requireJobIdOrCommandId(b)
	if errmsg != "" {
		return map[string]any{"error": errmsg}, status
	}
	j, ok := cancelJob(jobId, commandId)
	if !ok {
		return map[string]any{"error": "unknown job"}, http.StatusNotFound
	}
	// Idempotent: duplicate cancel on a finished job returns 200 with status.
	res := jobStatusFor(j)
	res["canceled"] = true
	return res, http.StatusOK
}

// handleJobStatus is the /job/status endpoint. NON-serialized like /bg/status.
func handleJobStatus(b reqBody) (map[string]any, int) {
	jobId, commandId, errmsg, status := requireJobIdOrCommandId(b)
	if errmsg != "" {
		return map[string]any{"error": errmsg}, status
	}
	j, ok := findJob(jobId, commandId)
	if !ok {
		return map[string]any{"error": "unknown job"}, http.StatusNotFound
	}
	return jobStatusFor(j), http.StatusOK
}
