//go:build !windows

package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestBgWaitDelayRecoversCleanExitAndReleasesExclusiveLease(t *testing.T) {
	withFreshRegistries(t)

	origDelay := defaultCmdWaitDelay
	defaultCmdWaitDelay = 150 * time.Millisecond
	t.Cleanup(func() { defaultCmdWaitDelay = origDelay })

	tmp := t.TempDir()
	stateDir := filepath.Join(tmp, "state")
	j, err := openCommandJournal(stateDir)
	if err != nil {
		t.Fatalf("openCommandJournal: %v", err)
	}
	defer j.close()
	defer waitBgDrain(3 * time.Second)

	pidFile := filepath.Join(tmp, "grandchild.pid")
	t.Cleanup(func() {
		if raw, err := os.ReadFile(pidFile); err == nil {
			if pid, convErr := strconv.Atoi(strings.TrimSpace(string(raw))); convErr == nil && pid > 0 {
				_ = syscall.Kill(pid, syscall.SIGKILL)
			}
		}
	})

	mq := newMutationQueue(8)
	cfg := &config{token: "secret", journal: j, stateDir: stateDir, mutationQueue: mq}
	h := handler(cfg, time.Now())

	commandID := "cmd-waitdelay-" + randHex(4)
	cmdStr := fmt.Sprintf("sleep 10 & echo $! > %s; echo parent-clean-exit; exit 0", shQuote(pidFile))
	payload := map[string]any{
		"command":      cmdStr,
		"mutationLane": "exclusive",
		"commandId":    commandID,
		"streamId":     "stream-waitdelay",
		"commandSeq":   1,
	}
	var body bytes.Buffer
	if err := json.NewEncoder(&body).Encode(payload); err != nil {
		t.Fatalf("encode /bg/start body: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/bg/start", &body)
	req.Header.Set("Authorization", "Bearer secret")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("/bg/start status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	var startResp map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &startResp); err != nil {
		t.Fatalf("decode /bg/start response: %v", err)
	}
	bgID, _ := startResp["bgId"].(string)
	if bgID == "" {
		t.Fatalf("missing bgId in /bg/start response: %#v", startResp)
	}

	// Wait for waitBgJob to complete well before sleep 10 would finish.
	doneDeadline := time.Now().Add(3 * time.Second)
	finished := false
	for time.Now().Before(doneDeadline) {
		bgMu.Lock()
		d := bgDoneLocked(bgJobs[bgID])
		bgMu.Unlock()
		if d {
			finished = true
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !finished {
		t.Fatalf("waitBgJob did not finish promptly after defaultCmdWaitDelay (%v)", defaultCmdWaitDelay)
	}

	st, code := handleBgStatus(reqBody{BgId: stringPtr(bgID)})
	if code != http.StatusOK {
		t.Fatalf("/bg/status code = %d, want 200: %#v", code, st)
	}
	if st["status"] != "done" {
		t.Fatalf("bg status = %#v, want \"done\"", st["status"])
	}
	exitCodePtr, ok := st["exitCode"].(*int)
	if !ok || exitCodePtr == nil || *exitCodePtr != 0 {
		t.Fatalf("bg exitCode = %#v, want 0", st["exitCode"])
	}
	if stdout, _ := st["stdout"].(string); !strings.Contains(stdout, "parent-clean-exit") {
		t.Fatalf("bg stdout = %q, want parent-clean-exit", stdout)
	}

	row, err := j.commandStatus(commandID)
	if err != nil {
		t.Fatalf("journal commandStatus: %v", err)
	}
	if row["status"] != "succeeded" {
		t.Fatalf("journal status = %#v, want \"succeeded\" (row=%#v)", row["status"], row)
	}
	if row["exitCode"] != 0 {
		t.Fatalf("journal exitCode = %#v, want 0", row["exitCode"])
	}
	if errStr, _ := row["error"].(string); errStr != "" {
		t.Fatalf("journal error = %q, want empty on clean exit 0", errStr)
	}

	// Verify the exclusive mutation lease was released immediately after completion.
	lease, _, busy := mq.Acquire(context.Background(), "verify-released", "", "", 0)
	if busy != nil {
		t.Fatalf("exclusive mutation lease remained held after waitBgJob completed: %#v", busy)
	}
	lease.Release()
}

func TestBgStartPersistsPIDWhileRunningAndAfterKill(t *testing.T) {
	withFreshRegistries(t)

	tmp := t.TempDir()
	stateDir := filepath.Join(tmp, "state")
	j, err := openCommandJournal(stateDir)
	if err != nil {
		t.Fatalf("openCommandJournal: %v", err)
	}
	t.Cleanup(func() { _ = j.close() })
	t.Cleanup(func() { waitBgDrain(3 * time.Second) })

	cfg := &config{token: "secret", journal: j, stateDir: stateDir, mutationQueue: newMutationQueue(8)}
	h := handler(cfg, time.Now())

	commandID := "cmd-bg-live-pid-" + randHex(4)
	postReq := func(path string, payload map[string]any) *httptest.ResponseRecorder {
		var body bytes.Buffer
		if err := json.NewEncoder(&body).Encode(payload); err != nil {
			t.Fatalf("encode %s: %v", path, err)
		}
		req := httptest.NewRequest(http.MethodPost, path, &body)
		req.Header.Set("Authorization", "Bearer secret")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}

	rec := postReq("/bg/start", map[string]any{
		"command":    "sleep 30",
		"commandId":  commandID,
		"streamId":   "stream-bg-live-pid",
		"commandSeq": 1,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("/bg/start status=%d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	var startResp map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &startResp); err != nil {
		t.Fatalf("decode /bg/start response: %v", err)
	}
	bgID, _ := startResp["bgId"].(string)
	if bgID == "" {
		t.Fatalf("missing bgId: %#v", startResp)
	}
	t.Cleanup(func() { _, _ = handleBgKill(reqBody{BgId: &bgID}) })
	osPidFloat, ok := startResp["osPid"].(float64)
	if !ok || int(osPidFloat) <= 0 {
		t.Fatalf("missing/non-positive osPid: %#v", startResp["osPid"])
	}
	wantPID := int(osPidFloat)

	// Immediately while the background job is still running, commands.pid and
	// /command/status must already expose the real OS PID.
	var dbPID int
	if err := j.db.QueryRow(`SELECT pid FROM commands WHERE command_id = ?`, commandID).Scan(&dbPID); err != nil {
		t.Fatalf("query sqlite pid while running: %v", err)
	}
	if dbPID != wantPID {
		t.Fatalf("sqlite pid while running = %d, want %d", dbPID, wantPID)
	}
	statRec := postReq("/command/status", map[string]any{"commandId": commandID})
	if statRec.Code != http.StatusOK {
		t.Fatalf("/command/status while running failed: %d %s", statRec.Code, statRec.Body.String())
	}
	var statResp map[string]any
	if err := json.Unmarshal(statRec.Body.Bytes(), &statResp); err != nil {
		t.Fatalf("decode /command/status: %v", err)
	}
	if statResp["status"] != "running" {
		t.Fatalf("expected running status while sleep 30 active, got %#v", statResp["status"])
	}
	if gotPID, ok := statResp["pid"].(float64); !ok || int(gotPID) != wantPID {
		t.Fatalf("/command/status pid while running = %#v, want %d", statResp["pid"], wantPID)
	}

	// Kill the job and verify pid remains recorded after terminal finish.
	killRec := postReq("/bg/kill", map[string]any{
		"bgId":       bgID,
		"commandId":  commandID + "-kill",
		"streamId":   "stream-bg-live-pid",
		"commandSeq": 2,
	})
	if killRec.Code != http.StatusOK {
		t.Fatalf("/bg/kill failed: %d %s", killRec.Code, killRec.Body.String())
	}
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		bgMu.Lock()
		done := bgDoneLocked(bgJobs[bgID])
		bgMu.Unlock()
		if done {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}

	statRecAfter := postReq("/command/status", map[string]any{"commandId": commandID})
	if statRecAfter.Code != http.StatusOK {
		t.Fatalf("/command/status after kill failed: %d %s", statRecAfter.Code, statRecAfter.Body.String())
	}
	var statAfter map[string]any
	if err := json.Unmarshal(statRecAfter.Body.Bytes(), &statAfter); err != nil {
		t.Fatalf("decode /command/status after kill: %v", err)
	}
	if statAfter["status"] != "canceled" {
		t.Fatalf("expected canceled status after kill, got %#v", statAfter["status"])
	}
	if gotPID, ok := statAfter["pid"].(float64); !ok || int(gotPID) != wantPID {
		t.Fatalf("/command/status pid after kill = %#v, want %d", statAfter["pid"], wantPID)
	}
}
