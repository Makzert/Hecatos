//go:build !windows

package main

import (
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// withFreshRegistries swaps the package-global job/bg registries for isolated
// maps and restores them in a Cleanup. The restore takes jobMu then bgMu (the
// documented nest order) so it cannot race a still-running wait goroutine's
// locked access to the same globals: every reader/writer of `jobs`/`jobsCI`
// holds jobMu and every reader/writer of `bgJobs` holds bgMu, so reassigning
// the map headers under those same locks is race-free even if a wait goroutine
// is mid-flight at Cleanup time.
func withFreshRegistries(t *testing.T) {
	t.Helper()
	savedJobs, savedJobsCI, savedBg := jobs, jobsCI, bgJobs
	t.Cleanup(func() {
		jobMu.Lock()
		bgMu.Lock()
		jobs, jobsCI, bgJobs = savedJobs, savedJobsCI, savedBg
		bgMu.Unlock()
		jobMu.Unlock()
	})
	jobMu.Lock()
	bgMu.Lock()
	jobs = map[string]*inFlightJob{}
	jobsCI = map[string]*inFlightJob{}
	bgJobs = map[string]*bgJob{}
	bgMu.Unlock()
	jobMu.Unlock()
}

// waitForBgTerminal polls /bg/status until the job leaves "running" or the
// attempt budget is exhausted. Returns the observed terminal status (empty if
// it never left running).
func waitForBgTerminal(t *testing.T, bgID string) string {
	t.Helper()
	var st string
	for i := 0; i < 200; i++ {
		r, _ := handleBgStatus(reqBody{BgId: stringPtr(bgID)})
		if s, _ := r["status"].(string); s != "" && s != "running" {
			st = s
			return st
		}
		time.Sleep(10 * time.Millisecond)
	}
	return st
}

// waitForJournalTerminal polls the durable command journal for commandId until
// the row reaches a terminal status (succeeded/failed/canceled/timed_out), or
// the budget is exhausted. A terminal durable row means cj.finish has landed,
// and finishBgJob (called right after, in the same goroutine) has therefore
// also landed — so bgDone is set and the job is evictable.
func waitForJournalTerminal(t *testing.T, j *commandJournal, commandId string) string {
	t.Helper()
	var st string
	for i := 0; i < 200; i++ {
		row, err := j.commandStatus(commandId)
		if err == nil {
			if s, _ := row["status"].(string); s == "succeeded" || s == "failed" || s == "canceled" || s == "timed_out" {
				st = s
				return st
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	return st
}

// bgDoneLocked reports whether the bg wait goroutine has reached its final
// `job.done = true` line. Caller MUST hold bgMu.
func bgDoneLocked(job *bgJob) bool {
	if job == nil {
		return false
	}
	return job.done
}

// waitForBgDone polls the bgJob.done flag (under bgMu) until it is true. Used
// to fully drain a killed job's wait goroutine before a test returns, so its
// journal finish lands while the test journal is still open and no goroutine
// touches the globals after restore.
func waitForBgDone(t *testing.T, bgID string) {
	t.Helper()
	for i := 0; i < 300; i++ {
		bgMu.Lock()
		d := bgDoneLocked(bgJobs[bgID])
		bgMu.Unlock()
		if d {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// waitForBgEvicted polls until the bg job is gone from the in-memory bgJobs map
// (the reaper evicted it), or the budget is exhausted.
func waitForBgEvicted(t *testing.T, bgID string) bool {
	t.Helper()
	for i := 0; i < 300; i++ {
		bgMu.Lock()
		_, present := bgJobs[bgID]
		bgMu.Unlock()
		if !present {
			return true
		}
		time.Sleep(10 * time.Millisecond)
	}
	return false
}

// startQuickBg starts a background command that exits (almost) immediately so
// the wait goroutine + journal finish + finishBgJob land quickly. It uses a
// real *commandJournal so the bgDone gate (which requires a finalized journal
// row) is exercised end-to-end. Each call uses a unique stream id so the
// per-stream command sequence starts at 1 for every job (no journal conflict).
func startQuickBg(t *testing.T, cfg *config, commandId string) string {
	t.Helper()
	seq := int64(1)
	b := reqBody{
		Command:          stringPtr("true"),
		CommandId:        stringPtr(commandId),
		CommandSessionId: stringPtr("pi-session"),
		StreamId:         stringPtr("s-quick-" + commandId),
		CommandSeq:       &seq,
	}
	h, beginPayload, beginStatus := commandJournalBegin(cfg, b, "bg-start")
	if beginPayload != nil {
		t.Fatalf("begin = (%+v, %d)", beginPayload, beginStatus)
	}
	started, status := handleBgStart(b, cfg, h)
	if status != http.StatusOK {
		t.Fatalf("bg start status = %d: %+v", status, started)
	}
	bgID, _ := started["bgId"].(string)
	if bgID == "" {
		t.Fatalf("no bgId: %+v", started)
	}
	return bgID
}

// startBgWithOutput starts a background command that writes a marker line to
// stdout then exits, so a retained job's status returns a non-empty tail.
func startBgWithOutput(t *testing.T, cfg *config, commandId string) string {
	t.Helper()
	seq := int64(1)
	b := reqBody{
		Command:          stringPtr("printf %s cache-marker-" + commandId),
		CommandId:        stringPtr(commandId),
		CommandSessionId: stringPtr("pi-session"),
		StreamId:         stringPtr("s-cache-" + commandId),
		CommandSeq:       &seq,
	}
	h, beginPayload, beginStatus := commandJournalBegin(cfg, b, "bg-start")
	if beginPayload != nil {
		t.Fatalf("begin = (%+v, %d)", beginPayload, beginStatus)
	}
	started, status := handleBgStart(b, cfg, h)
	if status != http.StatusOK {
		t.Fatalf("bg start status = %d: %+v", status, started)
	}
	bgID, _ := started["bgId"].(string)
	if bgID == "" {
		t.Fatalf("no bgId: %+v", started)
	}
	return bgID
}

// startLongBg starts a background command that sleeps long enough to outlive
// the test body, returning its bgId. The caller MUST kill it (and drain via
// waitForBgDone) before returning so its journal finish lands while the test
// journal is still open.
func startLongBg(t *testing.T, cfg *config, commandId string) string {
	t.Helper()
	seq := int64(1)
	b := reqBody{
		Command:          stringPtr("sleep 30"),
		CommandId:        stringPtr(commandId),
		CommandSessionId: stringPtr("pi-session"),
		StreamId:         stringPtr("s-long-" + commandId),
		CommandSeq:       &seq,
	}
	h, beginPayload, beginStatus := commandJournalBegin(cfg, b, "bg-start")
	if beginPayload != nil {
		t.Fatalf("begin = (%+v, %d)", beginPayload, beginStatus)
	}
	started, status := handleBgStart(b, cfg, h)
	if status != http.StatusOK {
		t.Fatalf("bg start status = %d: %+v", status, started)
	}
	bgID, _ := started["bgId"].(string)
	if bgID == "" {
		t.Fatalf("no bgId: %+v", started)
	}
	return bgID
}

// TestBgKillStatusSnapshotIsRaceFree drives the MAJOR-1 fix: handleBgKill must
// read job.status under bgMu (it previously read it unlocked after
// killBgTree, racing the wait goroutine's write). Here many goroutines call
// /bg/kill while the wait goroutines of many short-lived bg jobs are flipping
// status to "done"; under the race detector this must be race-free, and the
// response status must always be a real terminal status (canceled or done),
// never the torn read "" or "running" mid-transition.
func TestBgKillStatusSnapshotIsRaceFree(t *testing.T) {
	// No journal here: the MAJOR-1 race is about bgJob.status read/write under
	// bgMu, which is orthogonal to the journal. A nil journal still calls
	// finishBgJob (so jobs become evictable) but skips the durable finish.
	cfg := &config{}

	var wg sync.WaitGroup
	var badStatus atomic.Int32
	const n = 40
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			bgID := startQuickBg(t, cfg, "race-kill-"+randHex(4))
			// Let the process exit and the wait goroutine race the kill.
			time.Sleep(2 * time.Millisecond)
			res, status := handleBgKill(reqBody{BgId: stringPtr(bgID)})
			if status != http.StatusOK {
				t.Errorf("kill status = %d: %+v", status, res)
				return
			}
			s, _ := res["status"].(string)
			// The response status must be a real terminal value. After the
			// kill the job is either canceled (kill won) or done (exit won);
			// a torn unlocked read could surface "" or "running".
			switch s {
			case "canceled", "done", "timed_out":
			default:
				badStatus.Add(1)
				t.Errorf("kill response status = %q, want a terminal status: %+v", s, res)
			}
		}()
	}
	wg.Wait()
	if badStatus.Load() != 0 {
		t.Fatalf("%d kills returned a non-terminal status", badStatus.Load())
	}
}

// TestBgKillOnUnknownIdIs404 keeps the 404 contract for an unknown id (the
// MAJOR-1 rewrite re-resolves existence under bgMu in the same critical section
// as the kill; this guards that the not-found path still returns 404).
func TestBgKillOnUnknownIdIs404(t *testing.T) {
	res, status := handleBgKill(reqBody{BgId: stringPtr("never-existed-bg")})
	if status != http.StatusNotFound {
		t.Fatalf("unknown bg kill status = %d, want 404: %+v", status, res)
	}
	// Empty/missing bgId is still a 400, not a 404.
	res, status = handleBgKill(reqBody{})
	if status != http.StatusBadRequest {
		t.Fatalf("empty bg kill status = %d, want 400: %+v", status, res)
	}
}

// withSmallFinishedBgCap lowers maxFinishedBackground for retention tests so
// tests exercise the exact eviction boundary without spawning hundreds of OS
// processes under -race. Lock-synchronized with jobMu (which guards reads in
// reapFinishedBackgroundLocked) and drains background goroutines before restore.
func withSmallFinishedBgCap(t *testing.T, capVal int) int {
	t.Helper()
	jobMu.Lock()
	savedFinished := maxFinishedBackground
	maxFinishedBackground = capVal
	jobMu.Unlock()
	bgMu.Lock()
	savedRunning := maxRunningBackground
	maxRunningBackground = capVal + 64
	bgMu.Unlock()
	t.Cleanup(func() {
		waitBgDrain(5 * time.Second)
		jobMu.Lock()
		maxFinishedBackground = savedFinished
		jobMu.Unlock()
		bgMu.Lock()
		maxRunningBackground = savedRunning
		bgMu.Unlock()
	})
	return capVal
}

// TestBackgroundRetentionBoundsBgJobs verifies the MAJOR-2/MAJOR-3 cap: after
// starting more than maxFinishedBackground short-lived bg jobs, the in-memory
// bgJobs map and the unified jobs index are trimmed to the cap. It does NOT
// depend on fragile RSS — it asserts the map/entry counts directly. It also
// verifies that the durable journal rows survive the in-memory eviction (so
// /command/status by commandId is the source of truth for old history).
func TestBackgroundRetentionBoundsBgJobs(t *testing.T) {
	withFreshRegistries(t)
	capVal := withSmallFinishedBgCap(t, 24)
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	cfg := &config{journal: j}

	// Start well over the cap of quick-exiting bg jobs. Each one finalizes its
	// journal row and then becomes evictable (finished && bgDone).
	total := capVal + 20
	commandIds := make([]string, total)
	for i := range commandIds {
		commandIds[i] = "retention-" + randHex(4)
		startQuickBg(t, cfg, commandIds[i])
	}

	// Poll until the reaper has bounded BOTH maps to the cap (plus a small
	// slack for jobs whose finishBgJob is still in flight). Without the
	// reaper, bgJobs would hold ~`total` entries — well over the cap+slack.
	bounded := false
	for i := 0; i < 400; i++ {
		jobMu.Lock()
		bgCount := 0
		for _, jj := range jobs {
			if jj.bg != nil {
				bgCount++
			}
		}
		jobMu.Unlock()
		bgMu.Lock()
		bgMapCount := len(bgJobs)
		bgMu.Unlock()
		if bgMapCount <= capVal+8 && bgCount <= capVal+8 {
			bounded = true
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !bounded {
		jobMu.Lock()
		bgCount := 0
		for _, jj := range jobs {
			if jj.bg != nil {
				bgCount++
			}
		}
		jobMu.Unlock()
		bgMu.Lock()
		bgMapCount := len(bgJobs)
		bgMu.Unlock()
		t.Fatalf("bgJobs map unbounded: bgJobs=%d unified-bg=%d, cap %d", bgMapCount, bgCount, capVal)
	}

	// The durable journal rows must all still exist and be terminal — the
	// in-memory reaper never touches the durable command journal. (The most
	// recent entries are retained in-memory; only the oldest in-memory rows
	// are evicted, but the durable rows for ALL of them must resolve.)
	for i := range commandIds {
		st := waitForJournalTerminal(t, j, commandIds[i])
		if st == "" {
			t.Fatalf("durable journal row for %s never finalized", commandIds[i])
		}
	}
}

// TestBackgroundRetentionKeepsRunningJob verifies the MAJOR-2/MAJOR-3 safety
// contract: a RUNNING background job is never evicted even when the reaper runs
// (it only reaps finished && bgDone jobs). It starts a long-running bg job,
// forces the reaper repeatedly by starting many quick jobs, and confirms the
// running job stays addressable in-memory the whole time.
func TestBackgroundRetentionKeepsRunningJob(t *testing.T) {
	withFreshRegistries(t)
	capVal := withSmallFinishedBgCap(t, 24)
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	cfg := &config{journal: j}

	// One long-running job we expect to survive all reaping.
	longCid := "retention-running-" + randHex(4)
	longBg := startLongBg(t, cfg, longCid)

	// Start enough quick jobs to trigger several reap passes while the long
	// job is still running.
	for i := 0; i < capVal+10; i++ {
		startQuickBg(t, cfg, "retention-fill-"+randHex(4))
	}

	// The long-running job must still be resolvable in-memory by both id and
	// commandId and must still be "running" (never evicted while running).
	st, status := handleJobStatus(reqBody{CommandId: stringPtr(longCid)})
	if status != http.StatusOK {
		t.Fatalf("long-running job lost from registry: status=%d", status)
	}
	if s, _ := st["status"].(string); s != "running" {
		t.Fatalf("long-running job status = %q, want running (evicted or mutated by reaper)", s)
	}
	bgRes, bstatus := handleBgStatus(reqBody{BgId: stringPtr(longBg)})
	if bstatus != http.StatusOK {
		t.Fatalf("long-running bg status lost: status=%d", bstatus)
	}
	if s, _ := bgRes["status"].(string); s != "running" {
		t.Fatalf("long-running bg status = %q, want running", s)
	}

	// Kill the long job and fully drain its wait goroutine BEFORE the test
	// returns, so its journal finish lands while `j` is still open (no
	// "database is closed" error) and no goroutine touches the globals after
	// the locked restore in withFreshRegistries.
	if _, s := handleBgKill(reqBody{BgId: stringPtr(longBg)}); s != http.StatusOK {
		t.Fatalf("kill long bg status = %d", s)
	}
	waitForBgDone(t, longBg)
}

// TestBackgroundRetentionReleasesOutputCache verifies the MAJOR-3 contract:
// when a finished bg job is evicted, its ~2x1MB ring buffers are released
// (Reset to nil backing array), not left lingering. It checks the cache bytes
// indirectly rather than fragile RSS: the evicted oldest job's in-memory row is
// gone (so /bg/status 404s and it is absent from bgJobs + the unified index),
// while a retained (recent) finished job still serves its output tail.
func TestBackgroundRetentionReleasesOutputCache(t *testing.T) {
	withFreshRegistries(t)
	capVal := withSmallFinishedBgCap(t, 24)
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	cfg := &config{journal: j}

	// A first wave of jobs that writes some output and finishes; these become
	// evictable once bgDone is set. The oldest (firstID) should be evicted
	// once the cap is exceeded.
	wave := capVal + 5
	firstID := ""
	firstCid := ""
	for i := 0; i < wave; i++ {
		cid := "cache-" + randHex(4)
		bgID := startBgWithOutput(t, cfg, cid)
		if i == 0 {
			firstID = bgID
			firstCid = cid
		}
	}

	// Wait for the oldest job to be evicted: its journal must be finalized
	// (so it is bgDone / evictable) AND a reap must have dropped it from the
	// in-memory map. If it never gets evicted, the reaper is not releasing
	// finished entries (the MAJOR-3 defect).
	_ = waitForJournalTerminal(t, j, firstCid)
	if !waitForBgEvicted(t, firstID) {
		bgMu.Lock()
		_, still := bgJobs[firstID]
		bgMu.Unlock()
		t.Fatalf("oldest finished job never evicted (present=%v); output cache not released", still)
	}

	// The evicted job's in-memory row is gone, so /bg/status 404s.
	res, status := handleBgStatus(reqBody{BgId: stringPtr(firstID)})
	if status != http.StatusNotFound {
		t.Fatalf("evicted oldest job status = %d, want 404: %+v", status, res)
	}
	bgMu.Lock()
	_, stillInBg := bgJobs[firstID]
	bgMu.Unlock()
	if stillInBg {
		t.Fatalf("evicted job still present in bgJobs map (output cache not released)")
	}
	jobMu.Lock()
	_, stillInUnified := jobs[firstID]
	jobMu.Unlock()
	if stillInUnified {
		t.Fatalf("evicted job still present in unified jobs index (index not dropped with cache)")
	}

	// The MOST RECENT finished job must still be retained in-memory and serve
	// its output tail (the cap is a bound, not a purge of everything).
	recentCid := "cache-recent-" + randHex(4)
	recentID := startBgWithOutput(t, cfg, recentCid)
	_ = waitForJournalTerminal(t, j, recentCid)
	rres, rstatus := handleBgStatus(reqBody{BgId: stringPtr(recentID)})
	if rstatus != http.StatusOK {
		t.Fatalf("recent finished job status = %d, want 200: %+v", rstatus, rres)
	}
	if out, _ := rres["stdout"].(string); out == "" {
		t.Fatalf("recent finished job output tail empty (retention broke recent status): %+v", rres)
	}

	// Drain the recent job's goroutine before the locked restore.
	waitForBgDone(t, recentID)
}

// TestBackgroundRetentionKeepsRecentCancelIdempotent verifies the short-window
// idempotent-cancel contract survives the reaper: cancelling a recently-
// finished bg job by commandId still returns 200 + terminal status (not 404)
// while it is within the in-memory retention window.
func TestBackgroundRetentionKeepsRecentCancelIdempotent(t *testing.T) {
	withFreshRegistries(t)
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	cfg := &config{journal: j}

	cid := "recent-cancel-" + randHex(4)
	bgID := startQuickBg(t, cfg, cid)
	_ = waitForJournalTerminal(t, j, cid)

	// A late cancel by commandId on the recently-finished job is still 200 +
	// current terminal status (idempotent), not 404.
	res, status := handleJobCancel(reqBody{CommandId: stringPtr(cid)})
	if status != http.StatusOK {
		t.Fatalf("recent-finished cancel status = %d, want 200: %+v", status, res)
	}
	if s, _ := res["status"].(string); s != "done" {
		t.Fatalf("recent-finished cancel status = %q, want done", s)
	}

	waitForBgDone(t, bgID)
}

func TestBgReconcileConflictDoesNotBlockNewJobs(t *testing.T) {
	for _, reconciled := range []string{"failed", "canceled"} {
		t.Run(reconciled, func(t *testing.T) {
			j, err := openCommandJournal(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer j.close()
			cfg := &config{journal: j}
			commandID := "review-reconcile-" + reconciled
			id := startLongBg(t, cfg, commandID)
			defer killBgTree(id, "canceled")
			if _, err := reconcileTransferCommand(j, commandID, reconciled, "running", "operator reconciliation"); err != nil {
				t.Fatal(err)
			}
			// Choose a different observed terminal result in both cases.
			observed := "canceled"
			if reconciled == "canceled" {
				observed = "timed_out"
			}
			killBgTree(id, observed)
			waitForBgDone(t, id)
			bgMu.Lock()
			job := bgJobs[id]
			done := job != nil && job.done && job.pendingFinish == nil && job.journalError == ""
			bgMu.Unlock()
			if !done {
				t.Fatal("durable reconcile left a pending completion")
			}
			evictable := false
			for deadline := time.Now().Add(time.Second); time.Now().Before(deadline); {
				jobMu.Lock()
				evictable = jobs[id] != nil && jobs[id].bgDone
				jobMu.Unlock()
				if evictable {
					break
				}
				time.Sleep(time.Millisecond)
			}
			if !evictable {
				t.Fatal("reconciled job is not eligible for normal retention")
			}
			res, code := handleBgStatus(reqBody{BgId: &id})
			conflict, ok := res["journalConflict"].(*bgJournalConflict)
			if code != 200 || !ok || conflict.JournalStatus != reconciled || conflict.ProcessStatus != observed || res["journalPending"] == true {
				t.Fatal(code, res)
			}
			row, err := j.commandStatus(commandID)
			if err != nil || row["status"] != reconciled || row["error"] != "operator reconciliation" {
				t.Fatal(row, err)
			}
			// Exercise real admission and process launch, not merely a validation error.
			next := startQuickBg(t, cfg, "after-"+commandID)
			waitForBgDone(t, next)
			row, err = j.commandStatus("after-" + commandID)
			if err != nil || row["status"] != "succeeded" {
				t.Fatal(row, err)
			}
		})
	}
}

func TestBackgroundCapacityCapAndGracefulDrain(t *testing.T) {
	withFreshRegistries(t)
	savedCap := maxRunningBackground
	maxRunningBackground = 2
	t.Cleanup(func() { maxRunningBackground = savedCap })

	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	cfg := &config{journal: j}

	bg1 := startLongBg(t, cfg, "cap-1")
	bg2 := startLongBg(t, cfg, "cap-2")
	res, status := handleBgStart(reqBody{Command: stringPtr("echo over-cap")}, cfg, nil)
	if status != http.StatusTooManyRequests || res["errorCode"] != "bg_capacity_exhausted" {
		t.Fatalf("expected 429 bg_capacity_exhausted, got %d %#v", status, res)
	}

	// Graceful shutdown: killAllJobs + waitBgDrain must persist canceled in SQLite before close.
	killAllJobs()
	waitBgDrain(3 * time.Second)
	for _, cid := range []string{"cap-1", "cap-2"} {
		row, err := j.commandStatus(cid)
		if err != nil || row["status"] != "canceled" {
			t.Fatalf("command %s after killAllJobs+waitBgDrain = %#v (err=%v), want status=canceled", cid, row, err)
		}
	}
	_ = bg1
	_ = bg2
}
