package main

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func TestBusyUploadCommitDoesNotBlockUnrelatedDownload(t *testing.T) {
	entered, release := make(chan struct{}), make(chan struct{})
	var releaseOnce sync.Once
	releaseCommit := func() { releaseOnce.Do(func() { close(release) }) }
	committed := make(chan int, 1)
	commit := func(f *os.File, tmp, target string) error {
		close(entered)
		<-release
		return commitTempFile(f, tmp, target)
	}
	u, _, req := consistentUpload(t)
	fillConsistentUpload(t, req)
	u.commit = commit
	go func() { _, code := handleTransferUploadCommit(req); committed <- code }()
	<-entered
	defer func() {
		releaseCommit()
		if code := <-committed; code != 200 {
			t.Error("commit failed", code)
		}
	}()
	path := filepath.Join(t.TempDir(), "independent")
	if err := os.WriteFile(path, []byte("ten bytes!"), 0600); err != nil {
		t.Fatal(err)
	}
	type reply struct {
		body map[string]any
		code int
	}
	done := make(chan reply, 1)
	go func() {
		body, code := handleTransferDownloadStart(reqBody{Path: &path})
		done <- reply{body, code}
	}()
	defer func() {
		releaseCommit()
		result := <-done
		if id, ok := result.body["downloadId"].(string); ok {
			handleTransferDownloadClose(reqBody{DownloadId: &id})
		}
	}()
	select {
	case result := <-done:
		done <- result
		if result.code != 200 {
			t.Fatal(result.code, result.body)
		}
	case <-time.After(time.Second):
		t.Fatal("unrelated download waited for another upload's commit")
	}
}

func TestTransferSweepReclaimsBusySessionsOnLaterPass(t *testing.T) {
	for _, kind := range []string{"upload-v2", "download-v2"} {
		t.Run(kind, func(t *testing.T) {
			var lock, unlock, expire func()
			var exists func() bool
			switch kind {
			case "upload-v2":
				u, _, _ := consistentUpload(t)
				lock, unlock = u.mu.Lock, u.mu.Unlock
				expire = func() { u.lastUsed = time.Now().Add(-2 * transferIdleTimeout) }
				exists = func() bool { return getTransferUpload(u.id) != nil }
			default:
				path := filepath.Join(t.TempDir(), "download")
				if err := os.WriteFile(path, []byte("download"), 0600); err != nil {
					t.Fatal(err)
				}
				body, code := handleTransferDownloadStart(reqBody{Path: &path})
				if code != 200 {
					t.Fatal(code, body)
				}
				id := body["downloadId"].(string)
				d := getTransferDownload(id)
				lock, unlock = d.mu.Lock, d.mu.Unlock
				expire = func() { d.lastUsed = time.Now().Add(-2 * transferIdleTimeout) }
				exists = func() bool { return getTransferDownload(id) != nil }
				t.Cleanup(func() { handleTransferDownloadClose(reqBody{DownloadId: &id}) })
			}
			lock()
			expire()
			done := make(chan struct{})
			go func() { cleanupExpiredTransfers(); close(done) }()
			select {
			case <-done:
			case <-time.After(time.Second):
				unlock()
				<-done
				t.Fatal("expiration scan waited for a busy session")
			}
			kept := exists()
			unlock()
			if !kept {
				t.Fatal("scan reclaimed a busy session")
			}
			cleanupExpiredTransfers()
			if exists() {
				t.Fatal("later scan did not reclaim the now-idle expired session")
			}
		})
	}
}

func TestTransferSweepRetainsFailedSettlementForRetry(t *testing.T) {
	u, journal, req := consistentUpload(t)
	fillConsistentUpload(t, req)
	publications := 0
	u.commit = func(file *os.File, tmp, target string) error {
		publications++
		return commitTempFile(file, tmp, target)
	}
	u.finish = func() error { return errors.New("journal unavailable") }
	if _, code := handleTransferUploadCommit(req); code != 503 {
		t.Fatal(code)
	}
	u.mu.Lock()
	u.lastUsed = time.Now().Add(-2 * transferIdleTimeout)
	passed := make(chan struct{})
	go func() { cleanupExpiredTransfers(); close(passed) }()
	select {
	case <-passed:
	case <-time.After(time.Second):
		u.mu.Unlock()
		<-passed
		t.Fatal("scan waited for settlement lock")
	}
	if getTransferUpload(u.id) != u {
		u.mu.Unlock()
		t.Fatal("scan lost a pending journal settlement")
	}
	u.finish = nil
	u.mu.Unlock()
	cleanupExpiredTransfers()
	if getTransferUpload(u.id) != nil || publications != 1 || journalState(t, journal) != "succeeded" {
		t.Fatal("settlement retry lost or repeated the original publication")
	}
}
