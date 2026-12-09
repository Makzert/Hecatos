package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func waitQueueDepth(t *testing.T, mq *mutationQueue, want int) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if mq.Snapshot()["queueDepth"] == want {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for queueDepth=%d, got %+v", want, mq.Snapshot())
}

func TestMutationQueueFIFOAndNoLeakOnTimeoutOrCancel(t *testing.T) {
	mq := newMutationQueue(3)

	lease1, q1, err1 := mq.Acquire(context.Background(), "exec", "c1", "first", time.Second)
	if err1 != nil || lease1 == nil || q1 != 0 {
		t.Fatalf("first acquire failed: lease=%v q=%d err=%+v", lease1, q1, err1)
	}

	// Queue waiter 2 (survives), waiter 3 (cancels), and waiter 4 (survives) to prove strict FIFO.
	orderCh := make(chan string, 4)
	w2Done := make(chan *mutationLease, 1)
	go func() {
		l, waited, busy := mq.Acquire(context.Background(), "write", "c2", "/tmp/a", 2*time.Second)
		if busy != nil || l == nil || waited <= 0 {
			t.Errorf("waiter 2 failed: lease=%v waited=%d busy=%+v", l, waited, busy)
			w2Done <- nil
			return
		}
		orderCh <- "w2"
		w2Done <- l
	}()
	waitQueueDepth(t, mq, 1)

	cancelCtx, cancel := context.WithCancel(context.Background())
	w3Done := make(chan *mutationBusyError, 1)
	go func() {
		l, _, busy := mq.Acquire(cancelCtx, "write", "c3", "/tmp/b", 2*time.Second)
		if l != nil {
			l.Release()
			t.Errorf("canceled waiter 3 unexpectedly acquired lease")
		}
		w3Done <- busy
	}()
	waitQueueDepth(t, mq, 2)

	w4Done := make(chan *mutationLease, 1)
	go func() {
		l, waited, busy := mq.Acquire(context.Background(), "write", "c4", "/tmp/c", 2*time.Second)
		if busy != nil || l == nil || waited <= 0 {
			t.Errorf("waiter 4 failed: lease=%v waited=%d busy=%+v", l, waited, busy)
			w4Done <- nil
			return
		}
		orderCh <- "w4"
		w4Done <- l
	}()
	waitQueueDepth(t, mq, 3)

	// Queue is now at capacity (3/3): 5th waiter gets immediate 429 node_mutation_queue_full.
	_, _, fullErr := mq.Acquire(context.Background(), "write", "c5", "/tmp/d", time.Second)
	if fullErr == nil || fullErr.Status != http.StatusTooManyRequests || fullErr.ErrorCode != "node_mutation_queue_full" {
		t.Fatalf("expected 429 node_mutation_queue_full, got %+v", fullErr)
	}

	// Cancel waiter 3; it must cleanly vacate the queue without disrupting w2 -> w4 order.
	cancel()
	if busy := <-w3Done; busy == nil || !busy.Canceled {
		t.Fatalf("expected canceled error for waiter 3, got %+v", busy)
	}
	waitQueueDepth(t, mq, 2)

	// Waiter 6 times out with 409 node_mutation_busy.
	_, _, timeoutErr := mq.Acquire(context.Background(), "edit", "c6", "/tmp/e", 30*time.Millisecond)
	if timeoutErr == nil || timeoutErr.Status != http.StatusConflict || timeoutErr.ErrorCode != "node_mutation_busy" {
		t.Fatalf("expected 409 node_mutation_busy, got %+v", timeoutErr)
	}

	// Release lease1 -> waiter 2 must acquire first, then releasing lease2 hands to waiter 4.
	lease1.Release()
	lease2 := <-w2Done
	if lease2 == nil {
		t.Fatal("waiter 2 did not receive lease")
	}
	if got := <-orderCh; got != "w2" {
		t.Fatalf("unexpected first FIFO waiter: %s", got)
	}
	lease2.Release()

	lease4 := <-w4Done
	if lease4 == nil {
		t.Fatal("waiter 4 did not receive lease")
	}
	if got := <-orderCh; got != "w4" {
		t.Fatalf("unexpected second FIFO waiter: %s", got)
	}
	lease4.Release()

	// Slot must now be completely idle.
	snap := mq.Snapshot()
	if snap["busy"] != false || snap["queueDepth"] != 0 {
		t.Fatalf("expected idle queue after releases, got %+v", snap)
	}
}

func TestMutationQueueEnterDrainWakesWaitersWith409(t *testing.T) {
	mq := newMutationQueue(4)
	lease, _, busy := mq.Acquire(context.Background(), "update", "u1", "update", time.Second)
	if busy != nil || lease == nil {
		t.Fatalf("acquire failed: %+v", busy)
	}

	waiterErr := make(chan *mutationBusyError, 1)
	go func() {
		_, _, err := mq.Acquire(context.Background(), "write", "w1", "/tmp/x", 5*time.Second)
		waiterErr <- err
	}()
	waitQueueDepth(t, mq, 1)

	lease.EnterDrain("node-agent restarting after update")
	if err := <-waiterErr; err == nil || err.Status != http.StatusConflict || err.ErrorCode != "node_draining" {
		t.Fatalf("expected 409 node_draining for queued waiter, got %+v", err)
	}
	if _, _, err := mq.Acquire(context.Background(), "write", "w2", "/tmp/y", time.Second); err == nil || err.Status != http.StatusConflict || err.ErrorCode != "node_draining" {
		t.Fatalf("expected 409 node_draining for new arrival, got %+v", err)
	}
}

func TestMutationQueueHTTPExclusiveBgKillControlPlaneAndZeroJournalPollution(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatalf("openCommandJournal: %v", err)
	}
	cfg := &config{token: "test-token", journal: j, stateDir: dir}
	defer func() {
		killAllBg()
		waitBgDrain(5 * time.Second)
		stopBgJournalRetryLoop()
		_ = j.close()
	}()
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	postJSON := func(path string, body map[string]any) (int, map[string]any) {
		t.Helper()
		raw, _ := json.Marshal(body)
		req, err := http.NewRequest(http.MethodPost, srv.URL+path, strings.NewReader(string(raw)))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer test-token")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	sleepCmd := "sleep 15"
	quickCmd := "echo probe-ok"
	if runtime.GOOS == "windows" {
		sleepCmd = "ping -n 16 127.0.0.1 >nul"
		quickCmd = "echo probe-ok"
	}

	// 1. Start an explicit exclusive bg job.
	status, startRes := postJSON("/bg/start", map[string]any{
		"command":          sleepCmd,
		"mutationLane":     "exclusive",
		"streamId":         "node:test",
		"commandId":        "cmd-bg-1",
		"commandSessionId": "sess-1",
		"commandSeq":       1,
	})
	if status != http.StatusOK {
		t.Fatalf("/bg/start exclusive failed: status=%d res=%+v", status, startRes)
	}
	bgID, _ := startRes["bgId"].(string)
	if bgID == "" {
		t.Fatalf("missing bgId: %+v", startRes)
	}

	// 2. /health must immediately report busy=true with holder.bgId and runningBgJobs.
	hStatus, health := postJSON("/health", map[string]any{})
	if hStatus != http.StatusOK {
		t.Fatalf("/health failed: %d", hStatus)
	}
	laneSnap, _ := health["mutationLane"].(map[string]any)
	holder, _ := laneSnap["holder"].(map[string]any)
	if laneSnap["busy"] != true || holder["bgId"] != bgID {
		t.Fatalf("unexpected /health mutationLane: %+v", laneSnap)
	}

	// 3. A competing /write with queueWaitMs=50 must return 409 node_mutation_busy
	//    with holder.bgId AND must NOT advance journal headSeq (still 1!).
	targetFile := filepath.Join(dir, "config.txt")
	wStatus, wRes := postJSON("/write", map[string]any{
		"path":             targetFile,
		"content":          "blocked",
		"queueWaitMs":      50,
		"streamId":         "node:test",
		"commandId":        "cmd-write-2",
		"commandSessionId": "sess-1",
		"commandSeq":       2,
	})
	if wStatus != http.StatusConflict || wRes["errorCode"] != "node_mutation_busy" {
		t.Fatalf("expected 409 node_mutation_busy on /write, got %d %+v", wStatus, wRes)
	}
	wHolder, _ := wRes["holder"].(map[string]any)
	if wHolder["bgId"] != bgID {
		t.Fatalf("409 holder.bgId = %v, want %s", wHolder["bgId"], bgID)
	}
	if _, statErr := os.Stat(targetFile); !os.IsNotExist(statErr) {
		t.Fatalf("blocked /write unexpectedly created target file")
	}
	headStatus, head := postJSON("/command/head", map[string]any{"streamId": "node:test"})
	if headStatus != http.StatusOK || head["headSeq"] != float64(1) {
		t.Fatalf("rejected /write polluted journal headSeq: %+v", head)
	}

	// 4. Invalid mutationLane="detached" on /write must return 400.
	badStatus, _ := postJSON("/write", map[string]any{
		"path":         targetFile,
		"content":      "bad",
		"mutationLane": "detached",
	})
	if badStatus != http.StatusBadRequest {
		t.Fatalf("expected 400 for detached /write, got %d", badStatus)
	}

	// 5. Detached /bg/start (concurrent probe / node_bg) MUST NOT block behind exclusive bg job.
	detStatus, detRes := postJSON("/bg/start", map[string]any{
		"command":          quickCmd,
		"mutationLane":     "detached",
		"streamId":         "node:test",
		"commandId":        "cmd-detached-2",
		"commandSessionId": "sess-1",
		"commandSeq":       2,
	})
	if detStatus != http.StatusOK {
		t.Fatalf("detached /bg/start blocked unexpectedly: %d %+v", detStatus, detRes)
	}

	// 6. /bg/kill is on controlCommandEndpoint and MUST NOT deadlock behind exclusive bg job!
	killStatus, killRes := postJSON("/bg/kill", map[string]any{
		"bgId":             bgID,
		"streamId":         "node:test",
		"commandId":        "cmd-kill-3",
		"commandSessionId": "sess-1",
		"commandSeq":       3,
	})
	if killStatus != http.StatusOK {
		t.Fatalf("/bg/kill failed or deadlocked: %d %+v", killStatus, killRes)
	}

	// 7. Once bg job exits and releases lease, /write must succeed cleanly!
	w2Status, w2Res := postJSON("/write", map[string]any{
		"path":             targetFile,
		"content":          "after-kill",
		"queueWaitMs":      3000,
		"streamId":         "node:test",
		"commandId":        "cmd-write-4",
		"commandSessionId": "sess-1",
		"commandSeq":       4,
	})
	if w2Status != http.StatusOK {
		t.Fatalf("/write after /bg/kill failed: %d %+v", w2Status, w2Res)
	}

	// 8. /uninstall with dryRun=true MUST NOT drain/brick the node!
	uStatus, uRes := postJSON("/uninstall", map[string]any{"dryRun": true})
	if uStatus != http.StatusOK || uRes["dryRun"] != true {
		t.Fatalf("/uninstall dryRun failed: %d %+v", uStatus, uRes)
	}
	w3Status, w3Res := postJSON("/write", map[string]any{
		"path":             targetFile,
		"content":          "after-dryrun",
		"streamId":         "node:test",
		"commandId":        "cmd-write-5",
		"commandSessionId": "sess-1",
		"commandSeq":       5,
	})
	if w3Status != http.StatusOK {
		t.Fatalf("/write after /uninstall dryRun failed (node bricked!): %d %+v", w3Status, w3Res)
	}

	// 9. Verify queued /write reports queuedMs > 0 in HTTP response without persisting queuedMs in journal row.
	holdLease, _, holdBusy := cfg.mutationQueue.Acquire(context.Background(), "test-hold", "hold-1", "hold", time.Second)
	if holdBusy != nil || holdLease == nil {
		t.Fatalf("test-hold acquire failed: %+v", holdBusy)
	}
	go func() {
		time.Sleep(40 * time.Millisecond)
		holdLease.Release()
	}()
	w4Status, w4Res := postJSON("/write", map[string]any{
		"path":             targetFile,
		"content":          "queued-write",
		"queueWaitMs":      2000,
		"streamId":         "node:test",
		"commandId":        "cmd-write-6",
		"commandSessionId": "sess-1",
		"commandSeq":       6,
	})
	if w4Status != http.StatusOK {
		t.Fatalf("queued /write failed: %d %+v", w4Status, w4Res)
	}
	if qms, ok := w4Res["queuedMs"].(float64); !ok || qms <= 0 {
		t.Fatalf("expected queuedMs > 0 on queued /write response, got %+v", w4Res)
	}
	stCode, stRes := postJSON("/command/status", map[string]any{"commandId": "cmd-write-6"})
	if stCode != http.StatusOK {
		t.Fatalf("/command/status failed: %d %+v", stCode, stRes)
	}
	if rawResult, _ := stRes["result"].(string); strings.Contains(rawResult, "queuedMs") {
		t.Fatalf("queuedMs must not pollute persisted journal result: %s", rawResult)
	}
}

func TestMutationQueueReleasedBeforeExecSem429(t *testing.T) {
	cfg := &config{token: "test-token"}
	srv := httptest.NewServer(handlerWithExecLimit(cfg, time.Now(), 1))
	defer srv.Close()

	sleepCmd := "sleep 5"
	if runtime.GOOS == "windows" {
		sleepCmd = "ping -n 6 127.0.0.1 >nul"
	}

	doPost := func(path string, body map[string]any) (int, map[string]any) {
		raw, _ := json.Marshal(body)
		req, err := http.NewRequest(http.MethodPost, srv.URL+path, strings.NewReader(string(raw)))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Authorization", "Bearer test-token")
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	// Fill the single execSem slot with a detached /exec (does not hold mutationQueue).
	detDone := make(chan int, 1)
	jobID := "sem-429-" + randHex(4)
	go func() {
		code, _ := doPost("/exec", map[string]any{"command": sleepCmd, "jobId": jobID, "mutationLane": "detached"})
		detDone <- code
	}()
	deadline := time.Now().Add(3 * time.Second)
	running := false
	for time.Now().Before(deadline) {
		code, st := doPost("/job/status", map[string]any{"jobId": jobID})
		if code == http.StatusOK && st["status"] == "running" {
			running = true
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !running {
		t.Fatalf("timed out waiting for detached /exec %s to start", jobID)
	}

	// Exclusive /exec acquires mutationQueue, then hits full execSem -> must release mutationQueue BEFORE writing 429.
	code429, _ := doPost("/exec", map[string]any{"command": "echo hi", "mutationLane": "exclusive"})
	if code429 != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on full execSem (exclusive), got %d", code429)
	}
	if snap := cfg.mutationQueue.Snapshot(); snap["busy"] != false {
		t.Fatalf("mutationQueue still busy after exclusive execSem 429 response: %+v", snap)
	}

	// Shared (default) /exec acquires shared lease, then hits full execSem -> must release shared lease BEFORE writing 429.
	sharedCode429, _ := doPost("/exec", map[string]any{"command": "echo hi-shared"})
	if sharedCode429 != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on full execSem (shared), got %d", sharedCode429)
	}
	cfg.mutationQueue.mu.Lock()
	leakedShared := cfg.mutationQueue.sharedCount
	cfg.mutationQueue.mu.Unlock()
	if leakedShared != 0 {
		t.Fatalf("mutationQueue.sharedCount = %d after shared execSem 429 response, want 0", leakedShared)
	}

	_, _ = doPost("/job/cancel", map[string]any{"jobId": jobID})
	<-detDone
}

func TestJournalRequestHashIgnoresMutationQueueParams(t *testing.T) {
	path := "/tmp/hash-compat.txt"
	content := "hello"
	baseHash, _ := journalRequest(reqBody{Path: &path, Content: &content}, "write")

	lane := "exclusive"
	wait := 5000
	hold := int64(15000)
	withQueueHash, _ := journalRequest(reqBody{Path: &path, Content: &content, MutationLane: &lane, QueueWaitMs: &wait, LeaseHoldMs: &hold}, "write")
	if baseHash != withQueueHash {
		t.Fatalf("requestHash changed when MutationLane/QueueWaitMs/LeaseHoldMs set: base=%s withQueue=%s", baseHash, withQueueHash)
	}
}

func TestCommandHeadPrioritizesUnknownOverEarlierRunningBgStart(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatalf("openCommandJournal: %v", err)
	}
	defer j.close()

	stream := "node:priority-test"
	cmd1, cmd2 := "bg-1", "write-2"
	seq1, seq2 := int64(1), int64(2)
	c1 := "sleep 60"
	p2 := filepath.Join(dir, "f.txt")
	content := "abc"

	// seq=1: live running bg-start
	if _, err := j.beginRunning(reqBody{StreamId: &stream, CommandId: &cmd1, CommandSeq: &seq1, Command: &c1}, "bg-start"); err != nil {
		t.Fatalf("begin bg-start: %v", err)
	}
	// seq=2: write that ends up status='unknown'
	h2, err := j.beginRunning(reqBody{StreamId: &stream, CommandId: &cmd2, CommandSeq: &seq2, Path: &p2, Content: &content}, "write")
	if err != nil {
		t.Fatalf("begin write: %v", err)
	}
	if err := j.finish(h2, "unknown", map[string]any{"error": "uncertain"}, nil, false, "uncertain"); err != nil {
		t.Fatalf("finish unknown: %v", err)
	}

	head, err := j.head(stream)
	if err != nil {
		t.Fatalf("head: %v", err)
	}
	blocked, _ := head["blockedBy"].(map[string]any)
	if blocked == nil || blocked["commandId"] != cmd2 || blocked["status"] != "unknown" {
		t.Fatalf("expected head.blockedBy to prioritize seq=2 unknown over seq=1 running bg-start, got %+v", blocked)
	}
}

func TestCommandHeadFiveTierPriority(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatalf("openCommandJournal: %v", err)
	}
	defer j.close()

	cfg := &config{token: "tok", journal: j}
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	queryHeadBlocked := func(stream string) map[string]any {
		t.Helper()
		code, body := postTestJSONURL(t, srv.URL, "tok", "/command/head", map[string]any{"streamId": stream})
		if code != http.StatusOK {
			t.Fatalf("/command/head %s status=%d body=%+v", stream, code, body)
		}
		blocked, _ := body["blockedBy"].(map[string]any)
		if blocked == nil {
			t.Fatalf("/command/head %s missing blockedBy: %+v", stream, body)
		}
		return blocked
	}

	// (a) seq=1 (running, transfer-upload) + seq=2 (unknown, write) -> returns seq=2 (tier 0 > tier 3)
	t.Run("unknown_beats_running_transfer_upload", func(t *testing.T) {
		stream := "node:tier-unknown"
		cmd1, cmd2 := "up-1", "write-2"
		seq1, seq2 := int64(1), int64(2)
		p1, p2 := filepath.Join(dir, "up1.bin"), filepath.Join(dir, "w2.txt")
		content := "hello"
		if _, err := j.beginRunning(reqBody{StreamId: &stream, CommandId: &cmd1, CommandSeq: &seq1, Path: &p1}, "transfer-upload"); err != nil {
			t.Fatalf("begin transfer-upload: %v", err)
		}
		h2, err := j.beginRunning(reqBody{StreamId: &stream, CommandId: &cmd2, CommandSeq: &seq2, Path: &p2, Content: &content}, "write")
		if err != nil {
			t.Fatalf("begin write: %v", err)
		}
		if err := j.finish(h2, "unknown", map[string]any{"error": "uncertain"}, nil, false, "uncertain"); err != nil {
			t.Fatalf("finish unknown: %v", err)
		}
		blocked := queryHeadBlocked(stream)
		if blocked["commandId"] != cmd2 || blocked["commandSeq"] != float64(2) || blocked["status"] != "unknown" {
			t.Fatalf("got blockedBy=%+v, want seq=2 (%s, unknown)", blocked, cmd2)
		}
	})

	// (b) seq=1 (running, transfer-upload) + seq=2 (accepted, exec) -> returns seq=2 (tier 1 > tier 3)
	t.Run("accepted_beats_running_transfer_upload", func(t *testing.T) {
		stream := "node:tier-accepted"
		cmd1, cmd2 := "up-b1", "exec-b2"
		seq1, seq2 := int64(1), int64(2)
		p1 := filepath.Join(dir, "upb1.bin")
		execCmd := "echo hi"
		if _, err := j.beginRunning(reqBody{StreamId: &stream, CommandId: &cmd1, CommandSeq: &seq1, Path: &p1}, "transfer-upload"); err != nil {
			t.Fatalf("begin transfer-upload: %v", err)
		}
		if _, err := j.begin(reqBody{StreamId: &stream, CommandId: &cmd2, CommandSeq: &seq2, Command: &execCmd}, "exec"); err != nil {
			t.Fatalf("begin accepted exec: %v", err)
		}
		blocked := queryHeadBlocked(stream)
		if blocked["commandId"] != cmd2 || blocked["commandSeq"] != float64(2) || blocked["status"] != "accepted" {
			t.Fatalf("got blockedBy=%+v, want seq=2 (%s, accepted)", blocked, cmd2)
		}
	})

	// (c) running transfer-upload beats running bg-start in both seq orders (tier 3 > tier 4)
	t.Run("running_transfer_upload_beats_running_bg_start", func(t *testing.T) {
		stream := "node:tier-bg"
		cmd1, cmd2 := "up-c1", "bg-c2"
		seq1, seq2 := int64(1), int64(2)
		p1 := filepath.Join(dir, "upc1.bin")
		bgCmd := "sleep 60"
		if _, err := j.beginRunning(reqBody{StreamId: &stream, CommandId: &cmd1, CommandSeq: &seq1, Path: &p1}, "transfer-upload"); err != nil {
			t.Fatalf("begin transfer-upload: %v", err)
		}
		if _, err := j.beginRunning(reqBody{StreamId: &stream, CommandId: &cmd2, CommandSeq: &seq2, Command: &bgCmd}, "bg-start"); err != nil {
			t.Fatalf("begin bg-start: %v", err)
		}
		blocked := queryHeadBlocked(stream)
		if blocked["commandId"] != cmd1 || blocked["commandSeq"] != float64(1) || blocked["kind"] != "transfer-upload" {
			t.Fatalf("got blockedBy=%+v, want seq=1 (%s, transfer-upload)", blocked, cmd1)
		}

		// Reversed seq order strictly falsifies tier 3 > tier 4 (cannot pass via seq tie-break alone).
		streamRev := "node:tier-bg-rev"
		bgFirst, upSecond := "bg-c1-rev", "up-c2-rev"
		p2 := filepath.Join(dir, "upc2.bin")
		if _, err := j.beginRunning(reqBody{StreamId: &streamRev, CommandId: &bgFirst, CommandSeq: &seq1, Command: &bgCmd}, "bg-start"); err != nil {
			t.Fatalf("begin bg-start (rev): %v", err)
		}
		if _, err := j.beginRunning(reqBody{StreamId: &streamRev, CommandId: &upSecond, CommandSeq: &seq2, Path: &p2}, "transfer-upload"); err != nil {
			t.Fatalf("begin transfer-upload (rev): %v", err)
		}
		blockedRev := queryHeadBlocked(streamRev)
		if blockedRev["commandId"] != upSecond || blockedRev["commandSeq"] != float64(2) || blockedRev["kind"] != "transfer-upload" {
			t.Fatalf("got blockedBy=%+v, want seq=2 (%s, transfer-upload) beating seq=1 bg-start", blockedRev, upSecond)
		}
	})

	// (d) seq=1 (running, transfer-upload) + seq=2 (running, exec) -> returns seq=2 (tier 2 > tier 3)
	t.Run("running_exec_beats_running_transfer_upload", func(t *testing.T) {
		stream := "node:tier-running-exec"
		cmd1, cmd2 := "up-d1", "exec-d2"
		seq1, seq2 := int64(1), int64(2)
		p1 := filepath.Join(dir, "upd1.bin")
		execCmd := "echo run"
		if _, err := j.beginRunning(reqBody{StreamId: &stream, CommandId: &cmd1, CommandSeq: &seq1, Path: &p1}, "transfer-upload"); err != nil {
			t.Fatalf("begin transfer-upload: %v", err)
		}
		if _, err := j.beginRunning(reqBody{StreamId: &stream, CommandId: &cmd2, CommandSeq: &seq2, Command: &execCmd}, "exec"); err != nil {
			t.Fatalf("begin running exec: %v", err)
		}
		blocked := queryHeadBlocked(stream)
		if blocked["commandId"] != cmd2 || blocked["commandSeq"] != float64(2) || blocked["status"] != "running" {
			t.Fatalf("got blockedBy=%+v, want seq=2 (%s, running)", blocked, cmd2)
		}
	})
}

func TestMutationQueueConcurrentStressRace(t *testing.T) {
	mq := newMutationQueue(32)
	var wg sync.WaitGroup
	var handoffCount atomic.Int64
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
			defer cancel()
			lease, queuedMs, busy := mq.Acquire(ctx, "write", fmt.Sprintf("c-%d", idx), "stress", 150*time.Millisecond)
			if busy != nil {
				return
			}
			if queuedMs > 0 {
				handoffCount.Add(1)
			}
			time.Sleep(3 * time.Millisecond)
			lease.Release()
		}(i)
	}
	wg.Wait()
	if handoffCount.Load() == 0 {
		t.Fatalf("expected real waiter handoffs (handoffCount > 0), got 0")
	}
	snap := mq.Snapshot()
	if snap["busy"] != false || snap["queueDepth"] != 0 {
		t.Fatalf("queue leaked state after concurrent stress: %+v", snap)
	}
}

func TestMutationQueueDrainRejectsWaitersAndActiveReleaseDoesNotWake(t *testing.T) {
	mq := newMutationQueue(4)
	activeLease, _, busy := mq.Acquire(context.Background(), "exec", "c-active", "sleep 10", time.Second)
	if busy != nil || activeLease == nil {
		t.Fatalf("initial acquire failed: %+v", busy)
	}

	var acquiredAfterDrain atomic.Bool
	waiterErr := make(chan *mutationBusyError, 2)
	for i := 0; i < 2; i++ {
		go func(idx int) {
			l, _, err := mq.Acquire(context.Background(), "write", fmt.Sprintf("w-%d", idx), "/tmp/w", 5*time.Second)
			if l != nil {
				acquiredAfterDrain.Store(true)
				l.Release()
			}
			waiterErr <- err
		}(i)
	}
	waitQueueDepth(t, mq, 2)

	// Lease-free Drain (used by gracefulStop BEFORE killAllJobs).
	mq.Drain("node-agent shutting down")
	for i := 0; i < 2; i++ {
		err := <-waiterErr
		if err == nil || err.Status != http.StatusConflict || err.ErrorCode != "node_draining" {
			t.Fatalf("queued waiter %d got %+v, want 409 node_draining", i, err)
		}
	}
	if err := mq.IsDraining(); err == nil || err.Status != http.StatusConflict || err.ErrorCode != "node_draining" {
		t.Fatalf("IsDraining() = %+v, want 409 node_draining", err)
	}
	if _, _, err := mq.Acquire(context.Background(), "write", "w-new", "/tmp/new", time.Second); err == nil || err.Status != http.StatusConflict || err.ErrorCode != "node_draining" {
		t.Fatalf("new Acquire during Drain got %+v, want 409 node_draining", err)
	}

	// Releasing the active holder's lease (as happens after killAllJobs) must
	// NEVER wake a waiter or clear the draining state.
	activeLease.Release()
	if acquiredAfterDrain.Load() {
		t.Fatal("releasing active lease after Drain unexpectedly handed off to a waiter")
	}
	if _, _, err := mq.Acquire(context.Background(), "write", "w-after-release", "/tmp/after", time.Second); err == nil || err.Status != http.StatusConflict || err.ErrorCode != "node_draining" {
		t.Fatalf("Acquire after active release during Drain got %+v, want 409 node_draining", err)
	}
}

func TestMutationQueueDetachedEndpointsRejectDuringDrainBeforeJournaling(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatalf("openCommandJournal: %v", err)
	}
	defer j.close()

	cfg := &config{token: "test-token", journal: j, stateDir: dir}
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	// Create a session before draining so we can test detached /session/exec during drain.
	var sessID string
	if runtime.GOOS != "windows" {
		code, sessRes := postTestJSONURL(t, srv.URL, "test-token", "/session/create", map[string]any{
			"streamId":         "drain-setup-stream",
			"commandId":        "drain-sess-create-1",
			"commandSessionId": "sess-drain",
			"commandSeq":       1,
		})
		if code != http.StatusOK {
			t.Fatalf("/session/create failed: %d %+v", code, sessRes)
		}
		sessID = sessRes["sessionId"].(string)
		t.Cleanup(func() { _, _ = handleSessionClose(reqBody{SessionId: &sessID}) })
	}

	cfg.mutationQueue.Drain("node-agent shutting down")

	// 1. Detached /exec must return 409 node_draining BEFORE journaling.
	code, res := postTestJSONURL(t, srv.URL, "test-token", "/exec", map[string]any{
		"command":          "echo should-not-run",
		"mutationLane":     "detached",
		"streamId":         "drain-stream",
		"commandId":        "drain-exec-1",
		"commandSessionId": "sess-drain",
		"commandSeq":       1,
	})
	if code != http.StatusConflict || res["errorCode"] != "node_draining" {
		t.Fatalf("detached /exec during drain got %d %+v, want 409 node_draining", code, res)
	}

	// 2. Detached /bg/start (and default non-exclusive /bg/start) must return 409 node_draining BEFORE journaling.
	for _, lane := range []string{"detached", ""} {
		body := map[string]any{
			"command":          "echo should-not-run",
			"streamId":         "drain-stream",
			"commandId":        "drain-bg-" + lane,
			"commandSessionId": "sess-drain",
			"commandSeq":       1,
		}
		if lane != "" {
			body["mutationLane"] = lane
		}
		code, res = postTestJSONURL(t, srv.URL, "test-token", "/bg/start", body)
		if code != http.StatusConflict || res["errorCode"] != "node_draining" {
			t.Fatalf("/bg/start (lane=%q) during drain got %d %+v, want 409 node_draining", lane, code, res)
		}
	}

	// 3. Detached /session/exec must return 409 node_draining BEFORE journaling.
	if sessID != "" {
		code, res = postTestJSONURL(t, srv.URL, "test-token", "/session/exec", map[string]any{
			"sessionId":        sessID,
			"command":          "echo should-not-run",
			"mutationLane":     "detached",
			"streamId":         "drain-stream",
			"commandId":        "drain-sess-1",
			"commandSessionId": "sess-drain",
			"commandSeq":       1,
		})
		if code != http.StatusConflict || res["errorCode"] != "node_draining" {
			t.Fatalf("detached /session/exec during drain got %d %+v, want 409 node_draining", code, res)
		}
	}

	// Verify ZERO journal pollution on drain-stream.
	headCode, head := postTestJSONURL(t, srv.URL, "test-token", "/command/head", map[string]any{"streamId": "drain-stream"})
	if headCode != http.StatusOK || head["headSeq"] != float64(0) {
		t.Fatalf("draining rejections polluted journal headSeq: %d %+v", headCode, head)
	}
}

func TestMutationQueueBgStartLeaseReleasedBeforeDoneObserved(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatalf("openCommandJournal: %v", err)
	}
	cfg := &config{token: "test-token", journal: j, stateDir: dir}
	defer func() {
		killAllBg()
		waitBgDrain(5 * time.Second)
		stopBgJournalRetryLoop()
		_ = j.close()
	}()
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	target := filepath.Join(dir, "after-bg.txt")
	seq := 0
	for iter := 0; iter < 15; iter++ {
		seq++
		code, startRes := postTestJSONURL(t, srv.URL, "test-token", "/bg/start", map[string]any{
			"command":          "echo fast-done",
			"mutationLane":     "exclusive",
			"streamId":         "bg-release-order-stream",
			"commandId":        fmt.Sprintf("bg-rel-start-%d", iter),
			"commandSessionId": "sess-rel",
			"commandSeq":       seq,
		})
		if code != http.StatusOK {
			t.Fatalf("iter %d /bg/start failed: %d %+v", iter, code, startRes)
		}
		bgID := startRes["bgId"].(string)

		// Poll /bg/status until terminal AND finalizing == false (job.done == true).
		deadline := time.Now().Add(5 * time.Second)
		observedDone := false
		for time.Now().Before(deadline) {
			stCode, stRes := postTestJSONURL(t, srv.URL, "test-token", "/bg/status", map[string]any{"bgId": bgID})
			if stCode == http.StatusOK && stRes["status"] != "running" && stRes["finalizing"] == false {
				observedDone = true
				break
			}
			time.Sleep(5 * time.Millisecond)
		}
		if !observedDone {
			t.Fatalf("iter %d timed out waiting for bg %s done", iter, bgID)
		}

		// Immediate queueWaitMs=0 mutating /write MUST succeed (never transient 409).
		seq++
		wCode, wRes := postTestJSONURL(t, srv.URL, "test-token", "/write", map[string]any{
			"path":             target,
			"content":          fmt.Sprintf("iter-%d", iter),
			"queueWaitMs":      0,
			"streamId":         "bg-release-order-stream",
			"commandId":        fmt.Sprintf("bg-rel-write-%d", iter),
			"commandSessionId": "sess-rel",
			"commandSeq":       seq,
		})
		if wCode != http.StatusOK {
			t.Fatalf("iter %d immediate queueWaitMs=0 /write after bg done got %d %+v (lease released after job.done!)", iter, wCode, wRes)
		}
	}
}

func TestMutationQueue409HintIsClientAgnostic(t *testing.T) {
	mq := newMutationQueue(4)
	lease, _, err := mq.Acquire(context.Background(), "bg-start", "cmd-1", "sleep 30", time.Second)
	if err != nil || lease == nil {
		t.Fatalf("acquire failed: %+v", err)
	}
	defer lease.Release()
	lease.AttachBgID("bg-abc123")

	_, _, busy := mq.Acquire(context.Background(), "write", "cmd-2", "/tmp/x", 0)
	if busy == nil || busy.Status != http.StatusConflict {
		t.Fatalf("expected 409 busy, got %+v", busy)
	}
	hint, _ := busy.Payload["hint"].(string)
	if !strings.Contains(hint, "bg-abc123") {
		t.Fatalf("expected hint to mention bgId, got %q", hint)
	}
	for _, forbidden := range []string{"node_wait(", "node_bg(", "node_exec"} {
		if strings.Contains(hint, forbidden) {
			t.Fatalf("hint must be client-agnostic and not reference %q: %q", forbidden, hint)
		}
	}
}

func TestMutationQueueHealthRunningBgJobsAndAfterExit(t *testing.T) {
	dir := t.TempDir()
	cfg := &config{token: "test-token", stateDir: dir}
	defer func() {
		killAllBg()
		waitBgDrain(5 * time.Second)
	}()
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	sleepCmd := "sleep 15"
	if runtime.GOOS == "windows" {
		sleepCmd = "ping -n 16 127.0.0.1 >nul"
	}
	code, startRes := postTestJSONURL(t, srv.URL, "test-token", "/bg/start", map[string]any{
		"command":      sleepCmd,
		"mutationLane": "exclusive",
	})
	if code != http.StatusOK {
		t.Fatalf("/bg/start failed: %d %+v", code, startRes)
	}
	bgID := startRes["bgId"].(string)

	// While running: /health must show mutationLane.busy=true, runningBgCount>=1,
	// and our bgID in runningBgJobs with holdsMutationLane=true.
	hCode, health := postTestJSONURL(t, srv.URL, "test-token", "/health", map[string]any{})
	if hCode != http.StatusOK {
		t.Fatalf("/health failed: %d", hCode)
	}
	if count, _ := health["runningBgCount"].(float64); count < 1 {
		t.Fatalf("expected runningBgCount >= 1, got %#v", health["runningBgCount"])
	}
	jobsList, _ := health["runningBgJobs"].([]any)
	found := false
	for _, raw := range jobsList {
		item, _ := raw.(map[string]any)
		if item["bgId"] == bgID {
			found = true
			if item["holdsMutationLane"] != true {
				t.Fatalf("expected holdsMutationLane=true for %s, got %+v", bgID, item)
			}
		}
	}
	if !found {
		t.Fatalf("runningBgJobs missing %s: %+v", bgID, jobsList)
	}

	// Kill and wait for completion.
	killCode, _ := postTestJSONURL(t, srv.URL, "test-token", "/bg/kill", map[string]any{"bgId": bgID})
	if killCode != http.StatusOK {
		t.Fatalf("/bg/kill failed: %d", killCode)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		_, st := postTestJSONURL(t, srv.URL, "test-token", "/bg/status", map[string]any{"bgId": bgID})
		if st["status"] != "running" && st["finalizing"] == false {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	// After exit: /health must report mutationLane.busy=false and our bgID no longer in runningBgJobs.
	hCode, healthAfter := postTestJSONURL(t, srv.URL, "test-token", "/health", map[string]any{})
	if hCode != http.StatusOK {
		t.Fatalf("/health after exit failed: %d", hCode)
	}
	laneAfter, _ := healthAfter["mutationLane"].(map[string]any)
	if laneAfter["busy"] != false {
		t.Fatalf("expected mutationLane.busy=false after bg exit, got %+v", laneAfter)
	}
	jobsAfter, _ := healthAfter["runningBgJobs"].([]any)
	for _, raw := range jobsAfter {
		item, _ := raw.(map[string]any)
		if item["bgId"] == bgID {
			t.Fatalf("exited bg job %s still listed in runningBgJobs: %+v", bgID, jobsAfter)
		}
	}
}

func TestMutationQueueTransferUploadCommitBusyAndQueueWait(t *testing.T) {
	dir := t.TempDir()
	cfg := &config{token: "test-token", stateDir: dir}
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	target := filepath.Join(dir, "uploaded.bin")
	payload := []byte("hello-upload-commit")
	code, upStart := postTestJSONURL(t, srv.URL, "test-token", "/transfer/upload/start", map[string]any{
		"path":       target,
		"totalBytes": len(payload),
	})
	if code != http.StatusOK {
		t.Fatalf("/transfer/upload/start failed: %d %+v", code, upStart)
	}
	uploadID := upStart["uploadId"].(string)

	code, partRes := postTestJSONURL(t, srv.URL, "test-token", "/transfer/upload/part", map[string]any{
		"uploadId": uploadID,
		"offset":   0,
		"data":     base64.StdEncoding.EncodeToString(payload),
	})
	if code != http.StatusOK {
		t.Fatalf("/transfer/upload/part failed: %d %+v", code, partRes)
	}

	// Hold the mutation lane.
	holdLease, _, busy := cfg.mutationQueue.Acquire(context.Background(), "exec", "hold-upload", "make build", time.Second)
	if busy != nil || holdLease == nil {
		t.Fatalf("hold acquire failed: %+v", busy)
	}

	// 1. /transfer/upload/commit with queueWaitMs=0 must return 409 node_mutation_busy.
	cCode, cRes := postTestJSONURL(t, srv.URL, "test-token", "/transfer/upload/commit", map[string]any{
		"uploadId":    uploadID,
		"queueWaitMs": 0,
	})
	if cCode != http.StatusConflict || cRes["errorCode"] != "node_mutation_busy" {
		holdLease.Release()
		t.Fatalf("/transfer/upload/commit while busy got %d %+v, want 409 node_mutation_busy", cCode, cRes)
	}

	// 2. Release hold after 40ms while /transfer/upload/commit waits with queueWaitMs=2000 -> 200 OK with queuedMs > 0.
	go func() {
		time.Sleep(40 * time.Millisecond)
		holdLease.Release()
	}()
	cCode, cRes = postTestJSONURL(t, srv.URL, "test-token", "/transfer/upload/commit", map[string]any{
		"uploadId":    uploadID,
		"queueWaitMs": 2000,
	})
	if cCode != http.StatusOK {
		t.Fatalf("queued /transfer/upload/commit failed: %d %+v", cCode, cRes)
	}
	if qms, ok := cRes["queuedMs"].(float64); !ok || qms <= 0 {
		t.Fatalf("expected queuedMs > 0 on queued /transfer/upload/commit, got %+v", cRes)
	}
	gotBytes, err := os.ReadFile(target)
	if err != nil || string(gotBytes) != string(payload) {
		t.Fatalf("committed file mismatch: err=%v got=%q", err, string(gotBytes))
	}
}

func TestMutationQueueUpdateBusyAndPreCheckFailureReleasesLease(t *testing.T) {
	dir := t.TempDir()
	cfg := &config{token: "test-token", stateDir: dir}
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	// 1. While lane is held, /update with queueWaitMs=0 returns 409 node_mutation_busy.
	holdLease, _, busy := cfg.mutationQueue.Acquire(context.Background(), "exec", "hold-upd", "sleep 10", time.Second)
	if busy != nil || holdLease == nil {
		t.Fatalf("hold acquire failed: %+v", busy)
	}
	uCode, uRes := postTestJSONURL(t, srv.URL, "test-token", "/update", map[string]any{
		"path":        filepath.Join(dir, "nonexistent.bin"),
		"sha256":      strings.Repeat("a", 64),
		"queueWaitMs": 0,
	})
	holdLease.Release()
	if uCode != http.StatusConflict || uRes["errorCode"] != "node_mutation_busy" {
		t.Fatalf("/update while busy got %d %+v, want 409 node_mutation_busy", uCode, uRes)
	}

	// 2. When /update fails pre-check (sha256 mismatch), it MUST release its lease
	//    and MUST NOT enter draining state!
	fakeBin := filepath.Join(dir, "fake-update.bin")
	if err := os.WriteFile(fakeBin, []byte("not-matching"), 0o600); err != nil {
		t.Fatal(err)
	}
	uCode, uRes = postTestJSONURL(t, srv.URL, "test-token", "/update", map[string]any{
		"path":   fakeBin,
		"sha256": strings.Repeat("0", 64),
	})
	if uCode != http.StatusUnprocessableEntity {
		t.Fatalf("/update bad sha256 got %d %+v, want 422", uCode, uRes)
	}
	if cfg.mutationQueue.IsDraining() != nil {
		t.Fatalf("failed /update pre-check unexpectedly left queue draining")
	}
	if snap := cfg.mutationQueue.Snapshot(); snap["busy"] != false {
		t.Fatalf("failed /update pre-check leaked mutation lease: %+v", snap)
	}
	// Follow-up /write succeeds cleanly.
	wCode, wRes := postTestJSONURL(t, srv.URL, "test-token", "/write", map[string]any{
		"path":    filepath.Join(dir, "after-failed-update.txt"),
		"content": "still-alive",
	})
	if wCode != http.StatusOK {
		t.Fatalf("/write after failed /update pre-check got %d %+v, want 200", wCode, wRes)
	}
}

func TestMutationQueueAcquireHandoffDrainRace(t *testing.T) {
	mq := newMutationQueue(4)
	lease1, _, busy := mq.Acquire(context.Background(), "exec", "c1", "first", time.Second)
	if busy != nil || lease1 == nil {
		t.Fatalf("acquire lease1 failed: %+v", busy)
	}

	type result struct {
		lease *mutationLease
		busy  *mutationBusyError
	}
	resCh := make(chan result, 1)
	go func() {
		l, _, b := mq.Acquire(context.Background(), "write", "c2", "/tmp/race", 5*time.Second)
		resCh <- result{lease: l, busy: b}
	}()
	waitQueueDepth(t, mq, 1)

	// Deterministically reproduce the exact microsecond race window:
	// releaseLocked hands the lease to the queued waiter and closes w.granted,
	// then Drain transitions q.draining before the waiter reacquires q.mu.
	mq.mu.Lock()
	mq.releaseLocked(lease1)
	mq.draining = "node-agent shutting down"
	mq.mu.Unlock()

	got := <-resCh
	if got.lease != nil {
		got.lease.Release()
		t.Fatalf("waiter acquired lease during drain handoff race instead of receiving 409 node_draining")
	}
	if got.busy == nil || got.busy.Status != http.StatusConflict || got.busy.ErrorCode != "node_draining" {
		t.Fatalf("expected 409 node_draining on handoff+drain race, got %+v", got.busy)
	}
	// The handed-off lease must have been released so q.active does not leak.
	mq.mu.Lock()
	active := mq.active
	mq.mu.Unlock()
	if active != nil {
		t.Fatalf("expected q.active == nil after draining handoff release, got %+v", active)
	}
}

func TestMutationQueueDrainingRejectsUploadPartAndBgWrite(t *testing.T) {
	dir := t.TempDir()
	cfg := &config{token: "test-token", stateDir: dir}
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	cfg.mutationQueue.Drain("node-agent shutting down")

	code, res := postTestJSONURL(t, srv.URL, "test-token", "/transfer/upload/part", map[string]any{
		"uploadId": "any-id",
		"offset":   0,
		"data":     base64.StdEncoding.EncodeToString([]byte("abc")),
	})
	if code != http.StatusConflict || res["errorCode"] != "node_draining" {
		t.Fatalf("/transfer/upload/part during drain got %d %+v, want 409 node_draining", code, res)
	}

	code, res = postTestJSONURL(t, srv.URL, "test-token", "/bg/write", map[string]any{
		"bgId":     "any-bg",
		"input":    "hi\n",
		"inputSeq": 1,
	})
	if code != http.StatusConflict || res["errorCode"] != "node_draining" {
		t.Fatalf("/bg/write during drain got %d %+v, want 409 node_draining", code, res)
	}
}

func TestBgStartLeaseHoldMsAutoReleaseAndValidation(t *testing.T) {
	dir := t.TempDir()
	cfg := &config{token: "test-token", stateDir: dir}
	defer func() {
		killAllBg()
		waitBgDrain(5 * time.Second)
	}()
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	sleepCmd := "sleep 15"
	if runtime.GOOS == "windows" {
		sleepCmd = "ping -n 16 127.0.0.1 >nul"
	}

	// 1. Negative leaseHoldMs must be rejected with 400.
	badStatus, badRes := postTestJSONURL(t, srv.URL, "test-token", "/bg/start", map[string]any{
		"command":      sleepCmd,
		"mutationLane": "exclusive",
		"leaseHoldMs":  -1,
	})
	if badStatus != http.StatusBadRequest {
		t.Fatalf("expected 400 for negative leaseHoldMs, got %d %+v", badStatus, badRes)
	}

	// 2. resolveLeaseHoldDuration clamps math.MaxInt64 cleanly to maxTimeout (no overflow).
	huge := int64(math.MaxInt64)
	if got := resolveLeaseHoldDuration(&huge); got != maxTimeout {
		t.Fatalf("resolveLeaseHoldDuration(MaxInt64) = %v, want %v", got, maxTimeout)
	}

	// 3. Start exclusive bg job with leaseHoldMs=120:
	//    - Immediately blocks /write (queueWaitMs=0) with 409 node_mutation_busy
	//    - Auto-releases after ~120ms so /write succeeds 200 WHILE bg job is still running!
	startStatus, startRes := postTestJSONURL(t, srv.URL, "test-token", "/bg/start", map[string]any{
		"command":      sleepCmd,
		"mutationLane": "exclusive",
		"leaseHoldMs":  120,
	})
	if startStatus != http.StatusOK {
		t.Fatalf("/bg/start with leaseHoldMs=120 failed: %d %+v", startStatus, startRes)
	}
	bgID, _ := startRes["bgId"].(string)
	if bgID == "" {
		t.Fatalf("missing bgId: %+v", startRes)
	}

	targetFile := filepath.Join(dir, "after-hold.txt")
	w1Status, w1Res := postTestJSONURL(t, srv.URL, "test-token", "/write", map[string]any{
		"path":        targetFile,
		"content":     "blocked-while-held",
		"queueWaitMs": 0,
	})
	if w1Status != http.StatusConflict || w1Res["errorCode"] != "node_mutation_busy" {
		t.Fatalf("expected 409 node_mutation_busy while within leaseHoldMs, got %d %+v", w1Status, w1Res)
	}

	// Wait past 120ms and verify /write succeeds while bg job is still running.
	time.Sleep(220 * time.Millisecond)
	w2Status, w2Res := postTestJSONURL(t, srv.URL, "test-token", "/write", map[string]any{
		"path":        targetFile,
		"content":     "allowed-after-hold",
		"queueWaitMs": 500,
	})
	if w2Status != http.StatusOK {
		t.Fatalf("expected 200 /write after leaseHoldMs expired, got %d %+v", w2Status, w2Res)
	}
	stStatus, stRes := postTestJSONURL(t, srv.URL, "test-token", "/bg/status", map[string]any{"bgId": bgID})
	if stStatus != http.StatusOK || stRes["status"] != "running" {
		t.Fatalf("expected bg job %s to still be running after lease auto-release, got %d %+v", bgID, stStatus, stRes)
	}
	_, _ = postTestJSONURL(t, srv.URL, "test-token", "/bg/kill", map[string]any{"bgId": bgID})
	waitBgDrain(5 * time.Second)

	// 4. Huge leaseHoldMs (math.MaxInt64) must NOT overflow negative and release immediately.
	hugeStatus, hugeRes := postTestJSONURL(t, srv.URL, "test-token", "/bg/start", map[string]any{
		"command":      sleepCmd,
		"mutationLane": "exclusive",
		"leaseHoldMs":  math.MaxInt64,
	})
	if hugeStatus != http.StatusOK {
		t.Fatalf("/bg/start with huge leaseHoldMs failed: %d %+v", hugeStatus, hugeRes)
	}
	hugeBgID, _ := hugeRes["bgId"].(string)
	time.Sleep(30 * time.Millisecond)
	w3Status, w3Res := postTestJSONURL(t, srv.URL, "test-token", "/write", map[string]any{
		"path":        targetFile,
		"content":     "must-still-block",
		"queueWaitMs": 0,
	})
	if w3Status != http.StatusConflict || w3Res["errorCode"] != "node_mutation_busy" {
		t.Fatalf("huge leaseHoldMs released immediately (overflow?): got %d %+v", w3Status, w3Res)
	}
	_, _ = postTestJSONURL(t, srv.URL, "test-token", "/bg/kill", map[string]any{"bgId": hugeBgID})
}

func TestMutationQueueConcurrentWritesDistinctAndSamePath(t *testing.T) {
	dir := t.TempDir()
	cfg := &config{token: "test-token", stateDir: dir}
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	// 1. Unit-level AcquireShared: multiple shared leases overlap with 0ms wait and busy=false.
	mq := newMutationQueue(8)
	s1, q1, err1 := mq.AcquireShared(context.Background(), "write", "w1", "/a", 0)
	if err1 != nil || s1 == nil || q1 != 0 {
		t.Fatalf("AcquireShared 1 failed: lease=%v q=%d err=%+v", s1, q1, err1)
	}
	s2, q2, err2 := mq.AcquireShared(context.Background(), "write", "w2", "/b", 0)
	if err2 != nil || s2 == nil || q2 != 0 {
		t.Fatalf("AcquireShared 2 failed: lease=%v q=%d err=%+v", s2, q2, err2)
	}
	if snap := mq.Snapshot(); snap["busy"] != false {
		t.Fatalf("expected Snapshot().busy == false for shared leases, got %+v", snap)
	}
	mq.mu.Lock()
	sc := mq.sharedCount
	mq.mu.Unlock()
	if sc != 2 {
		t.Fatalf("sharedCount = %d, want 2", sc)
	}
	// Verify idempotent release (calling releaseLocked twice must not underflow).
	s1.Release()
	mq.mu.Lock()
	mq.releaseLocked(s1)
	scAfter := mq.sharedCount
	mq.mu.Unlock()
	if scAfter != 1 {
		t.Fatalf("sharedCount after duplicate release = %d, want 1", scAfter)
	}
	s2.Release()

	// 2. HTTP concurrent /write calls to distinct paths overlap in parallel with queueWaitMs=0 (0ms wait).
	//    Hold a shared lease directly on cfg.mutationQueue to prove concurrent /write does NOT queue behind shared ops.
	holdShared, _, holdErr := cfg.mutationQueue.AcquireShared(context.Background(), "write", "hold-s", "hold", 0)
	if holdErr != nil || holdShared == nil {
		t.Fatalf("hold AcquireShared failed: %+v", holdErr)
	}
	defer holdShared.Release()

	const distinctCount = 6
	var wg sync.WaitGroup
	errs := make(chan string, distinctCount)
	for i := 0; i < distinctCount; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			path := filepath.Join(dir, fmt.Sprintf("distinct-%d.txt", idx))
			body := map[string]any{
				"path":        path,
				"content":     fmt.Sprintf("payload-%d", idx),
				"queueWaitMs": 0,
			}
			if idx%2 == 1 {
				body["mutationLane"] = "concurrent"
			}
			code, res := postTestJSONURL(t, srv.URL, "test-token", "/write", body)
			if code != http.StatusOK {
				errs <- fmt.Sprintf("distinct write %d status=%d res=%+v", idx, code, res)
				return
			}
			if _, hasQueued := res["queuedMs"]; hasQueued {
				errs <- fmt.Sprintf("distinct write %d unexpectedly queued: %+v", idx, res)
			}
		}(i)
	}
	wg.Wait()
	close(errs)
	for msg := range errs {
		t.Fatal(msg)
	}
	for i := 0; i < distinctCount; i++ {
		got, err := os.ReadFile(filepath.Join(dir, fmt.Sprintf("distinct-%d.txt", i)))
		if err != nil || string(got) != fmt.Sprintf("payload-%d", i) {
			t.Fatalf("distinct-%d mismatch: err=%v got=%q", i, err, string(got))
		}
	}

	// 3. Concurrent /write calls to the SAME path stay safely serialized by write_lock.go (no corruption).
	samePath := filepath.Join(dir, "same-target.txt")
	const sameCount = 8
	expected := make(map[string]bool, sameCount)
	var sameWg sync.WaitGroup
	sameErrs := make(chan string, sameCount)
	for i := 0; i < sameCount; i++ {
		content := strings.Repeat(fmt.Sprintf("writer-%02d|", i), 256)
		expected[content] = true
		sameWg.Add(1)
		go func(idx int, data string) {
			defer sameWg.Done()
			code, res := postTestJSONURL(t, srv.URL, "test-token", "/write", map[string]any{
				"path":        samePath,
				"content":     data,
				"queueWaitMs": 0,
			})
			if code != http.StatusOK {
				sameErrs <- fmt.Sprintf("same-path write %d status=%d res=%+v", idx, code, res)
			}
		}(i, content)
	}
	sameWg.Wait()
	close(sameErrs)
	for msg := range sameErrs {
		t.Fatal(msg)
	}
	finalBytes, err := os.ReadFile(samePath)
	if err != nil {
		t.Fatalf("read same-path target: %v", err)
	}
	if !expected[string(finalBytes)] {
		t.Fatalf("same-path target corrupted (length=%d, not matching any complete write)", len(finalBytes))
	}
}

func TestMutationQueueDefaultBgStartWriteExecParallelNoBusy(t *testing.T) {
	dir := t.TempDir()
	cfg := &config{token: "test-token", stateDir: dir}
	defer func() {
		killAllBg()
		waitBgDrain(5 * time.Second)
	}()
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	sleepCmd := "sleep 15"
	quickCmd := "echo parallel-ok"
	if runtime.GOOS == "windows" {
		sleepCmd = "ping -n 16 127.0.0.1 >nul"
	}

	// 1. Default /bg/start (long sleep, omitted mutationLane) launches and releases its shared lease BEFORE HTTP 200.
	code, bgRes := postTestJSONURL(t, srv.URL, "test-token", "/bg/start", map[string]any{
		"command":     sleepCmd,
		"queueWaitMs": 0,
	})
	if code != http.StatusOK {
		t.Fatalf("default /bg/start failed: %d %+v", code, bgRes)
	}
	bgID, _ := bgRes["bgId"].(string)
	if bgID == "" {
		t.Fatalf("missing bgId: %+v", bgRes)
	}

	// Shared lease MUST already be released before HTTP 200 reached us (non-handoff).
	cfg.mutationQueue.mu.Lock()
	sc := cfg.mutationQueue.sharedCount
	active := cfg.mutationQueue.active
	cfg.mutationQueue.mu.Unlock()
	if sc != 0 || active != nil {
		t.Fatalf("default /bg/start leaked lease after 200: sharedCount=%d active=%+v", sc, active)
	}

	// Explicit "concurrent" /bg/start failure path must also release shared lease cleanly.
	failCode, _ := postTestJSONURL(t, srv.URL, "test-token", "/bg/start", map[string]any{
		"command":      "",
		"mutationLane": "concurrent",
	})
	if failCode == http.StatusOK {
		t.Fatalf("expected non-200 for empty /bg/start command")
	}
	cfg.mutationQueue.mu.Lock()
	scFail := cfg.mutationQueue.sharedCount
	cfg.mutationQueue.mu.Unlock()
	if scFail != 0 {
		t.Fatalf("failed concurrent /bg/start leaked sharedCount=%d", scFail)
	}

	// 2. While the long sleep bg job is running, default /write + default /exec + concurrent /bg/start
	//    all execute in parallel with queueWaitMs=0 and ZERO 409 node_mutation_busy.
	var wg sync.WaitGroup
	errCh := make(chan string, 6)

	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			wCode, wRes := postTestJSONURL(t, srv.URL, "test-token", "/write", map[string]any{
				"path":        filepath.Join(dir, fmt.Sprintf("parallel-w-%d.txt", idx)),
				"content":     fmt.Sprintf("ok-%d", idx),
				"queueWaitMs": 0,
			})
			if wCode != http.StatusOK {
				errCh <- fmt.Sprintf("default /write %d got %d %+v", idx, wCode, wRes)
			}
		}(i)
	}
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			eCode, eRes := postTestJSONURL(t, srv.URL, "test-token", "/exec", map[string]any{
				"command":     quickCmd,
				"queueWaitMs": 0,
			})
			if eCode != http.StatusOK {
				errCh <- fmt.Sprintf("default /exec %d got %d %+v", idx, eCode, eRes)
			}
		}(i)
	}
	wg.Wait()
	close(errCh)
	for msg := range errCh {
		t.Fatal(msg)
	}

	// Verify the original default bg job is still running cleanly.
	stCode, stRes := postTestJSONURL(t, srv.URL, "test-token", "/bg/status", map[string]any{"bgId": bgID})
	if stCode != http.StatusOK || stRes["status"] != "running" {
		t.Fatalf("expected default bg job %s still running, got %d %+v", bgID, stCode, stRes)
	}
	_, _ = postTestJSONURL(t, srv.URL, "test-token", "/bg/kill", map[string]any{"bgId": bgID})
}

func TestMutationQueueExclusiveWriterPriorityBatchWakeAndHeadTimeoutCancel(t *testing.T) {
	// Part A: Exclusive waits for in-flight shared ops, blocks incoming shared ops (writer priority),
	//         wakes ALL queued shared waiters as a batch on release, and formats busy error cleanly.
	t.Run("writer_priority_and_batch_wake", func(t *testing.T) {
		mq := newMutationQueue(8)

		// 1. Two shared ops in flight.
		sh1, _, err := mq.AcquireShared(context.Background(), "write", "s1", "/a", 0)
		if err != nil || sh1 == nil {
			t.Fatalf("sh1 failed: %+v", err)
		}
		sh2, _, err := mq.AcquireShared(context.Background(), "exec", "s2", "echo 1", 0)
		if err != nil || sh2 == nil {
			t.Fatalf("sh2 failed: %+v", err)
		}

		// Immediate exclusive with waitTimeout=0 must return 409 with "2 concurrent operation(s) in flight".
		_, _, busy0 := mq.Acquire(context.Background(), "exec", "e0", "make", 0)
		if busy0 == nil || busy0.Status != http.StatusConflict || busy0.ErrorCode != "node_mutation_busy" {
			t.Fatalf("expected 409 busy for exclusive while shared in flight, got %+v", busy0)
		}
		errText, _ := busy0.Payload["error"].(string)
		if !strings.Contains(errText, "2 concurrent operation(s) in flight") {
			t.Fatalf("expected busy error to report 2 concurrent operation(s) in flight, got %q", errText)
		}

		// 2. Queue exclusive waiter E1 behind sh1 & sh2.
		e1Done := make(chan *mutationLease, 1)
		go func() {
			l, _, b := mq.Acquire(context.Background(), "exec", "e1", "exclusive-op", 3*time.Second)
			if b != nil {
				t.Errorf("E1 failed: %+v", b)
				e1Done <- nil
				return
			}
			e1Done <- l
		}()
		waitQueueDepth(t, mq, 1)

		// 3. Writer priority: incoming shared op with waitTimeout=0 MUST be rejected while E1 is queued!
		_, _, wpBusy := mq.AcquireShared(context.Background(), "write", "s-blocked", "/c", 0)
		if wpBusy == nil || wpBusy.Status != http.StatusConflict || wpBusy.ErrorCode != "node_mutation_busy" {
			t.Fatalf("writer priority violated: shared op bypassed queued exclusive waiter: %+v", wpBusy)
		}

		// Queue two shared waiters S3, S4 AND a second exclusive waiter E2 behind E1:
		// queue order = [E1, S3, S4, E2].
		s3Done := make(chan *mutationLease, 1)
		s4Done := make(chan *mutationLease, 1)
		e2Done := make(chan *mutationLease, 1)
		go func() {
			l, _, b := mq.AcquireShared(context.Background(), "write", "s3", "/s3", 3*time.Second)
			if b != nil {
				t.Errorf("S3 failed: %+v", b)
				s3Done <- nil
				return
			}
			s3Done <- l
		}()
		waitQueueDepth(t, mq, 2)
		go func() {
			l, _, b := mq.AcquireShared(context.Background(), "exec", "s4", "echo s4", 3*time.Second)
			if b != nil {
				t.Errorf("S4 failed: %+v", b)
				s4Done <- nil
				return
			}
			s4Done <- l
		}()
		waitQueueDepth(t, mq, 3)
		go func() {
			l, _, b := mq.Acquire(context.Background(), "exec", "e2", "exclusive-2", 3*time.Second)
			if b != nil {
				t.Errorf("E2 failed: %+v", b)
				e2Done <- nil
				return
			}
			e2Done <- l
		}()
		waitQueueDepth(t, mq, 4)

		// Releasing only sh1 must NOT wake E1 yet (sh2 still active).
		sh1.Release()
		select {
		case l := <-e1Done:
			t.Fatalf("E1 woke early while sh2 still held: %+v", l)
		case <-time.After(30 * time.Millisecond):
		}

		// Releasing sh2 wakes E1 (and NOT S3/S4).
		sh2.Release()
		e1Lease := <-e1Done
		if e1Lease == nil {
			t.Fatal("E1 did not acquire after shared ops finished")
		}
		select {
		case <-s3Done:
			t.Fatal("S3 woke while E1 still active")
		case <-time.After(20 * time.Millisecond):
		}

		// Releasing E1 must wake BOTH S3 and S4 together as a batch, while E2 stays queued!
		e1Lease.Release()
		s3Lease := <-s3Done
		s4Lease := <-s4Done
		if s3Lease == nil || s4Lease == nil {
			t.Fatalf("shared batch failed to wake together: s3=%v s4=%v", s3Lease, s4Lease)
		}
		select {
		case <-e2Done:
			t.Fatal("E2 woke while shared batch S3+S4 still active")
		case <-time.After(25 * time.Millisecond):
		}
		mq.mu.Lock()
		scBatch := mq.sharedCount
		mq.mu.Unlock()
		if scBatch != 2 {
			t.Fatalf("sharedCount during batch = %d, want 2", scBatch)
		}

		// Releasing S3 and S4 wakes E2.
		s3Lease.Release()
		s4Lease.Release()
		e2Lease := <-e2Done
		if e2Lease == nil {
			t.Fatal("E2 did not wake after shared batch released")
		}
		e2Lease.Release()

		snap := mq.Snapshot()
		if snap["busy"] != false || snap["queueDepth"] != 0 {
			t.Fatalf("queue not idle at end: %+v", snap)
		}
	})

	// Part B: Exclusive head waiter timing out while sharedCount > 0 MUST immediately wake queued shared waiters behind it!
	t.Run("exclusive_head_timeout_wakes_queued_shared_waiters", func(t *testing.T) {
		mq := newMutationQueue(8)
		shHold, _, err := mq.AcquireShared(context.Background(), "exec", "sh-hold", "sleep", 0)
		if err != nil || shHold == nil {
			t.Fatalf("shHold failed: %+v", err)
		}
		defer shHold.Release()

		eTimeoutErr := make(chan *mutationBusyError, 1)
		go func() {
			l, _, b := mq.Acquire(context.Background(), "exec", "e-timeout", "exclusive", 40*time.Millisecond)
			if l != nil {
				l.Release()
			}
			eTimeoutErr <- b
		}()
		waitQueueDepth(t, mq, 1)

		s1Done := make(chan *mutationLease, 1)
		s2Done := make(chan *mutationLease, 1)
		go func() {
			l, _, b := mq.AcquireShared(context.Background(), "write", "s-behind-1", "/1", 2*time.Second)
			if b != nil {
				t.Errorf("s-behind-1 failed: %+v", b)
				s1Done <- nil
				return
			}
			s1Done <- l
		}()
		waitQueueDepth(t, mq, 2)
		go func() {
			l, _, b := mq.AcquireShared(context.Background(), "write", "s-behind-2", "/2", 2*time.Second)
			if b != nil {
				t.Errorf("s-behind-2 failed: %+v", b)
				s2Done <- nil
				return
			}
			s2Done <- l
		}()
		waitQueueDepth(t, mq, 3)

		// Wait for exclusive head to time out while shHold is STILL held.
		if b := <-eTimeoutErr; b == nil || b.Status != http.StatusConflict || b.ErrorCode != "node_mutation_busy" {
			t.Fatalf("expected 409 timeout for exclusive head, got %+v", b)
		}

		// Both queued shared waiters MUST wake up immediately even though shHold has NOT been released!
		for i, ch := range []chan *mutationLease{s1Done, s2Done} {
			select {
			case l := <-ch:
				if l == nil {
					t.Fatalf("shared waiter %d got nil lease after exclusive head timeout", i)
				}
				l.Release()
			case <-time.After(500 * time.Millisecond):
				t.Fatalf("shared waiter %d stalled after exclusive head waiter timed out!", i)
			}
		}
	})

	// Part C: Exclusive head waiter canceling while sharedCount > 0 MUST immediately wake queued shared waiters behind it!
	t.Run("exclusive_head_cancel_wakes_queued_shared_waiters", func(t *testing.T) {
		mq := newMutationQueue(8)
		shHold, _, err := mq.AcquireShared(context.Background(), "exec", "sh-hold", "sleep", 0)
		if err != nil || shHold == nil {
			t.Fatalf("shHold failed: %+v", err)
		}
		defer shHold.Release()

		eCtx, cancelE := context.WithCancel(context.Background())
		eCancelErr := make(chan *mutationBusyError, 1)
		go func() {
			l, _, b := mq.Acquire(eCtx, "exec", "e-cancel", "exclusive", 5*time.Second)
			if l != nil {
				l.Release()
			}
			eCancelErr <- b
		}()
		waitQueueDepth(t, mq, 1)

		sDone := make(chan *mutationLease, 1)
		go func() {
			l, _, b := mq.AcquireShared(context.Background(), "write", "s-behind-cancel", "/c", 2*time.Second)
			if b != nil {
				t.Errorf("s-behind-cancel failed: %+v", b)
				sDone <- nil
				return
			}
			sDone <- l
		}()
		waitQueueDepth(t, mq, 2)

		cancelE()
		if b := <-eCancelErr; b == nil || !b.Canceled {
			t.Fatalf("expected canceled error for exclusive head, got %+v", b)
		}

		select {
		case l := <-sDone:
			if l == nil {
				t.Fatal("shared waiter got nil lease after exclusive head cancel")
			}
			l.Release()
		case <-time.After(500 * time.Millisecond):
			t.Fatal("shared waiter stalled after exclusive head waiter canceled!")
		}
	})
}

func TestMutationQueueHTTPExclusiveBlocksSharedAndDetachedBypassesUntilDrain(t *testing.T) {
	dir := t.TempDir()
	cfg := &config{token: "test-token", stateDir: dir}
	defer func() {
		killAllBg()
		waitBgDrain(5 * time.Second)
	}()
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	// 1. Hold an exclusive lease on cfg.mutationQueue.
	exLease, _, exErr := cfg.mutationQueue.Acquire(context.Background(), "exec", "ex-1", "make deploy", time.Second)
	if exErr != nil || exLease == nil {
		t.Fatalf("exclusive acquire failed: %+v", exErr)
	}

	// 2. Shared /write and shared /exec with queueWaitMs=0 are blocked by the exclusive lock.
	wCode, wRes := postTestJSONURL(t, srv.URL, "test-token", "/write", map[string]any{
		"path":        filepath.Join(dir, "blocked.txt"),
		"content":     "no",
		"queueWaitMs": 0,
	})
	if wCode != http.StatusConflict || wRes["errorCode"] != "node_mutation_busy" {
		exLease.Release()
		t.Fatalf("shared /write while exclusive active got %d %+v, want 409 node_mutation_busy", wCode, wRes)
	}
	eCode, eRes := postTestJSONURL(t, srv.URL, "test-token", "/exec", map[string]any{
		"command":     "echo blocked",
		"queueWaitMs": 0,
	})
	if eCode != http.StatusConflict || eRes["errorCode"] != "node_mutation_busy" {
		exLease.Release()
		t.Fatalf("shared /exec while exclusive active got %d %+v, want 409 node_mutation_busy", eCode, eRes)
	}

	// 3. Explicit mutationLane="detached" bypasses the active exclusive lock!
	detExecCode, detExecRes := postTestJSONURL(t, srv.URL, "test-token", "/exec", map[string]any{
		"command":      "echo detached-ok",
		"mutationLane": "detached",
	})
	if detExecCode != http.StatusOK {
		exLease.Release()
		t.Fatalf("detached /exec blocked by exclusive lock: %d %+v", detExecCode, detExecRes)
	}
	detBgCode, detBgRes := postTestJSONURL(t, srv.URL, "test-token", "/bg/start", map[string]any{
		"command":      "echo detached-bg-ok",
		"mutationLane": "detached",
	})
	if detBgCode != http.StatusOK {
		exLease.Release()
		t.Fatalf("detached /bg/start blocked by exclusive lock: %d %+v", detBgCode, detBgRes)
	}

	// 4. During drain, mutationLane="detached" still returns 409 node_draining!
	exLease.EnterDrain("node-agent restarting after update")
	drainExecCode, drainExecRes := postTestJSONURL(t, srv.URL, "test-token", "/exec", map[string]any{
		"command":      "echo drain-no",
		"mutationLane": "detached",
	})
	if drainExecCode != http.StatusConflict || drainExecRes["errorCode"] != "node_draining" {
		t.Fatalf("detached /exec during drain got %d %+v, want 409 node_draining", drainExecCode, drainExecRes)
	}
	drainBgCode, drainBgRes := postTestJSONURL(t, srv.URL, "test-token", "/bg/start", map[string]any{
		"command":      "echo drain-bg-no",
		"mutationLane": "detached",
	})
	if drainBgCode != http.StatusConflict || drainBgRes["errorCode"] != "node_draining" {
		t.Fatalf("detached /bg/start during drain got %d %+v, want 409 node_draining", drainBgCode, drainBgRes)
	}
}

func TestMutationQueueSnapshotUpdateQueuedPrecision(t *testing.T) {
	q := newMutationQueue(4)
	idle := q.Snapshot()
	if _, exists := idle["updateQueued"]; exists {
		t.Fatalf("idle Snapshot() must omit updateQueued for contract fixture parity: %+v", idle)
	}

	q.mu.Lock()
	q.waiters = append(q.waiters, &mutationWaiter{kind: "write"})
	q.mu.Unlock()
	nonUpdate := q.Snapshot()
	if got, ok := nonUpdate["updateQueued"].(bool); !ok || got {
		t.Fatalf("Snapshot() with non-update waiter = %+v, want updateQueued=false", nonUpdate)
	}

	q.mu.Lock()
	q.waiters = append(q.waiters, &mutationWaiter{kind: "update"})
	q.mu.Unlock()
	withUpdate := q.Snapshot()
	if got, ok := withUpdate["updateQueued"].(bool); !ok || !got {
		t.Fatalf("Snapshot() with update waiter = %+v, want updateQueued=true", withUpdate)
	}
}
