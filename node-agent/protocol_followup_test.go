package main

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func TestPublishedFileFailureRemainsUnknownInJournal(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target")
	tmp, err := os.CreateTemp(dir, "temp-")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = tmp.WriteString("published"); err != nil {
		t.Fatal(err)
	}
	err = commitTempFileWithDirectorySync(tmp, tmp.Name(), target, func(string) error { return errors.New("injected directory sync failure") })
	if err == nil {
		t.Fatal("missing failure")
	}
	data, _ := os.ReadFile(target)
	if string(data) != "published" {
		t.Fatal("replacement did not publish")
	}
	res, code := writeError(err, target)
	if code != 500 || res["published"] != true {
		t.Fatal(code, res)
	}
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	req := reqBody{CommandId: stringPtr("published"), StreamId: stringPtr("s"), CommandSeq: int64Ptr(1)}
	h, err := j.begin(req, "write")
	if err != nil {
		t.Fatal(err)
	}
	if err := finishHTTPCommand(&config{journal: j}, h, code, res); err != nil {
		t.Fatal(err)
	}
	row, err := j.commandStatus("published")
	if err != nil || row["status"] != "unknown" {
		t.Fatal(row, err)
	}
}

func TestCrossDeviceMoveReportsSourceCleanupFailure(t *testing.T) {
	for _, directory := range []bool{false, true} {
		t.Run(map[bool]string{false: "file", true: "directory"}[directory], func(t *testing.T) {
			dir := t.TempDir()
			src := filepath.Join(dir, "src")
			dst := filepath.Join(dir, "dst")
			sourceFile := src
			targetFile := dst
			if directory {
				if err := os.Mkdir(src, 0700); err != nil {
					t.Fatal(err)
				}
				sourceFile = filepath.Join(src, "file")
				targetFile = filepath.Join(dst, "file")
			}
			if err := os.WriteFile(sourceFile, []byte("content"), 0600); err != nil {
				t.Fatal(err)
			}
			failRemove := func(string) error { return errors.New("injected source cleanup failure") }
			res, code := handleFsMvWithOps(reqBody{Src: &src, Dst: &dst}, func(string, string) error { return syscall.EXDEV }, failRemove, failRemove)
			if code != 500 || res["moved"] != false || res["copied"] != true || res["errorCode"] != "move_source_cleanup_failed" {
				t.Fatal(code, res)
			}
			for _, file := range []string{sourceFile, targetFile} {
				data, err := os.ReadFile(file)
				if err != nil || string(data) != "content" {
					t.Fatal(file, err)
				}
			}
		})
	}
}

func TestGenericInflightMutationOnlyObserves(t *testing.T) {
	for _, kind := range []string{"write", "edit", "fs-cp"} {
		t.Run(kind, func(t *testing.T) {
			j, err := openCommandJournal(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			defer j.close()
			cfg := &config{journal: j, token: "t"}
			req := reqBody{CommandId: stringPtr("observe"), StreamId: stringPtr("s"), CommandSeq: int64Ptr(1), Path: stringPtr(filepath.Join(t.TempDir(), "out")), Content: stringPtr("new")}
			if _, err := j.begin(req, kind); err != nil {
				t.Fatal(err)
			}
			h, res, code := commandJournalBegin(cfg, req, kind)
			if h != nil || code != 409 || res["resumed"] != false || res["errorCode"] != "command_observation_required" {
				t.Fatal(code, res)
			}
			if kind == "write" {
				srv := httptest.NewServer(handler(cfg, time.Now()))
				defer srv.Close()
				code, res = postJSON(t, srv, "t", "/write", req)
				if code != 409 {
					t.Fatal(code, res)
				}
				if _, err := os.Stat(*req.Path); !os.IsNotExist(err) {
					t.Fatal("duplicate executed", err)
				}
			}
		})
	}
}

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

func TestHTTPWriteJournalFailureIsNotSuccessOrReexecuted(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	defer stopBgJournalRetryLoop()
	if _, err = j.db.Exec(`CREATE TRIGGER fail_terminal BEFORE UPDATE ON commands WHEN NEW.status='succeeded' BEGIN SELECT RAISE(FAIL, 'injected journal write failure'); END`); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(handler(&config{journal: j, token: "t"}, time.Now()))
	defer srv.Close()
	path := filepath.Join(t.TempDir(), "out")
	req := reqBody{CommandId: stringPtr("write-failure"), StreamId: stringPtr("s"), CommandSeq: int64Ptr(1), Path: &path, Content: stringPtr("first")}
	code, res := postJSON(t, srv, "t", "/write", req)
	if code != 503 || res["errorCode"] != "command_journal_unavailable" {
		t.Fatal(code, res)
	}
	data, _ := os.ReadFile(path)
	if string(data) != "first" {
		t.Fatal("write did not execute")
	}
	if err := os.WriteFile(path, []byte("external-change"), 0600); err != nil {
		t.Fatal(err)
	}
	code, res = postJSON(t, srv, "t", "/write", req)
	if code != 409 || res["errorCode"] != "command_observation_required" {
		t.Fatal(code, res)
	}
	data, _ = os.ReadFile(path)
	if string(data) != "external-change" {
		t.Fatal("duplicate reexecuted write")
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
