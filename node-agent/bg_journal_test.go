package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestBgFailedJournalCannotBeEvictedAndRetriesOnlySettlement(t *testing.T) {
	id := "pending-journal-test"
	job := &bgJob{id: id, status: "done", stdout: newRingBuf(8), stderr: newRingBuf(8)}
	bgMu.Lock()
	bgJobs[id] = job
	bgMu.Unlock()
	registerJob(id, "", nil, nil, job)
	finishJob(id)
	t.Cleanup(func() {
		stopBgJournalRetryLoop()
		jobMu.Lock()
		delete(jobs, id)
		jobMu.Unlock()
		bgMu.Lock()
		delete(bgJobs, id)
		bgMu.Unlock()
	})
	var attempts atomic.Int64
	var failed atomic.Bool
	failed.Store(true)
	completeBgJournal(job, func() error {
		attempts.Add(1)
		if failed.Load() {
			return errors.New("injected journal failure")
		}
		return nil
	})
	jobMu.Lock()
	done := jobs[id].bgDone
	jobMu.Unlock()
	bgMu.Lock()
	jobDone := job.done
	bgMu.Unlock()
	if done || jobDone || attempts.Load() < 1 {
		t.Fatal("undurable completion became evictable")
	}
	// New starts fail before command validation or process launch.
	if res, code := handleBgStart(reqBody{}, &config{}, nil); code != 503 || res["errorCode"] != "bg_journal_unavailable" {
		t.Fatal(code, res)
	}
	// Exceed the finished-entry cap: the failed journal must still be retained.
	var completed []string
	for n := 0; n <= maxFinishedBackground; n++ {
		key := fmt.Sprintf("eviction-pressure-%d", n)
		completed = append(completed, key)
		entry := &bgJob{id: key, stdout: newRingBuf(1), stderr: newRingBuf(1)}
		bgMu.Lock()
		bgJobs[key] = entry
		bgMu.Unlock()
		registerJob(key, "", nil, nil, entry)
		finishJob(key)
		finishBgJob(key)
	}
	t.Cleanup(func() {
		jobMu.Lock()
		for _, key := range completed {
			delete(jobs, key)
		}
		jobMu.Unlock()
		bgMu.Lock()
		for _, key := range completed {
			delete(bgJobs, key)
		}
		bgMu.Unlock()
	})
	jobMu.Lock()
	retained := jobs[id] != nil
	jobMu.Unlock()
	if !retained {
		t.Fatal("undurable result evicted under capacity pressure")
	}
	failed.Store(false)
	if err := retryPendingBgJournals(); err != nil {
		t.Fatal(err)
	}
	stopBgJournalRetryLoop()
	jobMu.Lock()
	done = jobs[id] == nil || jobs[id].bgDone
	jobMu.Unlock()
	bgMu.Lock()
	jobDone = job.done
	bgMu.Unlock()
	settledAttempts := attempts.Load()
	if !done || !jobDone || settledAttempts < 3 {
		t.Fatal(done, jobDone, settledAttempts)
	}
	if err := retryPendingBgJournals(); err != nil {
		t.Fatal(err)
	}
	if attempts.Load() != settledAttempts {
		t.Fatal("repeated settled write", attempts.Load(), settledAttempts)
	}
}

func TestBgCompletionRetainsResultAcrossActualJournalFailure(t *testing.T) {
	bgRetryMu.Lock()
	origBackoff := bgRetryInitialBackoff
	bgRetryInitialBackoff = 15 * time.Millisecond
	bgRetryMu.Unlock()
	t.Cleanup(func() {
		stopBgJournalRetryLoop()
		bgRetryMu.Lock()
		bgRetryInitialBackoff = origBackoff
		bgRetryMu.Unlock()
	})
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	defer stopBgJournalRetryLoop()
	req := reqBody{CommandId: stringPtr("bg-journal-failure"), StreamId: stringPtr("s"), CommandSeq: int64Ptr(1)}
	h, err := j.begin(req, "bg-start")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = j.db.Exec(`CREATE TRIGGER fail_terminal BEFORE UPDATE ON commands WHEN NEW.status='succeeded' BEGIN SELECT RAISE(FAIL, 'injected journal write failure'); END`); err != nil {
		t.Fatal(err)
	}
	id := "bg-sql-failure"
	job := &bgJob{id: id, commandId: *req.CommandId, status: "done", stdout: newRingBuf(8), stderr: newRingBuf(8)}
	bgMu.Lock()
	bgJobs[id] = job
	bgMu.Unlock()
	registerJob(id, job.commandId, nil, nil, job)
	finishJob(id)
	t.Cleanup(func() {
		stopBgJournalRetryLoop()
		jobMu.Lock()
		delete(jobs, id)
		delete(jobsCI, job.commandId)
		jobMu.Unlock()
		bgMu.Lock()
		delete(bgJobs, id)
		bgMu.Unlock()
	})
	completeBgJournal(job, func() error {
		return j.finish(h, "succeeded", map[string]any{"bgId": id, "status": "done"}, nil, false, "")
	})
	row, _ := j.commandStatus(job.commandId)
	bgMu.Lock()
	doneBefore := job.done
	bgMu.Unlock()
	if row["status"] == "succeeded" || doneBefore {
		t.Fatal(row, doneBefore)
	}
	res, code := handleBgStatus(reqBody{BgId: &id})
	if code != 200 || res["journalPending"] != true {
		t.Fatal(code, res)
	}
	if _, err = j.db.Exec(`DROP TRIGGER fail_terminal`); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		res, code = handleBgStatus(reqBody{BgId: &id})
		if code == 200 && res["journalPending"] != true {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if code != 200 || res["journalPending"] == true {
		t.Fatal(code, res)
	}
	stopBgJournalRetryLoop()
	row, _ = j.commandStatus(job.commandId)
	bgMu.Lock()
	doneAfter := job.done
	bgMu.Unlock()
	if row["status"] != "succeeded" || !doneAfter {
		t.Fatal(row, doneAfter)
	}
}

func TestBgStatusAndListDoNotBlockOnPersistMu(t *testing.T) {
	id := "bg-nonblocking-persist-mu"
	job := &bgJob{
		id:           id,
		commandId:    "cmd-nonblocking-persist-mu",
		status:       "done",
		stdout:       newRingBuf(64),
		stderr:       newRingBuf(64),
		journalError: "sqlite busy",
		pendingFinish: func() error {
			return errors.New("still blocked")
		},
	}
	// Hold persistMu to simulate a long-running/stalled SQLite journal write.
	job.persistMu.Lock()
	unlocked := false
	unlockPersist := func() {
		if !unlocked {
			unlocked = true
			job.persistMu.Unlock()
		}
	}

	bgMu.Lock()
	bgJobs[id] = job
	bgMu.Unlock()
	t.Cleanup(func() {
		bgMu.Lock()
		job.pendingFinish = nil
		delete(bgJobs, id)
		bgMu.Unlock()
		unlockPersist()
		stopBgJournalRetryLoop()
	})

	statusDone := make(chan int, 1)
	go func() {
		res, code := handleBgStatus(reqBody{BgId: &id})
		if code != http.StatusOK || res["journalPending"] != true {
			statusDone <- -1
			return
		}
		statusDone <- code
	}()
	select {
	case code := <-statusDone:
		if code != http.StatusOK {
			t.Fatalf("handleBgStatus returned unexpected code %d", code)
		}
	case <-time.After(300 * time.Millisecond):
		t.Fatal("handleBgStatus blocked while pending bg job held persistMu")
	}

	listDone := make(chan int, 1)
	go func() {
		res, code := handleBgList(reqBody{})
		if code != http.StatusOK || res["jobs"] == nil {
			listDone <- -1
			return
		}
		listDone <- code
	}()
	select {
	case code := <-listDone:
		if code != http.StatusOK {
			t.Fatalf("handleBgList returned unexpected code %d", code)
		}
	case <-time.After(300 * time.Millisecond):
		t.Fatal("handleBgList blocked while pending bg job held persistMu")
	}
}

func TestBgStatusDoesNotExposeResultRefWhileFinalizingOrRunning(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()

	// Pre-commit durable command result in SQLite (simulating the race window between
	// retryBgJournal finish() commit and job.done = true under bgMu).
	h, err := j.begin(journalReq("node:bg-fin", "cmd-bg-fin", 1), "bg-start")
	if err != nil {
		t.Fatal(err)
	}
	if err := j.finish(h, "succeeded", map[string]any{"bgId": "bg-fin-race", "status": "done", "stdout": strings.Repeat("x", 40_000)}, intPtr(0), false, ""); err != nil {
		t.Fatal(err)
	}

	srv := handler(&config{token: "tok", journal: j}, time.Now())
	finID := "bg-fin-race"
	finJob := &bgJob{
		id:        finID,
		commandId: "cmd-bg-fin",
		status:    "done",
		done:      false,
		stdout:    newRingBuf(16 << 10),
		stderr:    newRingBuf(16 << 10),
		started:   time.Now().Add(-time.Second),
		cj:        j,
	}
	// Fill ANSI escapes on both streams so /bg/status JSON genuinely exceeds 12 KiB inlineObservationBytes
	// even after handleBgStatus slices each stream with Tail(4096).
	ansiPayload := strings.Repeat("\x1b[m", 1400)
	_, _ = finJob.stdout.Write([]byte(ansiPayload))
	_, _ = finJob.stderr.Write([]byte(ansiPayload))

	runID := "bg-running-ansi"
	runJob := &bgJob{
		id:        runID,
		commandId: "cmd-bg-running-ansi",
		status:    "running",
		done:      false,
		stdout:    newRingBuf(16 << 10),
		stderr:    newRingBuf(16 << 10),
		started:   time.Now().Add(-time.Second),
		cj:        j,
	}
	_, _ = runJob.stdout.Write([]byte(ansiPayload))
	_, _ = runJob.stderr.Write([]byte(ansiPayload))

	bgMu.Lock()
	bgJobs[finID] = finJob
	bgJobs[runID] = runJob
	bgMu.Unlock()
	t.Cleanup(func() {
		bgMu.Lock()
		delete(bgJobs, finID)
		delete(bgJobs, runID)
		bgMu.Unlock()
	})

	// 1. Finalizing job must NOT leak resultRef/resultMode/resultState, nor write observation rows.
	code, res := postTestJSONHandler(t, srv, "tok", "/bg/status", map[string]any{"bgId": finID})
	if code != http.StatusOK || res["finalizing"] != true {
		t.Fatalf("expected finalizing=true, got %d %+v", code, res)
	}
	if finRaw, err := json.Marshal(res); err != nil || len(finRaw) <= inlineObservationBytes {
		t.Fatalf("finalizing payload must exceed inlineObservationBytes (%d) to test observation guard, got %d (err=%v)", inlineObservationBytes, len(finRaw), err)
	}
	for _, forbidden := range []string{"resultRef", "resultMode", "resultState"} {
		if _, exists := res[forbidden]; exists {
			t.Fatalf("finalizing /bg/status must not expose %s: %+v", forbidden, res)
		}
	}

	// 2. Running job with >12 KiB ANSI payload must NOT be wrapped as an observation resultRef.
	code, runRes := postTestJSONHandler(t, srv, "tok", "/bg/status", map[string]any{"bgId": runID})
	if code != http.StatusOK || runRes["status"] != "running" {
		t.Fatalf("expected running status, got %d %+v", code, runRes)
	}
	if runRaw, err := json.Marshal(runRes); err != nil || len(runRaw) <= inlineObservationBytes {
		t.Fatalf("running payload must exceed inlineObservationBytes (%d) to test observation guard, got %d (err=%v)", inlineObservationBytes, len(runRaw), err)
	}
	for _, forbidden := range []string{"resultRef", "resultMode", "resultState"} {
		if _, exists := runRes[forbidden]; exists {
			t.Fatalf("running /bg/status must not expose %s: %+v", forbidden, runRes)
		}
	}
	var obsCount int
	if err := j.db.QueryRow(`SELECT COUNT(*) FROM result_objects WHERE source_kind='observation'`).Scan(&obsCount); err != nil {
		t.Fatal(err)
	}
	if obsCount != 0 {
		t.Fatalf("expected 0 observation rows for live/finalizing /bg/status polls, got %d", obsCount)
	}

	// 3. Once job.done = true, /bg/status exposes the authoritative command resultRef.
	bgMu.Lock()
	finJob.done = true
	bgMu.Unlock()
	code, doneRes := postTestJSONHandler(t, srv, "tok", "/bg/status", map[string]any{"bgId": finID})
	if code != http.StatusOK || doneRes["finalizing"] != false || doneRes["resultRef"] == nil {
		t.Fatalf("finalized /bg/status must expose command resultRef: %d %+v", code, doneRes)
	}
}
