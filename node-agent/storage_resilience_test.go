package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestCommandJournalBeginAtomicRunningAndRollback(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()

	cfg := &config{journal: j}
	// Install BEFORE UPDATE trigger on commands for atomic-begin-stream BEFORE calling commandJournalBegin:
	// proves commandJournalBegin lands status='running' + started_at in ONE atomic INSERT with zero UPDATEs
	// (reverting Ext-2 back to 2-tx begin()+markRunning() immediately fails here!).
	if _, err := j.db.Exec(`CREATE TRIGGER forbid_begin_update BEFORE UPDATE ON commands WHEN NEW.stream_id='atomic-begin-stream' BEGIN SELECT RAISE(ABORT, 'unexpected second UPDATE transaction on begin'); END`); err != nil {
		t.Fatal(err)
	}
	stream := "atomic-begin-stream"
	cmdID := "atomic-begin-cmd-1"
	seq := int64(1)
	h, payload, code := commandJournalBegin(cfg, reqBody{
		StreamId:   &stream,
		CommandId:  &cmdID,
		CommandSeq: &seq,
	}, "exec")
	if code != http.StatusOK || payload != nil || h == nil {
		t.Fatalf("commandJournalBegin failed: code=%d payload=%v h=%v", code, payload, h)
	}
	row, err := j.commandStatus(cmdID)
	if err != nil {
		t.Fatal(err)
	}
	if row["status"] != "running" {
		t.Fatalf("expected atomic beginRunning status=running, got %v", row["status"])
	}
	if row["startedAt"] == nil {
		t.Fatalf("expected startedAt to be set atomically on beginRunning, got %+v", row)
	}

	// Inject INSERT failure on commands table: MUST roll back streams.head_seq with zero orphan row!
	if _, err := j.db.Exec(`CREATE TRIGGER fail_cmd_insert BEFORE INSERT ON commands WHEN NEW.stream_id='rollback-stream' BEGIN SELECT RAISE(ABORT, 'injected insert failure'); END`); err != nil {
		t.Fatal(err)
	}
	rbStream := "rollback-stream"
	rbCmd := "rollback-cmd-1"
	rbSeq := int64(1)
	h2, payload2, code2 := commandJournalBegin(cfg, reqBody{
		StreamId:   &rbStream,
		CommandId:  &rbCmd,
		CommandSeq: &rbSeq,
	}, "exec")
	if code2 != http.StatusInternalServerError || h2 != nil || payload2 == nil {
		t.Fatalf("expected 500 on injected insert failure, got code=%d h=%v payload=%v", code2, h2, payload2)
	}
	head, err := j.head(rbStream)
	if err != nil {
		t.Fatal(err)
	}
	if head["headSeq"] != int64(0) || head["blockedBy"] != nil {
		t.Fatalf("failed beginRunning left orphan stream state: %+v", head)
	}
}

func TestBufferedCaptureWriterCoalescingAndRollbackErrorDurability(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()

	// 1. Coalescing: 1,000 tiny 20-byte writes (< 32 KiB total) -> 1 SQLite row after Close() with exact bytes.
	c := j.capture("command", "coalesce-1", "foreground")
	bw := newBufferedCaptureWriter(c, "stdout", resultChunkBytes, 0)
	line := []byte("0123456789abcdefghi\n")
	for i := 0; i < 1000; i++ {
		if _, err := bw.Write(line); err != nil {
			t.Fatal(err)
		}
	}
	bw.Close()
	var rowCount int
	if err := j.db.QueryRow(`SELECT COUNT(*) FROM result_chunks WHERE result_id=? AND section='stdout'`, c.id).Scan(&rowCount); err != nil {
		t.Fatal(err)
	}
	if rowCount != 1 {
		t.Fatalf("expected 1,000 tiny writes (20 KiB) to coalesce into 1 chunk row, got %d", rowCount)
	}
	got, err := j.loadResultSection(c.id, "stdout")
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, bytes.Repeat(line, 1000)) {
		t.Fatalf("coalesced stdout mismatch: got %d bytes", len(got))
	}

	// 2. Lazy periodic timer flush (background mode) flushes partial buffer without Close().
	cBg := j.capture("command", "coalesce-bg", "background")
	bgBuf := newBufferedCaptureWriter(cBg, "stdout", resultChunkBytes, 20*time.Millisecond)
	defer bgBuf.Close()
	_, _ = bgBuf.Write([]byte("live-partial-output"))
	deadline := time.Now().Add(500 * time.Millisecond)
	var live []byte
	for time.Now().Before(deadline) {
		live, _ = j.loadResultSection(cBg.id, "stdout")
		if string(live) == "live-partial-output" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if string(live) != "live-partial-output" {
		t.Fatalf("lazy timer flush did not persist partial background output: got %q", string(live))
	}

	// 3. Mid-batch INSERT error MUST roll back partial chunks AND durably persist capture_complete=0 + capture_error!
	cErr := j.capture("command", "batch-rollback", "foreground")
	triggerSQL := fmt.Sprintf(`CREATE TRIGGER fail_second_chunk BEFORE INSERT ON result_chunks WHEN NEW.result_id='%s' AND NEW.byte_offset>=%d BEGIN SELECT RAISE(ABORT, 'disk full mid-batch'); END`, cErr.id, resultChunkBytes)
	if _, err := j.db.Exec(triggerSQL); err != nil {
		t.Fatal(err)
	}
	big := bytes.Repeat([]byte("X"), resultChunkBytes+128)
	_, _ = cErr.writer("stdout").Write(big)
	var partialRows int
	if err := j.db.QueryRow(`SELECT COUNT(*) FROM result_chunks WHERE result_id=?`, cErr.id).Scan(&partialRows); err != nil {
		t.Fatal(err)
	}
	if partialRows != 0 {
		t.Fatalf("mid-batch INSERT failure leaked %d partial chunk rows instead of rolling back", partialRows)
	}
	var captureComplete int
	var captureError string
	if err := j.db.QueryRow(`SELECT capture_complete, capture_error FROM result_objects WHERE result_id=?`, cErr.id).Scan(&captureComplete, &captureError); err != nil {
		t.Fatal(err)
	}
	if captureComplete != 0 || !strings.Contains(captureError, "disk full mid-batch") {
		t.Fatalf("expected rolled-back write to persist capture_complete=0 and error, got complete=%d err=%q", captureComplete, captureError)
	}
}

func TestBgJournalBackgroundRetrySelfHealsWithoutPolling(t *testing.T) {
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

	id := "bg-self-heal-test"
	job := &bgJob{id: id, commandId: "cmd-self-heal", status: "done", stdout: newRingBuf(64), stderr: newRingBuf(64)}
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

	var fail atomic.Bool
	fail.Store(true)
	var calls atomic.Int64
	completeBgJournal(job, func() error {
		calls.Add(1)
		if fail.Load() {
			return errors.New("transient sqlite busy")
		}
		return nil
	})
	// Wait until background loop attempts at least once, then heal storage WITHOUT calling /bg/status or /bg/start.
	fail.Store(false)
	deadline := time.Now().Add(1 * time.Second)
	for time.Now().Before(deadline) {
		bgMu.Lock()
		done := job.done && job.pendingFinish == nil
		bgMu.Unlock()
		if done {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	bgMu.Lock()
	healed := job.done && job.pendingFinish == nil
	bgMu.Unlock()
	if !healed {
		t.Fatalf("background retry loop failed to self-heal without HTTP polling (calls=%d)", calls.Load())
	}
}

func TestAtomicWriteCleanupThrottle(t *testing.T) {
	dir := t.TempDir()
	staleAtomicCleanupMu.Lock()
	delete(staleAtomicCleanupSeen, filepath.Clean(dir))
	staleAtomicCleanupMu.Unlock()

	oldTime := time.Now().Add(-48 * time.Hour)
	stale1 := filepath.Join(dir, ".node-agent-tmp-stale-1")
	if err := os.WriteFile(stale1, []byte("old1"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(stale1, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	if err := atomicWriteFile(filepath.Join(dir, "a.txt"), []byte("hello"), 0o644, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(stale1); !os.IsNotExist(err) {
		t.Fatalf("expected first write to clean stale1, stat err=%v", err)
	}

	// Second write within throttle interval MUST NOT rescan directory.
	stale2 := filepath.Join(dir, ".node-agent-tmp-stale-2")
	if err := os.WriteFile(stale2, []byte("old2"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(stale2, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	if err := atomicWriteFile(filepath.Join(dir, "b.txt"), []byte("world"), 0o644, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(stale2); err != nil {
		t.Fatalf("expected throttled second write to skip directory scan and leave stale2 untouched, stat err=%v", err)
	}
}

func TestSettleTransferUploadDeterministicErrorIncludesStatus(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()

	cfg := &config{journal: j}
	targetPath := filepath.Join(dir, "bad-sha.bin")
	payload := []byte("actual-content")
	wrongSum := sha256.Sum256([]byte("different-content"))
	wrongHex := hex.EncodeToString(wrongSum[:])
	total := int64(len(payload))
	stream := "upload-status-stream"
	cmdID := "upload-status-cmd"
	seq := int64(1)

	startRes, startCode := handleTransferUploadStartWithConfig(cfg, reqBody{
		Path:       &targetPath,
		TotalBytes: &total,
		Sha256:     &wrongHex,
		StreamId:   &stream,
		CommandId:  &cmdID,
		CommandSeq: &seq,
	})
	if startCode != http.StatusOK {
		t.Fatalf("upload start failed: %d %+v", startCode, startRes)
	}
	uploadID, _ := startRes["uploadId"].(string)
	offset := int64(0)
	b64 := base64.StdEncoding.EncodeToString(payload)
	if partRes, partCode := handleTransferUploadPart(reqBody{UploadId: &uploadID, Offset: &offset, Data: &b64}); partCode != http.StatusOK {
		t.Fatalf("upload part failed: %d %+v", partCode, partRes)
	}
	commitRes, commitCode := handleTransferUploadCommitWithConfig(cfg, reqBody{UploadId: &uploadID})
	if commitCode != http.StatusUnprocessableEntity {
		t.Fatalf("expected 422 on sha256 mismatch, got %d %+v", commitCode, commitRes)
	}
	if commitRes["status"] != "failed" {
		t.Fatalf("expected deterministic 422 response to include status=failed, got %+v", commitRes)
	}
}
