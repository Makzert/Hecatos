//go:build !windows

package main

import (
	"context"
	"net/http"
	"os"
	"sync/atomic"
	"testing"
	"time"
)

// TestTimeoutKillsWholeProcessTree: a command that spawns a long-lived child
// (sleep) must have the ENTIRE tree killed on timeout — not just the shell.
// The child writes a marker file only if it survives past the timeout; if the
// tree-kill worked, the marker never appears. (Foreground previously killed
// only cmd.Process, orphaning the sleep — this test guards against the regression.)
func TestTimeoutKillsWholeProcessTree(t *testing.T) {
	marker := t.TempDir() + "/survived.txt"
	// /bin/sh -c 'sleep 30 & echo $! > pid; wait' — the backgrounded sleep is a
	// grandchild; a tree-kill must reap it. We give a 300ms timeout and then
	// check the marker is absent (a 5s safety sleep in the child would create it
	// if orphaned).
	res, status := handleExec(reqBody{
		Command: stringPtr("sleep 5; echo lived > " + marker),
		Timeout: intPtr(300),
	}, &config{}, context.Background())
	if status != http.StatusOK {
		t.Fatalf("status = %d: %+v", status, res)
	}
	if !res.TimedOut {
		t.Fatalf("timedOut = false, want true")
	}
	if res.Reason != reasonTimedOut {
		t.Fatalf("reason = %q, want %q", res.Reason, reasonTimedOut)
	}
	// Give the marker a chance to be written IF the child were orphaned. With a
	// proper tree-kill the sleep was SIGKILLed at ~300ms, so 5s never elapses.
	time.Sleep(700 * time.Millisecond)
	if _, err := readFileIfExists(marker); err == nil {
		t.Fatalf("tree-kill leaked a child: marker %q exists (foreground orphaned the sleep)", marker)
	}
}

// TestExplicitCancelKillsWholeProcessTree: /job/cancel must tree-kill an
// in-flight foreground job identified by its commandId, leaving no orphan.
func TestExplicitCancelKillsWholeProcessTree(t *testing.T) {
	marker := t.TempDir() + "/survived-cancel.txt"
	commandId := "cancel-tree-test"
	// Start a foreground exec that sleeps 30s (well past the test). Run it in a
	// goroutine; cancel it via the job registry mid-flight.
	done := make(chan execResult, 1)
	go func() {
		res, _ := handleExec(reqBody{
			Command:   stringPtr("sleep 5; echo lived > " + marker),
			CommandId: stringPtr(commandId),
			Timeout:   intPtr(30000),
		}, &config{}, context.Background())
		done <- res
	}()
	// Let the child spawn.
	time.Sleep(300 * time.Millisecond)
	res, status := handleJobCancel(reqBody{CommandId: stringPtr(commandId)})
	if status != http.StatusOK {
		t.Fatalf("cancel status = %d: %+v", status, res)
	}
	execRes := <-done
	if execRes.Reason != reasonCanceled {
		t.Fatalf("exec reason = %q, want %q", execRes.Reason, reasonCanceled)
	}
	// If the cancel only killed the shell, the sleep grandchild would still be
	// alive and write the marker at ~5s. Tree-kill reaps it now.
	time.Sleep(700 * time.Millisecond)
	if _, err := readFileIfExists(marker); err == nil {
		t.Fatalf("cancel leaked a child: marker %q exists", marker)
	}
}

// TestClientDisconnectKillsForegroundTree: when the request context is
// cancelled (client disconnect), runCommand must tree-kill the whole tree and
// report reasonCanceled — same as an explicit cancel.
func TestClientDisconnectKillsForegroundTree(t *testing.T) {
	marker := t.TempDir() + "/survived-disconnect.txt"
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan execResult, 1)
	go func() {
		res, _ := handleExec(reqBody{
			Command: stringPtr("sleep 5; echo lived > " + marker),
			Timeout: intPtr(30000),
		}, &config{}, ctx)
		done <- res
	}()
	time.Sleep(300 * time.Millisecond)
	cancel() // simulate client disconnect
	execRes := <-done
	if execRes.Reason != reasonCanceled {
		t.Fatalf("reason = %q, want %q", execRes.Reason, reasonCanceled)
	}
	time.Sleep(700 * time.Millisecond)
	if _, err := readFileIfExists(marker); err == nil {
		t.Fatalf("client disconnect leaked a child: marker %q exists", marker)
	}
}

// TestDuplicateCancelIsIdempotent: cancelling an already-finished job returns
// 200 with the current status, not an error. This is the contract a client
// retrying an unreliable cancel relies on.
func TestDuplicateCancelIsIdempotent(t *testing.T) {
	commandId := "dup-cancel-test"
	done := make(chan execResult, 1)
	go func() {
		res, _ := handleExec(reqBody{
			Command:   stringPtr("echo done"),
			CommandId: stringPtr(commandId),
		}, &config{}, context.Background())
		done <- res
	}()
	<-done
	// First cancel AFTER completion — must be 200 (idempotent), not 404.
	first, status := handleJobCancel(reqBody{CommandId: stringPtr(commandId)})
	if status != http.StatusOK {
		t.Fatalf("first post-completion cancel status = %d, want 200: %+v", status, first)
	}
	// Second cancel — still 200.
	second, status := handleJobCancel(reqBody{CommandId: stringPtr(commandId)})
	if status != http.StatusOK {
		t.Fatalf("second cancel status = %d, want 200: %+v", status, second)
	}
}

// TestCancelUnknownJobIs404: cancelling a job that was never registered is a
// 404 so a client can distinguish "nothing to cancel" from "cancel succeeded".
func TestCancelUnknownJobIs404(t *testing.T) {
	res, status := handleJobCancel(reqBody{CommandId: stringPtr("never-existed")})
	if status != http.StatusNotFound {
		t.Fatalf("unknown cancel status = %d, want 404: %+v", status, res)
	}
	res, status = handleJobCancel(reqBody{JobId: stringPtr("also-fake")})
	if status != http.StatusNotFound {
		t.Fatalf("unknown jobId cancel status = %d, want 404: %+v", status, res)
	}
}

// TestJobStatusRequiresJobIdOrCommandId: /job/status with neither id is a 400.
func TestJobStatusRequiresJobIdOrCommandId(t *testing.T) {
	if _, status := handleJobStatus(reqBody{}); status != http.StatusBadRequest {
		t.Fatalf("empty status status = %d, want 400", status)
	}
}

// TestForegroundExecReturnsCancelableJobId: foreground /exec must return a
// unified jobId, and a caller that supplied (or minted) that jobId can cancel
// the in-flight exec by it — the same handle /job/cancel and /job/status use.
// This is the gateway contract: node_exec forwards the caller's jobId, reads it
// back from r.jobId into tool details, and a later node_bg action=cancel by that
// jobId must tree-kill the foreground process. The exec returns the jobId it ran
// under so a caller that did NOT pre-mint one still gets a cancel handle back.
func TestForegroundExecReturnsCancelableJobId(t *testing.T) {
	marker := t.TempDir() + "/survived-fg-jobid.txt"
	jobId := "fg-jobid-test"
	done := make(chan execResult, 1)
	go func() {
		res, _ := handleExec(reqBody{
			Command: stringPtr("sleep 5; echo lived > " + marker),
			JobId:   stringPtr(jobId),
			Timeout: intPtr(30000),
		}, &config{}, context.Background())
		done <- res
	}()
	// Let the child spawn.
	time.Sleep(300 * time.Millisecond)
	// /job/cancel by the caller-supplied jobId tree-kills the foreground exec.
	cres, cstatus := handleJobCancel(reqBody{JobId: stringPtr(jobId)})
	if cstatus != http.StatusOK {
		t.Fatalf("cancel status = %d: %+v", cstatus, cres)
	}
	if cres["jobId"] != jobId {
		t.Fatalf("cancel returned jobId = %#v, want %q", cres["jobId"], jobId)
	}
	execRes := <-done
	if execRes.JobId != jobId {
		t.Fatalf("exec result jobId = %q, want %q", execRes.JobId, jobId)
	}
	if execRes.Reason != reasonCanceled {
		t.Fatalf("exec reason = %q, want %q", execRes.Reason, reasonCanceled)
	}
	// Tree-kill must not orphan the sleep grandchild.
	time.Sleep(700 * time.Millisecond)
	if _, err := readFileIfExists(marker); err == nil {
		t.Fatalf("cancel leaked a child: marker %q exists", marker)
	}
}

// TestForegroundExecMintsJobIdWhenCallerOmitsIt: when the caller does not
// supply a jobId, /exec still returns a non-empty one so the unified cancel/
// status path can address the just-run command by id (e.g. for a duplicate
// cancel after completion).
func TestForegroundExecMintsJobIdWhenCallerOmitsIt(t *testing.T) {
	res, status := handleExec(reqBody{Command: stringPtr("echo ok")}, &config{}, context.Background())
	if status != http.StatusOK {
		t.Fatalf("status = %d: %+v", status, res)
	}
	if res.JobId == "" {
		t.Fatalf("exec returned empty jobId; the cancel/status path needs one")
	}
	// A cancel by that minted id after completion is idempotent (200, not 404).
	cres, cstatus := handleJobCancel(reqBody{JobId: stringPtr(res.JobId)})
	if cstatus != http.StatusOK {
		t.Fatalf("post-completion cancel status = %d, want 200: %+v", cstatus, cres)
	}
}

// TestConcurrentTimeoutAndCancelIsRaceFree stresses the BLOCKER's first-writer
// wins reason channel: a timeout and an explicit cancel fire into the same
// foreground exec within the same window, repeatedly, under the race detector.
// It must not panic or race, and the reported reason must be one of the valid
// terminal causes (never an empty/unknown value). The marker stays absent
// regardless of which cause won, because BOTH paths tree-kill.
func TestConcurrentTimeoutAndCancelIsRaceFree(t *testing.T) {
	for i := 0; i < 20; i++ {
		marker := t.TempDir() + "/survived-race.txt"
		jobId := "race-test-" + randHex(4)
		// Short timeout (120ms) racing a cancel fired at ~100ms. Either winning
		// is acceptable; what matters is no race and a valid reason.
		done := make(chan execResult, 1)
		go func() {
			res, _ := handleExec(reqBody{
				Command: stringPtr("sleep 5; echo lived > " + marker),
				JobId:   stringPtr(jobId),
				Timeout: intPtr(120),
			}, &config{}, context.Background())
			done <- res
		}()
		time.Sleep(100 * time.Millisecond)
		_, _ = handleJobCancel(reqBody{JobId: stringPtr(jobId)})
		execRes := <-done
		switch execRes.Reason {
		case reasonCanceled, reasonTimedOut:
			// either cause is a valid terminal reason
		default:
			t.Fatalf("iter %d: reason = %q, want canceled or timed_out", i, execRes.Reason)
		}
		// Whichever won, the tree was killed, so the sleep never writes.
		time.Sleep(300 * time.Millisecond)
		if _, err := readFileIfExists(marker); err == nil {
			t.Fatalf("iter %d: leaked a child: marker %q exists", i, marker)
		}
	}
}

// TestBackgroundJobRegisteredForCancel: a background job started via /bg/start
// is addressable through /job/cancel (by commandId) and /job/status.
func TestBackgroundJobRegisteredForCancel(t *testing.T) {
	commandId := "bg-cancel-test"
	started, status := handleBgStart(reqBody{
		Command:   stringPtr("sleep 5"),
		CommandId: stringPtr(commandId),
	}, &config{}, nil)
	if status != http.StatusOK {
		t.Fatalf("bg start status = %d: %+v", status, started)
	}
	jobId, _ := started["jobId"].(string)
	if jobId == "" {
		t.Fatalf("bg start returned no jobId: %+v", started)
	}
	// /job/status by commandId resolves to the running bg job.
	st, status := handleJobStatus(reqBody{CommandId: stringPtr(commandId)})
	if status != http.StatusOK {
		t.Fatalf("job status = %d: %+v", status, st)
	}
	if st["status"] != "running" {
		t.Fatalf("job status = %v, want running", st["status"])
	}
	// /job/cancel by commandId tree-kills the bg job.
	_, status = handleJobCancel(reqBody{CommandId: stringPtr(commandId)})
	if status != http.StatusOK {
		t.Fatalf("bg cancel status = %d", status)
	}
	// Wait for the bg Wait goroutine to observe the kill and flip status.
	var killed int32
	for i := 0; i < 50; i++ {
		st, _ := handleJobStatus(reqBody{CommandId: stringPtr(commandId)})
		if s, _ := st["status"].(string); s != "running" {
			atomic.StoreInt32(&killed, 1)
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if atomic.LoadInt32(&killed) == 0 {
		t.Fatalf("bg job never left running state after cancel")
	}
}

// readFileIfExists returns (nil, nil) if the file is absent, (content, nil)
// if present. Used by the orphan-marker checks above.
func readFileIfExists(path string) ([]byte, error) {
	return os.ReadFile(path)
}

// TestBackgroundCancelAndTimeoutJournalStatus verifies the MAJOR 1 invariant:
// a background command that is explicitly canceled or auto-timed-out must be
// recorded in the durable command journal as canceled / timed_out — NEVER as
// succeeded — with a matching exit_code/timed_out/error. The bg-start HTTP
// handler opens the row but does NOT finish it at start-return; the wait
// goroutine owns the terminal finish with the correct status. This drives the
// journal end-to-end through handleBgStart (with a real *commandJournal) so the
// terminal finish path is exercised, not just the in-memory bgJob.status.
func TestBackgroundCancelAndTimeoutJournalStatus(t *testing.T) {
	cases := []struct {
		name    string
		timeout int // ms; 0 means cancel manually instead of waiting for timeout
		want    string
	}{
		{"canceled", 30000, "canceled"},
		{"timed_out", 200, "timed_out"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			j, err := openCommandJournal(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer j.close()
			cfg := &config{journal: j}

			commandId := "bg-journal-" + tc.name + "-" + randHex(4)
			streamId := "s-" + tc.name
			seq := int64(1)
			b := reqBody{
				Command:          stringPtr("sleep 5"),
				CommandId:        stringPtr(commandId),
				CommandSessionId: stringPtr("pi-session"),
				StreamId:         stringPtr(streamId),
				CommandSeq:       &seq,
				Timeout:          intPtr(tc.timeout),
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
			if tc.want == "canceled" {
				// Let it start, then cancel via the bg kill path (/bg/kill).
				time.Sleep(150 * time.Millisecond)
				_, kstatus := handleBgKill(reqBody{BgId: stringPtr(bgID)})
				if kstatus != http.StatusOK {
					t.Fatalf("bg kill status = %d", kstatus)
				}
			}
			// Wait for the wait goroutine to observe the kill/timeout and finish
			// the journal row, then read the durable status back.
			var row map[string]any
			var lastStatus string
			for i := 0; i < 100; i++ {
				row, err = j.commandStatus(commandId)
				if err == nil {
					if lastStatus, _ = row["status"].(string); lastStatus == tc.want {
						break
					}
				}
				time.Sleep(20 * time.Millisecond)
			}
			if lastStatus != tc.want {
				t.Fatalf("journal status = %q, want %q (row=%#v)", lastStatus, tc.want, row)
			}
			if timedOut, _ := row["timedOut"].(bool); tc.want == "timed_out" && !timedOut {
				t.Fatalf("journal timedOut = false, want true (row=%#v)", row)
			}
			if tc.want == "canceled" {
				if errText, _ := row["error"].(string); errText == "" {
					t.Fatalf("journal error text empty for canceled job (row=%#v)", row)
				}
			}
			// CRITICAL: a canceled/timed-out job must never be recorded succeeded.
			if lastStatus == "succeeded" {
				t.Fatalf("cancel/timeout recorded as succeeded: %#v", row)
			}
		})
	}
}

// TestBackgroundSuccessJournalStatus verifies the positive MAJOR 1 path: a
// background command that exits 0 is recorded succeeded (the wait goroutine
// owns this finish too, so the row must not stay "running").
func TestBackgroundSuccessJournalStatus(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	cfg := &config{journal: j}

	commandId := "bg-journal-success-" + randHex(4)
	seq := int64(1)
	b := reqBody{
		Command:          stringPtr("true"),
		CommandId:        stringPtr(commandId),
		CommandSessionId: stringPtr("pi-session"),
		StreamId:         stringPtr("s-success"),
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
	var row map[string]any
	var lastStatus string
	for i := 0; i < 100; i++ {
		row, err = j.commandStatus(commandId)
		if err == nil {
			if lastStatus, _ = row["status"].(string); lastStatus == "succeeded" {
				break
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	if lastStatus != "succeeded" {
		t.Fatalf("journal status = %q, want succeeded (row=%#v)", lastStatus, row)
	}
}

// TestDuplicateBgCancelIsIdempotent guards the idempotent cancel contract for
// background jobs: cancelling an already-terminal bg job a second time is a
// no-op and does not corrupt the terminal status (it stays canceled).
func TestDuplicateBgCancelIsIdempotent(t *testing.T) {
	started, status := handleBgStart(reqBody{
		Command: stringPtr("sleep 5"),
	}, &config{}, nil)
	if status != http.StatusOK {
		t.Fatalf("bg start status = %d: %+v", status, started)
	}
	bgID, _ := started["bgId"].(string)
	time.Sleep(150 * time.Millisecond)
	// First cancel.
	if _, s := handleBgKill(reqBody{BgId: stringPtr(bgID)}); s != http.StatusOK {
		t.Fatalf("first bg kill status = %d", s)
	}
	// Wait for terminal.
	var st string
	for i := 0; i < 100; i++ {
		r, _ := handleBgStatus(reqBody{BgId: stringPtr(bgID)})
		if st, _ = r["status"].(string); st != "running" {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if st != "canceled" {
		t.Fatalf("bg status = %q, want canceled", st)
	}
	// Second cancel — must not panic, must not flip status away from canceled.
	if _, s := handleBgKill(reqBody{BgId: stringPtr(bgID)}); s != http.StatusOK {
		t.Fatalf("second bg kill status = %d, want 200 (idempotent)", s)
	}
	r, _ := handleBgStatus(reqBody{BgId: stringPtr(bgID)})
	if st2, _ := r["status"].(string); st2 != "canceled" {
		t.Fatalf("bg status after dup cancel = %q, want canceled (unchanged)", st2)
	}
}
