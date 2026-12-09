package main

import (
	"encoding/base64"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func consistentUpload(t *testing.T) (*transferUpload, *commandJournal, reqBody) {
	t.Helper()
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { j.close() })
	req := reqBody{Path: stringPtr(filepath.Join(dir, "target")), TotalBytes: int64Ptr(3), CommandId: stringPtr("transfer-test"), StreamId: stringPtr("s"), CommandSeq: int64Ptr(1)}
	h, err := j.begin(req, "transfer-upload")
	if err != nil {
		t.Fatal(err)
	}
	res, code := handleTransferUploadStart(req)
	if code != 200 {
		t.Fatal(code, res)
	}
	u := getTransferUpload(res["uploadId"].(string))
	u.journal = h
	u.journalDB = j
	t.Cleanup(func() { u.mu.Lock(); deleteTransferUpload(u); cleanupTransferUpload(u, true); u.mu.Unlock() })
	return u, j, reqBody{UploadId: stringPtr(u.id)}
}
func fillConsistentUpload(t *testing.T, req reqBody) {
	t.Helper()
	req.Offset = int64Ptr(0)
	req.Data = stringPtr(base64.StdEncoding.EncodeToString([]byte("abc")))
	if res, code := handleTransferUploadPart(req); code != 200 {
		t.Fatal(code, res)
	}
}
func journalState(t *testing.T, j *commandJournal) string {
	t.Helper()
	row, err := j.commandStatus("transfer-test")
	if err != nil {
		t.Fatal(err)
	}
	return row["status"].(string)
}

func TestTransferMissingPartsDoesNotFinishJournalHTTP(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	srv := httptest.NewServer(handler(&config{journal: j, token: "t"}, time.Now()))
	defer srv.Close()
	req := reqBody{Path: stringPtr(filepath.Join(t.TempDir(), "out")), TotalBytes: int64Ptr(3), CommandId: stringPtr("transfer-test"), StreamId: stringPtr("s"), CommandSeq: int64Ptr(1)}
	code, res := postTestJSONURL(t, srv.URL, "t", "/transfer/upload/start", req)
	if code != 200 {
		t.Fatal(code, res)
	}
	upload := reqBody{UploadId: stringPtr(res["uploadId"].(string))}
	code, _ = postTestJSONURL(t, srv.URL, "t", "/transfer/upload/commit", upload)
	if code != 400 {
		t.Fatal(code)
	}
	if state := journalState(t, j); state == "failed" {
		t.Fatal("premature failure")
	}
	fillConsistentUpload(t, upload)
	code, res = postTestJSONURL(t, srv.URL, "t", "/transfer/upload/commit", upload)
	if code != 200 {
		t.Fatal(code, res)
	}
	if state := journalState(t, j); state != "succeeded" {
		t.Fatal(state)
	}
}
func TestTransferHashFailureClosesUpload(t *testing.T) {
	u, j, req := consistentUpload(t)
	fillConsistentUpload(t, req)
	u.sha256 = "wrong"
	if _, code := handleTransferUploadCommit(req); code != 422 {
		t.Fatal(code)
	}
	if journalState(t, j) != "failed" {
		t.Fatal("not failed")
	}
	if _, code := handleTransferUploadCommit(req); code != 404 {
		t.Fatal("failure remained writable", code)
	}
	if _, err := os.Stat(u.path); !os.IsNotExist(err) {
		t.Fatal(err)
	}
}
func TestTransferPublicationAndJournalFailures(t *testing.T) {
	t.Run("directory-sync", func(t *testing.T) {
		u, j, req := consistentUpload(t)
		fillConsistentUpload(t, req)
		u.commit = func(f *os.File, tmp, target string) error {
			if err := commitTempFile(f, tmp, target); err != nil {
				return err
			}
			return &atomicCommitError{err: errors.New("directory sync failed"), Published: true}
		}
		if res, code := handleTransferUploadCommit(req); code != 500 || res["status"] != "unknown" {
			t.Fatal(code, res)
		}
		if journalState(t, j) != "unknown" {
			t.Fatal("claimed final outcome")
		}
		data, _ := os.ReadFile(u.path)
		if string(data) != "abc" {
			t.Fatal(string(data))
		}
	})
	t.Run("journal-retry", func(t *testing.T) {
		u, j, req := consistentUpload(t)
		fillConsistentUpload(t, req)
		publications := 0
		u.commit = func(f *os.File, tmp, target string) error { publications++; return commitTempFile(f, tmp, target) }
		u.finish = func() error { return errors.New("journal unavailable") }
		if _, code := handleTransferUploadCommit(req); code != 503 {
			t.Fatal(code)
		}
		if getTransferUpload(u.id) != u || !u.closed {
			t.Fatal("lost bookkeeping obligation")
		}
		u.finish = nil
		if _, code := handleTransferUploadCommit(req); code != 200 {
			t.Fatal(code)
		}
		if publications != 1 || journalState(t, j) != "succeeded" {
			t.Fatal("republished or wrong journal", publications)
		}
	})
}
func TestTransferCommitSerializesWithOtherFinalizers(t *testing.T) {
	for _, action := range []string{"abort", "reconcile", "expire"} {
		t.Run(action, func(t *testing.T) {
			u, j, req := consistentUpload(t)
			fillConsistentUpload(t, req)
			entered, release, done, other := make(chan struct{}), make(chan struct{}), make(chan int, 1), make(chan struct{})
			u.commit = func(f *os.File, tmp, target string) error {
				u.lastUsed = time.Now().Add(-2 * transferIdleTimeout)
				close(entered)
				<-release
				return commitTempFile(f, tmp, target)
			}
			go func() { _, code := handleTransferUploadCommit(req); done <- code }()
			<-entered
			go func() {
				defer close(other)
				switch action {
				case "abort":
					_, _ = handleTransferUploadAbort(req)
				case "reconcile":
					_, _ = reconcileTransferCommand(j, "transfer-test", "canceled", "", "operator")
				case "expire":
					cleanupExpiredTransfers()
				}
			}()
			if action == "expire" {
				select {
				case <-other:
				case <-time.After(time.Second):
					close(release)
					<-done
					<-other
					t.Fatal("expiration scan waited for active publication")
				}
			} else {
				select {
				case <-other:
					close(release)
					<-done
					t.Fatal("competing finalizer passed active publication")
				case <-time.After(20 * time.Millisecond):
				}
			}
			close(release)
			if code := <-done; code != 200 {
				t.Fatal(code)
			}
			<-other
			if journalState(t, j) != "succeeded" {
				t.Fatal("competing finalizer overwrote commit")
			}
		})
	}
}

func TestTransferReconcileWaitsForStartBinding(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	target := filepath.Join(t.TempDir(), "out")
	req := reqBody{Path: &target, TotalBytes: int64Ptr(0), CommandId: stringPtr("transfer-test"), StreamId: stringPtr("s"), CommandSeq: int64Ptr(1)}
	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	t.Cleanup(func() { once.Do(func() { close(release) }) })
	start := make(chan map[string]any, 1)
	go func() {
		row, code := startJournaledTransferUpload(&config{journal: j}, req, func(b reqBody) (map[string]any, int) { close(entered); <-release; return handleTransferUploadStart(b) })
		row["code"] = code
		start <- row
	}()
	<-entered
	reconciled := make(chan error, 1)
	go func() {
		_, err := reconcileTransferCommand(j, "transfer-test", "canceled", "", "operator")
		reconciled <- err
	}()
	select {
	case err := <-reconciled:
		t.Fatalf("reconciled before upload binding: %v", err)
	case <-time.After(30 * time.Millisecond):
	}
	once.Do(func() { close(release) })
	row := <-start
	if row["code"] != 200 {
		t.Fatal(row)
	}
	if err := <-reconciled; err != nil {
		t.Fatal(err)
	}
	upload := reqBody{UploadId: stringPtr(row["uploadId"].(string))}
	if _, code := handleTransferUploadCommit(upload); code == 200 {
		t.Fatal("published reconciled upload")
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatal("target appeared", err)
	}
	if journalState(t, j) != "canceled" {
		t.Fatal("journal changed")
	}
}
func TestTransferRejectsInactiveJournalAndConflictingSettlement(t *testing.T) {
	t.Run("before-publication", func(t *testing.T) {
		u, j, req := consistentUpload(t)
		fillConsistentUpload(t, req)
		if _, err := j.reconcile("transfer-test", "canceled", "", "simulate stale record"); err != nil {
			t.Fatal(err)
		}
		if _, code := handleTransferUploadCommit(req); code != 409 {
			t.Fatal(code)
		}
		if _, err := os.Stat(u.path); !os.IsNotExist(err) {
			t.Fatal(err)
		}
	})
	t.Run("after-publication", func(t *testing.T) {
		u, j, req := consistentUpload(t)
		fillConsistentUpload(t, req)
		u.commit = func(f *os.File, tmp, target string) error {
			if err := commitTempFile(f, tmp, target); err != nil {
				return err
			}
			_, err := j.reconcile("transfer-test", "canceled", "", "simulate out-of-band modification")
			return err
		}
		if result, code := handleTransferUploadCommit(req); code != 409 || result["errorCode"] != "command_journal_conflict" || result["status"] != "canceled" {
			t.Fatal(code, result)
		}
	})
}
