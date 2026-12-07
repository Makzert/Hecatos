package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
)

func journalReq(stream, id string, seq int64) reqBody {
	return reqBody{
		Command:          stringPtr("echo " + id),
		CommandId:        stringPtr(id),
		CommandSessionId: stringPtr("pi-session"),
		StreamId:         stringPtr(stream),
		CommandSeq:       &seq,
	}
}

func TestCommandJournalRequiresContiguousSequence(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()

	h, err := j.begin(journalReq("s", "c1", 1), "exec")
	if err != nil {
		t.Fatal(err)
	}
	if err := j.markRunning(h, nil); err != nil {
		t.Fatal(err)
	}
	if err := j.finish(h, "succeeded", map[string]any{"ok": true}, intPtr(0), false, ""); err != nil {
		t.Fatal(err)
	}

	_, err = j.begin(journalReq("s", "c3", 3), "exec")
	var conflict *journalConflict
	if !errors.As(err, &conflict) || conflict.ExpectedSeq != 2 || conflict.HeadSeq != 1 {
		t.Fatalf("gap error = %#v, want expected=2 head=1", err)
	}

	h2, err := j.begin(journalReq("s", "c2", 2), "exec")
	if err != nil {
		t.Fatal(err)
	}
	if h2.seq != 2 {
		t.Fatalf("seq = %d, want 2", h2.seq)
	}

	_, err = j.begin(journalReq("s", "c2", 3), "exec")
	if !errors.As(err, &conflict) || conflict.Reason != "duplicate_command_id" {
		t.Fatalf("duplicate error = %#v", err)
	}
}

func TestCommandJournalRecoversInterruptedCommands(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	h, err := j.begin(journalReq("s", "running", 1), "exec")
	if err != nil {
		t.Fatal(err)
	}
	if err := j.markRunning(h, intPtr(123)); err != nil {
		t.Fatal(err)
	}
	if err := j.close(); err != nil {
		t.Fatal(err)
	}

	j, err = openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	status, err := j.commandStatus("running")
	if err != nil {
		t.Fatal(err)
	}
	if status["status"] != "unknown" {
		t.Fatalf("status = %#v, want unknown", status["status"])
	}
}

func TestCommandJournalReconcileCancelsInterruptedCommand(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	h, err := j.begin(journalReq("s", "stale-upload", 1), "upload")
	if err != nil {
		t.Fatal(err)
	}
	if err := j.markRunning(h, nil); err != nil {
		t.Fatal(err)
	}
	status, err := j.reconcile("stale-upload", "canceled", "running", "upload timed out; destination temp file is absent")
	if err != nil {
		t.Fatal(err)
	}
	if status["status"] != "canceled" {
		t.Fatalf("status = %#v, want canceled", status["status"])
	}
	head, err := j.head("s")
	if err != nil {
		t.Fatal(err)
	}
	if _, blocked := head["blockedBy"]; blocked {
		t.Fatalf("head remains blocked: %#v", head)
	}
}

func TestCommandJournalHeadAndList(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "state")
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	for i := int64(1); i <= 3; i++ {
		id := "c" + string(rune('0'+i))
		h, err := j.begin(journalReq("s", id, i), "exec")
		if err != nil {
			t.Fatal(err)
		}
		if err := j.finish(h, "succeeded", map[string]any{"seq": i}, intPtr(0), false, ""); err != nil {
			t.Fatal(err)
		}
	}
	head, err := j.head("s")
	if err != nil {
		t.Fatal(err)
	}
	if head["headSeq"] != int64(3) || head["nextSeq"] != int64(4) {
		t.Fatalf("head = %#v", head)
	}
	list, err := j.list("s", 2, 3)
	if err != nil {
		t.Fatal(err)
	}
	items, ok := list["commands"].([]map[string]any)
	if !ok || len(items) != 2 {
		t.Fatalf("list = %#v", list["commands"])
	}
	if _, err := os.Stat(filepath.Join(dir, "commands.sqlite3")); err != nil {
		t.Fatal(err)
	}
}

func intPtr(value int) *int { return &value }

func TestExecPIDChildHelper(t *testing.T) {
	if os.Getenv("HECATOS_EXEC_PID_HELPER") != "1" {
		return
	}
	fmt.Printf("PID=%d\n", os.Getpid())
	os.Exit(0)
}

func postAuthedJSON(t *testing.T, h http.Handler, path string, body any) (*httptest.ResponseRecorder, map[string]any) {
	t.Helper()
	var buf bytes.Buffer
	if err := json.NewEncoder(&buf).Encode(body); err != nil {
		t.Fatalf("encode %s: %v", path, err)
	}
	req := httptest.NewRequest(http.MethodPost, path, &buf)
	req.Header.Set("Authorization", "Bearer secret")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec, out
}

func TestCommandJournalRecordPIDUnitAndCrashRecovery(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}

	// Nil / non-positive guards are safe no-ops.
	var nilJournal *commandJournal
	if err := nilJournal.recordPID(&journalHandle{streamID: "s", seq: 1, commandID: "c"}, 123); err != nil {
		t.Fatalf("nil journal recordPID failed: %v", err)
	}
	if err := j.recordPID(nil, 123); err != nil {
		t.Fatalf("nil handle recordPID failed: %v", err)
	}

	h, err := j.beginRunning(journalReq("s-pid", "cmd-pid-1", 1), "exec")
	if err != nil {
		t.Fatal(err)
	}
	if err := j.recordPID(h, 0); err != nil {
		t.Fatalf("pid=0 recordPID failed: %v", err)
	}
	if err := j.recordPID(h, -42); err != nil {
		t.Fatalf("negative pid recordPID failed: %v", err)
	}
	st, err := j.commandStatus("cmd-pid-1")
	if err != nil {
		t.Fatal(err)
	}
	if _, hasPID := st["pid"]; hasPID {
		t.Fatalf("expected pid absent for non-positive pid calls, got %#v", st["pid"])
	}

	if err := j.recordPID(h, 43210); err != nil {
		t.Fatalf("recordPID failed: %v", err)
	}
	st, err = j.commandStatus("cmd-pid-1")
	if err != nil {
		t.Fatal(err)
	}
	if st["pid"] != 43210 {
		t.Fatalf("commandStatus pid = %#v, want 43210", st["pid"])
	}

	// Simulate crash restart: status flips to unknown, pid remains persisted.
	if err := j.close(); err != nil {
		t.Fatal(err)
	}
	j, err = openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()

	st, err = j.commandStatus("cmd-pid-1")
	if err != nil {
		t.Fatal(err)
	}
	if st["status"] != "unknown" || st["pid"] != 43210 {
		t.Fatalf("post-crash commandStatus = %#v, want status=unknown pid=43210", st)
	}

	// Terminal rows must ignore subsequent recordPID updates.
	h2, err := j.beginRunning(journalReq("s-pid-term", "cmd-pid-2", 1), "exec")
	if err != nil {
		t.Fatal(err)
	}
	if err := j.recordPID(h2, 11111); err != nil {
		t.Fatal(err)
	}
	if err := j.finish(h2, "succeeded", map[string]any{"ok": true}, intPtr(0), false, ""); err != nil {
		t.Fatal(err)
	}
	if err := j.recordPID(h2, 22222); err != nil {
		t.Fatalf("terminal recordPID error: %v", err)
	}
	st2, err := j.commandStatus("cmd-pid-2")
	if err != nil {
		t.Fatal(err)
	}
	if st2["pid"] != 11111 {
		t.Fatalf("terminal row pid overwritten: got %#v, want 11111", st2["pid"])
	}
}

func TestHTTPExecSessionAndBgPersistRealPIDToSQLiteAndCommandStatus(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = j.close() })
	t.Cleanup(func() { waitBgDrain(3 * time.Second) })

	cfg := &config{token: "secret", journal: j, stateDir: dir}
	h := handler(cfg, time.Now())

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	assertCommandPID := func(commandID string, expectedPID int) int {
		t.Helper()
		var dbPID int
		if err := j.db.QueryRow(`SELECT pid FROM commands WHERE command_id = ?`, commandID).Scan(&dbPID); err != nil {
			t.Fatalf("query sqlite pid for %s: %v", commandID, err)
		}
		if dbPID <= 0 {
			t.Fatalf("sqlite pid for %s = %d, want > 0", commandID, dbPID)
		}
		if expectedPID > 0 && dbPID != expectedPID {
			t.Fatalf("sqlite pid for %s = %d, want %d", commandID, dbPID, expectedPID)
		}
		rec, statusBody := postAuthedJSON(t, h, "/command/status", map[string]any{"commandId": commandID})
		if rec.Code != http.StatusOK {
			t.Fatalf("/command/status %s failed: %d %s", commandID, rec.Code, rec.Body.String())
		}
		gotPID, ok := statusBody["pid"].(float64)
		if !ok || int(gotPID) != dbPID {
			t.Fatalf("/command/status %s pid = %#v, want %d", commandID, statusBody["pid"], dbPID)
		}
		return dbPID
	}

	// 1. /exec persists real child PID in SQLite commands.pid and /command/status.
	rec, execBody := postAuthedJSON(t, h, "/exec", map[string]any{
		"program":    exe,
		"args":       []string{"-test.run=^TestExecPIDChildHelper$"},
		"env":        map[string]string{"HECATOS_EXEC_PID_HELPER": "1"},
		"commandId":  "cmd-exec-real-pid",
		"streamId":   "stream-real-pid",
		"commandSeq": 1,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("/exec failed: %d %s", rec.Code, rec.Body.String())
	}
	stdout, _ := execBody["stdout"].(string)
	idx := strings.Index(stdout, "PID=")
	if idx < 0 {
		t.Fatalf("helper stdout missing PID=: %q", stdout)
	}
	childPIDStr := strings.TrimSpace(stdout[idx+len("PID="):])
	childPID, err := strconv.Atoi(strings.Fields(childPIDStr)[0])
	if err != nil || childPID <= 0 {
		t.Fatalf("parse child pid from %q: err=%v", stdout, err)
	}
	assertCommandPID("cmd-exec-real-pid", childPID)

	// 2. /session/exec persists real shell PID in SQLite commands.pid and /command/status.
	rec, sessBody := postAuthedJSON(t, h, "/session/create", map[string]any{
		"commandId":  "cmd-sess-create-pid",
		"streamId":   "stream-real-pid",
		"commandSeq": 2,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("/session/create failed: %d %s", rec.Code, rec.Body.String())
	}
	sessID, _ := sessBody["sessionId"].(string)
	if sessID == "" {
		t.Fatalf("missing sessionId: %#v", sessBody)
	}
	t.Cleanup(func() { _, _ = handleSessionClose(reqBody{SessionId: &sessID}) })

	sessCmd := "echo SHELL_PID=$$"
	if runtime.GOOS == "windows" {
		sessCmd = "Write-Output \"SHELL_PID=$PID\""
	}
	rec, sessExecBody := postAuthedJSON(t, h, "/session/exec", map[string]any{
		"sessionId":  sessID,
		"command":    sessCmd,
		"commandId":  "cmd-sess-exec-pid",
		"streamId":   "stream-real-pid",
		"commandSeq": 3,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("/session/exec failed: %d %s", rec.Code, rec.Body.String())
	}
	sessStdout, _ := sessExecBody["stdout"].(string)
	sIdx := strings.Index(sessStdout, "SHELL_PID=")
	if sIdx < 0 {
		t.Fatalf("/session/exec stdout missing SHELL_PID=: %q", sessStdout)
	}
	sessPIDStr := strings.Fields(strings.TrimSpace(sessStdout[sIdx+len("SHELL_PID="):]))[0]
	sessPID, err := strconv.Atoi(sessPIDStr)
	if err != nil || sessPID <= 0 {
		t.Fatalf("parse session pid from %q: err=%v", sessStdout, err)
	}
	assertCommandPID("cmd-sess-exec-pid", sessPID)

	// 3. /bg/start persists real osPid in SQLite commands.pid and /command/status.
	rec, bgStartBody := postAuthedJSON(t, h, "/bg/start", map[string]any{
		"program":    exe,
		"args":       []string{"-test.run=^TestExecPIDChildHelper$"},
		"env":        map[string]string{"HECATOS_EXEC_PID_HELPER": "1"},
		"commandId":  "cmd-bg-start-pid",
		"streamId":   "stream-real-pid",
		"commandSeq": 4,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("/bg/start failed: %d %s", rec.Code, rec.Body.String())
	}
	bgOsPID, ok := bgStartBody["osPid"].(float64)
	if !ok || int(bgOsPID) <= 0 {
		t.Fatalf("/bg/start osPid = %#v", bgStartBody["osPid"])
	}
	assertCommandPID("cmd-bg-start-pid", int(bgOsPID))
}

func TestCommandStatusExposesLiveTransferUploadID(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = j.close() })

	cfg := &config{token: "secret", journal: j, stateDir: dir}
	h := handler(cfg, time.Now())

	startUpload := func(cmdID string, seq int64, dstName string, totalBytes int) string {
		t.Helper()
		rec, startRes := postAuthedJSON(t, h, "/transfer/upload/start", map[string]any{
			"path":       filepath.Join(dir, dstName),
			"totalBytes": totalBytes,
			"commandId":  cmdID,
			"streamId":   "stream-upload-id",
			"commandSeq": seq,
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("/transfer/upload/start %s failed: %d %s", cmdID, rec.Code, rec.Body.String())
		}
		uploadID, _ := startRes["uploadId"].(string)
		if uploadID == "" {
			t.Fatalf("missing uploadId in /transfer/upload/start response: %#v", startRes)
		}
		return uploadID
	}

	assertLiveUploadStatus := func(cmdID, wantUploadID string) {
		t.Helper()
		rec, statusRes := postAuthedJSON(t, h, "/command/status", map[string]any{"commandId": cmdID})
		if rec.Code != http.StatusOK {
			t.Fatalf("/command/status %s failed: %d %s", cmdID, rec.Code, rec.Body.String())
		}
		if statusRes["kind"] != "transfer-upload" {
			t.Fatalf("kind = %#v, want transfer-upload", statusRes["kind"])
		}
		if statusRes["uploadId"] != wantUploadID {
			t.Fatalf("statusRes[uploadId] = %#v, want %q", statusRes["uploadId"], wantUploadID)
		}
		native, ok := statusRes["native"].(map[string]any)
		if !ok || native["uploadId"] != wantUploadID {
			t.Fatalf("statusRes[native] = %#v, want {uploadId: %q}", statusRes["native"], wantUploadID)
		}
		// j.commandStatus itself stays free of live in-memory fields.
		rawRow, err := j.commandStatus(cmdID)
		if err != nil {
			t.Fatal(err)
		}
		if _, has := rawRow["uploadId"]; has {
			t.Fatalf("j.commandStatus unexpectedly included uploadId: %#v", rawRow)
		}
		if _, has := rawRow["native"]; has {
			t.Fatalf("j.commandStatus unexpectedly included native: %#v", rawRow)
		}
	}

	assertClearedUploadStatus := func(cmdID, wantStatus string) {
		t.Helper()
		rec, statusRes := postAuthedJSON(t, h, "/command/status", map[string]any{"commandId": cmdID})
		if rec.Code != http.StatusOK {
			t.Fatalf("/command/status %s failed: %d %s", cmdID, rec.Code, rec.Body.String())
		}
		if statusRes["status"] != wantStatus {
			t.Fatalf("status = %#v, want %q", statusRes["status"], wantStatus)
		}
		if _, has := statusRes["uploadId"]; has {
			t.Fatalf("expected uploadId cleared after %s, got %#v", wantStatus, statusRes["uploadId"])
		}
		if _, has := statusRes["native"]; has {
			t.Fatalf("expected native cleared after %s, got %#v", wantStatus, statusRes["native"])
		}
	}

	// 1. Live upload exposes uploadId & native.uploadId, then clears on /transfer/upload/abort.
	up1 := startUpload("cmd-up-abort", 1, "abort.bin", 3)
	assertLiveUploadStatus("cmd-up-abort", up1)
	rec, _ := postAuthedJSON(t, h, "/transfer/upload/abort", map[string]any{"uploadId": up1})
	if rec.Code != http.StatusOK {
		t.Fatalf("/transfer/upload/abort failed: %d %s", rec.Code, rec.Body.String())
	}
	assertClearedUploadStatus("cmd-up-abort", "canceled")

	// 2. Committed upload exposes uploadId while live, then clears on /transfer/upload/commit.
	up2 := startUpload("cmd-up-commit", 2, "commit.bin", 3)
	assertLiveUploadStatus("cmd-up-commit", up2)
	rec, _ = postAuthedJSON(t, h, "/transfer/upload/part", map[string]any{
		"uploadId": up2,
		"offset":   0,
		"data":     base64.StdEncoding.EncodeToString([]byte("abc")),
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("/transfer/upload/part failed: %d %s", rec.Code, rec.Body.String())
	}
	rec, _ = postAuthedJSON(t, h, "/transfer/upload/commit", map[string]any{"uploadId": up2})
	if rec.Code != http.StatusOK {
		t.Fatalf("/transfer/upload/commit failed: %d %s", rec.Code, rec.Body.String())
	}
	assertClearedUploadStatus("cmd-up-commit", "succeeded")

	// 3. Reconciled upload exposes uploadId while live, then clears on /command/reconcile.
	up3 := startUpload("cmd-up-reconcile", 3, "reconcile.bin", 3)
	assertLiveUploadStatus("cmd-up-reconcile", up3)
	rec, _ = postAuthedJSON(t, h, "/command/reconcile", map[string]any{
		"commandId":       "cmd-up-reconcile",
		"reconcileStatus": "canceled",
		"expectedStatus":  "running",
		"reason":          "operator aborted live upload",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("/command/reconcile failed: %d %s", rec.Code, rec.Body.String())
	}
	assertClearedUploadStatus("cmd-up-reconcile", "canceled")
}
