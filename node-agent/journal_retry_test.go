package main

// journal_retry_test.go — tests for the idempotency / retry-semantics layer
// (node-agent design checklist item 5). Each case maps to an acceptance case
// from the task brief:
//   - duplicate request -> idempotent mutation replays the existing result
//   - timeout / response-lost simulation -> query-then-recover via /command/status
//   - restart-unknown -> operation_class/effectiveClass become unknown-after-crash
//   - safe idempotent replay
//   - unsafe operation refuse/reconcile (cannot fabricate "succeeded")
//   - sequence conflict
//   - old API compatibility (idempotency-class-v1 absent -> legacy behavior)

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

// idempotentReq builds a journaled idempotent-mutation request body (kind write)
// carrying a deterministic commandId/streamId/seq so the same body hashes the
// same — the precondition for a safe replay.
func idempotentReq(stream, id string, seq int64, path, content string) reqBody {
	return reqBody{
		Path:             stringPtr(path),
		Content:          stringPtr(content),
		CommandId:        stringPtr(id),
		CommandSessionId: stringPtr("pi-session"),
		StreamId:         stringPtr(stream),
		CommandSeq:       &seq,
	}
}

// TestDuplicateIdempotentMutationReplaysExistingResult covers the duplicate
// commandId path: a finished idempotent mutation is NOT re-executed. begin()
// returns *journalReplay, commandJournalBegin turns it into a 200 replay, and
// the durable result is returned verbatim — proving the side effect never ran
// a second time.
func TestDuplicateIdempotentMutationReplaysExistingResult(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	cfg := &config{journal: j}

	target := dir + "/out.txt"
	req := idempotentReq("s", "write-1", 1, target, "hello")

	// First execution: route through the same journal begin/finish wiring the
	// HTTP handler uses, so the durable result is recorded.
	h, beginPayload, beginStatus := commandJournalBegin(cfg, req, "write")
	if beginPayload != nil || beginStatus != http.StatusOK || h == nil {
		t.Fatalf("first begin = (h=%#v payload=%#v status=%d), want a handle", h, beginPayload, beginStatus)
	}
	res, wstatus := handleWrite(req)
	if wstatus != http.StatusOK {
		t.Fatalf("first write status = %d: %#v", wstatus, res)
	}
	commandJournalFinish(cfg, h, "succeeded", res, nil, false, "")

	// A second begin with the SAME commandId must return a *journalReplay, not
	// re-execute the write. commandJournalBegin surfaces it as a 200 replay.
	_, replayPayload, replayStatus := commandJournalBegin(cfg, req, "write")
	if replayStatus != http.StatusOK {
		t.Fatalf("replay status = %d, want 200: %#v", replayStatus, replayPayload)
	}
	if replayPayload["replayed"] != true {
		t.Fatalf("replay payload missing replayed:true: %#v", replayPayload)
	}
	if replayPayload["status"] != "succeeded" {
		t.Fatalf("replayed command status = %#v, want succeeded", replayPayload["status"])
	}
	if raw, _ := replayPayload["result"].(string); raw == "" {
		t.Fatalf("replay payload did not carry the durable result: %#v", replayPayload["result"])
	}

	// The node-side status still reports the static idempotent-mutation class
	// (the command finished normally, so effectiveClass == operationClass).
	status2, err := j.commandStatus("write-1")
	if err != nil {
		t.Fatal(err)
	}
	if status2["operationClass"] != "idempotent-mutation" {
		t.Fatalf("operationClass = %#v, want idempotent-mutation", status2["operationClass"])
	}
	if status2["effectiveClass"] != "idempotent-mutation" {
		t.Fatalf("effectiveClass = %#v, want idempotent-mutation", status2["effectiveClass"])
	}
	retry, ok := status2["retry"].(map[string]any)
	if !ok {
		t.Fatalf("retry policy missing: %#v", status2["retry"])
	}
	if retry["autoRetry"] != false || retry["queryRecover"] != true || retry["reconcileOnly"] != false {
		t.Fatalf("idempotent-mutation retry policy wrong: %#v", retry)
	}
}

// TestTimeoutResponseLostRecoversFromCommandStatus simulates the Gateway's
// query-then-recover contract directly at the journal layer: a write committed
// durably (finished/succeeded) but whose HTTP response was "lost". The correct
// recovery is to query /command/status and replay the durable result — never
// to re-issue the write (which would create a duplicate-commandId conflict
// resolved as a replay, not a second side effect).
func TestTimeoutResponseLostRecoversFromCommandStatus(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	target := dir + "/recovered.txt"

	// First attempt: the write succeeds durably.
	h, err := j.begin(idempotentReq("s", "lost-1", 1, target, "durable"), "write")
	if err != nil {
		t.Fatal(err)
	}
	if err := j.markRunning(h, nil); err != nil {
		t.Fatal(err)
	}
	if err := j.finish(h, "succeeded", map[string]any{"path": target, "bytes": 6, "sha256": "abc"}, nil, false, ""); err != nil {
		t.Fatal(err)
	}

	// Simulated "response lost": the caller re-sends the SAME commandId. The
	// journal must NOT re-execute; begin returns *journalReplay and the durable
	// result is recoverable from commandStatus (the path callJournaledMutation
	// takes when the HTTP response is lost).
	_, replay, status := commandJournalBegin(&config{journal: j}, idempotentReq("s", "lost-1", 1, target, "durable"), "write")
	if status != http.StatusOK || replay["replayed"] != true {
		t.Fatalf("lost-response duplicate = status %d %#v, want 200 replay", status, replay)
	}
	queried, err := j.commandStatus("lost-1")
	if err != nil {
		t.Fatal(err)
	}
	if queried["status"] != "succeeded" {
		t.Fatalf("queried status = %#v, want succeeded", queried["status"])
	}
	if raw, _ := queried["result"].(string); raw == "" {
		t.Fatalf("queried result empty, want the durable payload")
	}
}

// TestRestartMarksInterruptedCommandUnknownAfterCrash extends the existing
// recoverInterrupted test: after a restart the in-flight command must be
// "unknown" with BOTH operation_class and effectiveClass == unknown-after-crash,
// and the retry policy must demand reconcile-only.
func TestRestartMarksInterruptedCommandUnknownAfterCrash(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	// An exec (at-most-once) that was running when the Hand crashed.
	h, err := j.begin(journalReq("s", "crashed-exec", 1), "exec")
	if err != nil {
		t.Fatal(err)
	}
	if err := j.markRunning(h, intPtr(999)); err != nil {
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

	status, err := j.commandStatus("crashed-exec")
	if err != nil {
		t.Fatal(err)
	}
	if status["status"] != "unknown" {
		t.Fatalf("status = %#v, want unknown", status["status"])
	}
	// Static class is recorded from the kind (exec -> at-most-once), but the
	// EFFECTIVE class after a crash is unknown-after-crash: recovery must never
	// assume the side effect completed.
	if status["operationClass"] != "at-most-once" {
		t.Fatalf("operationClass = %#v, want at-most-once", status["operationClass"])
	}
	if status["effectiveClass"] != "unknown-after-crash" {
		t.Fatalf("effectiveClass = %#v, want unknown-after-crash", status["effectiveClass"])
	}
	retry, ok := status["retry"].(map[string]any)
	if !ok {
		t.Fatalf("retry policy missing: %#v", status["retry"])
	}
	if retry["autoRetry"] != false || retry["reconcileOnly"] != true {
		t.Fatalf("unknown-after-crash retry policy wrong: %#v", retry)
	}
}

// TestSafeIdempotentReplayReturnsCachedResult is the canonical replay: an
// idempotent mutation (fs-cp) that already succeeded; re-beginning with the
// same commandId returns *journalReplay whose Error() identifies the replay.
func TestSafeIdempotentReplayReturnsCachedResult(t *testing.T) {
	dir := t.TempDir()
	src := dir + "/src.bin"
	dst := dir + "/dst.bin"
	if err := writeTestFile(src, "payload"); err != nil {
		t.Fatal(err)
	}
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()

	req := reqBody{
		Src:              stringPtr(src),
		Dst:              stringPtr(dst),
		CommandId:        stringPtr("cp-1"),
		CommandSessionId: stringPtr("pi-session"),
		StreamId:         stringPtr("s"),
		CommandSeq:       int64Ptr(1),
	}
	h, err := j.begin(req, "fs-cp")
	if err != nil {
		t.Fatal(err)
	}
	if err := j.finish(h, "succeeded", map[string]any{"copied": true, "src": src, "dst": dst}, nil, false, ""); err != nil {
		t.Fatal(err)
	}

	_, err = j.begin(req, "fs-cp")
	var replay *journalReplay
	if !errors.As(err, &replay) {
		t.Fatalf("second begin err = %#v, want *journalReplay", err)
	}
	if replay.Existing == nil || replay.Existing.CommandID != "cp-1" {
		t.Fatalf("replay existing = %#v", replay.Existing)
	}
	if !strings.Contains(replay.Error(), "replay duplicate idempotent command cp-1") {
		t.Fatalf("replay error = %q", replay.Error())
	}
}

// TestUnsafeAtMostOnceDuplicateConflictsNotReplays proves an at-most-once
// command (exec) with a duplicate commandId is an explicit conflict (409),
// NEVER a replay: the outcome is ambiguous and re-executing could duplicate
// the side effect. The conflict payload carries the existing record so the
// caller can reconcile.
func TestUnsafeAtMostOnceDuplicateConflictsNotReplays(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	req := journalReq("s", "exec-dup", 1)
	h, err := j.begin(req, "exec")
	if err != nil {
		t.Fatal(err)
	}
	if err := j.markRunning(h, intPtr(1)); err != nil {
		t.Fatal(err)
	}
	// Leave it running (ambiguous). Re-beginning must conflict, not replay.
	_, err = j.begin(req, "exec")
	var conflict *journalConflict
	if !errors.As(err, &conflict) {
		t.Fatalf("duplicate exec err = %#v, want *journalConflict", err)
	}
	if conflict.Reason != "duplicate_command_id" {
		t.Fatalf("conflict reason = %#v, want duplicate_command_id", conflict.Reason)
	}
	if conflict.Existing == nil || conflict.Existing.CommandID != "exec-dup" {
		t.Fatalf("conflict existing = %#v", conflict.Existing)
	}

	// Even after the at-most-once command finishes, a duplicate commandId must
	// still conflict (NOT replay) — at-most-once is never safe to re-execute.
	if err := j.finish(h, "succeeded", map[string]any{"ok": true}, intPtr(0), false, ""); err != nil {
		t.Fatal(err)
	}
	_, err = j.begin(req, "exec")
	if !errors.As(err, &conflict) {
		t.Fatalf("finished duplicate exec err = %#v, want *journalConflict", err)
	}
	if conflict.Reason != "duplicate_command_id" {
		t.Fatalf("finished conflict reason = %#v, want duplicate_command_id", conflict.Reason)
	}
}

// TestReconcileCannotFabricateSucceeded is the core safety property: reconcile
// may only resolve an interrupted command to canceled or failed. Asserting
// "succeeded" is forbidden, and a missing reason is forbidden. This prevents
// an operator (or a buggy Gateway) from papering over an unknown outcome.
func TestReconcileCannotFabricateSucceeded(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	h, err := j.begin(journalReq("s", "recon-1", 1), "exec")
	if err != nil {
		t.Fatal(err)
	}
	if err := j.markRunning(h, intPtr(5)); err != nil {
		t.Fatal(err)
	}

	// "succeeded" is explicitly rejected.
	if _, err := j.reconcile("recon-1", "succeeded", "", "claiming it worked"); err == nil {
		t.Fatal("reconcile to succeeded unexpectedly succeeded; must be forbidden")
	}
	// A bare reason is required.
	if _, err := j.reconcile("recon-1", "canceled", "", "   "); err == nil {
		t.Fatal("reconcile without a reason unexpectedly succeeded; reason is required")
	}
	// expectedStatus must match the observed state.
	if _, err := j.reconcile("recon-1", "canceled", "succeeded", "wrong expected"); err == nil {
		t.Fatal("reconcile with mismatched expectedStatus unexpectedly succeeded")
	}

	// The legitimate reconcile: canceled with a real reason and matching
	// expected status, then the stream is unblocked.
	status, err := j.reconcile("recon-1", "canceled", "running", "process tree gone after node-agent restart")
	if err != nil {
		t.Fatalf("legitimate reconcile failed: %v", err)
	}
	if status["status"] != "canceled" {
		t.Fatalf("status = %#v, want canceled", status["status"])
	}
	head, err := j.head("s")
	if err != nil {
		t.Fatal(err)
	}
	if _, blocked := head["blockedBy"]; blocked {
		t.Fatalf("stream still blocked after reconcile: %#v", head)
	}
}

// TestSequenceConflictOnGap re-checks the contiguous-sequence contract in the
// presence of the class layer: an out-of-order seq yields a *journalConflict
// with reason sequence_gap, and a reused seq yields sequence_already_used.
func TestSequenceConflictOnGap(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	h, err := j.begin(journalReq("s", "gap-1", 1), "exec")
	if err != nil {
		t.Fatal(err)
	}
	if err := j.finish(h, "succeeded", nil, intPtr(0), false, ""); err != nil {
		t.Fatal(err)
	}

	_, err = j.begin(journalReq("s", "gap-3", 3), "exec")
	var conflict *journalConflict
	if !errors.As(err, &conflict) || conflict.Reason != "sequence_gap" || conflict.ExpectedSeq != 2 {
		t.Fatalf("gap err = %#v, want sequence_gap expected=2", err)
	}

	// Reusing seq 1 with a new commandId is sequence_already_used.
	_, err = j.begin(journalReq("s", "gap-1b", 1), "exec")
	if !errors.As(err, &conflict) || conflict.Reason != "sequence_already_used" {
		t.Fatalf("reuse err = %#v, want sequence_already_used", err)
	}
}

// TestOldAPICompatibilityNoIdempotencyCapability verifies the legacy path:
// when the journal is disabled (cfg.journal == nil, i.e. an old node that does
// NOT advertise command-journal-v1), commandJournalBegin is a no-op returning
// OK with no payload, so the handler runs and the write succeeds without any
// idempotency machinery. This preserves old-API behavior rather than forcing a
// recovery path an old node cannot satisfy.
func TestOldAPICompatibilityNoIdempotencyCapability(t *testing.T) {
	dir := t.TempDir()
	cfg := &config{} // journal == nil: legacy node, no command-journal-v1
	target := dir + "/legacy.txt"

	h, payload, status := commandJournalBegin(cfg, idempotentReq("s", "legacy-1", 1, target, "old-api"), "write")
	if h != nil || payload != nil || status != http.StatusOK {
		t.Fatalf("legacy begin = (h=%#v payload=%#v status=%d), want no-op 200", h, payload, status)
	}
	// The handler runs normally and the file is written — no replay, no conflict.
	res, wstatus := handleWrite(idempotentReq("s", "legacy-1", 1, target, "old-api"))
	if wstatus != http.StatusOK {
		t.Fatalf("legacy write status = %d: %#v", wstatus, res)
	}
	if got, _ := readFile(target); got != "old-api" {
		t.Fatalf("legacy content = %q, want old-api", got)
	}
	// commandJournalFinish is a no-op on a nil handle.
	commandJournalFinish(cfg, h, "succeeded", res, nil, false, "")
}

// TestHealthAlwaysAdvertisesIdempotencyClassCapability confirms the
// idempotency-class-v1 capability is advertised regardless of whether the
// command journal is enabled — so the Gateway can rely on the class taxonomy
// being present even before journaling is available, and old nodes simply
// omit it (matching the legacy branch above).
func TestHealthAlwaysAdvertisesIdempotencyClassCapability(t *testing.T) {
	health := handleHealth(&config{}, time.Now())
	capabilities, ok := health["capabilities"].([]string)
	if !ok {
		t.Fatalf("capabilities = %#v", health["capabilities"])
	}
	found := false
	for _, c := range capabilities {
		if c == "idempotency-class-v1" {
			found = true
		}
	}
	if !found {
		t.Fatalf("idempotency-class-v1 not advertised: %#v", capabilities)
	}
	// command-journal-v1 must be absent when journal is nil (old API).
	for _, c := range capabilities {
		if c == "command-journal-v1" {
			t.Fatalf("command-journal-v1 advertised on a journal-less node: %#v", capabilities)
		}
	}
}

// TestReconcileEndpointRejectsSucceeded drives the HTTP /command/reconcile
// handler end-to-end: a "succeeded" reconcileStatus must yield 409, and a real
// canceled reconcile with expectedStatus+reason yields 200. This is the
// network-facing guard against fabricating success.
func TestReconcileEndpointRejectsSucceeded(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	cfg := &config{token: "t", journal: j}
	h, err := j.begin(journalReq("s", "recon-http", 1), "exec")
	if err != nil {
		t.Fatal(err)
	}
	if err := j.markRunning(h, intPtr(7)); err != nil {
		t.Fatal(err)
	}

	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()
	post := func(body reqBody) (int, map[string]any) {
		raw, _ := json.Marshal(body)
		req, _ := http.NewRequest(http.MethodPost, srv.URL+"/command/reconcile", strings.NewReader(string(raw)))
		req.Header.Set("Authorization", "Bearer t")
		req.Header.Set("content-type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	// Forbid fabricating succeeded.
	code, out := post(reqBody{CommandId: stringPtr("recon-http"), ReconcileStatus: stringPtr("succeeded"), Reason: stringPtr("x")})
	if code != http.StatusConflict {
		t.Fatalf("succeeded reconcile code = %d %#v, want 409", code, out)
	}
	// Legitimate canceled reconcile with the observed expected status.
	code, out = post(reqBody{CommandId: stringPtr("recon-http"), ReconcileStatus: stringPtr("canceled"), ExpectedStatus: stringPtr("running"), Reason: stringPtr("killed during deploy rollback")})
	if code != http.StatusOK {
		t.Fatalf("canceled reconcile code = %d %#v, want 200", code, out)
	}
	if out["status"] != "canceled" {
		t.Fatalf("reconciled status = %#v, want canceled", out["status"])
	}
}

// TestConflictPayloadSurfacesExistingRecordWithRetryPolicy checks that a 409
// conflict response carries the existing command (with operationClass /
// effectiveClass / retry) so the Gateway/Agent can judge recovery from the
// conflict alone, without an extra round trip.
func TestConflictPayloadSurfacesExistingRecordWithRetryPolicy(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	h, err := j.begin(journalReq("s", "conf-1", 1), "exec")
	if err != nil {
		t.Fatal(err)
	}
	if err := j.markRunning(h, intPtr(3)); err != nil {
		t.Fatal(err)
	}
	// Duplicate the running exec -> conflict carrying the existing record.
	_, err = j.begin(journalReq("s", "conf-1", 1), "exec")
	payload, status := journalConflictPayload(err)
	if status != http.StatusConflict {
		t.Fatalf("conflict status = %d, want 409", status)
	}
	if payload["conflict"] != true || payload["reason"] != "duplicate_command_id" {
		t.Fatalf("conflict payload = %#v", payload)
	}
	existing, ok := payload["existing"].(map[string]any)
	if !ok {
		t.Fatalf("existing missing: %#v", payload["existing"])
	}
	if existing["operationClass"] != "at-most-once" {
		t.Fatalf("existing operationClass = %#v, want at-most-once", existing["operationClass"])
	}
	retry, ok := existing["retry"].(map[string]any)
	if !ok || retry["reconcileOnly"] != true {
		t.Fatalf("existing retry policy missing/wrong: %#v", existing["retry"])
	}
}

// --- small local helpers (avoid touching the production code surface) ---

func writeTestFile(path, content string) error {
	return os.WriteFile(path, []byte(content), 0o644)
}

func readFile(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	return string(data), nil
}
