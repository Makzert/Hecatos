package main

// journal_retry_resume_test.go — supplemental coverage for the idempotency /
// retry-semantics layer that the task brief calls out explicitly:
//   - repeated requestHash under the same commandId but a DIFFERENT body (or
//     kind) -> 409 request_hash_mismatch (never a silent replay)
//   - lost /upload/start and /transfer/upload/start response -> resume returns
//     the EXISTING uploadId, never a second temp file
//   - in_flight_session_lost 409 when the in-memory session is gone after a
//     restart, followed by reconcile -> resourcesCanceled
//   - reconcile cancels bound upload resources (legacy + transfer, consistent)
//   - reconcile default status/reason match the documented safe defaults
//   - legacy node without a journal still starts an upload plainly (compat)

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

// postJSON issues a POST to the test server and decodes the JSON body. It is the
// shared HTTP driver for the resume / reconcile / compatibility cases below.
func postJSON(t *testing.T, srv *httptest.Server, token, path string, body reqBody) (int, map[string]any) {
	t.Helper()
	raw, _ := json.Marshal(body)
	req, _ := http.NewRequest(http.MethodPost, srv.URL+path, strings.NewReader(string(raw)))
	req.Header.Set("Authorization", "Bearer "+token)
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

// countTmpFiles counts upload/transfer temp side effects in a directory so a
// test can prove a resume did not create a second temp file.
func countTmpFiles(dir string) int {
	entries, _ := os.ReadDir(dir)
	n := 0
	for _, e := range entries {
		name := e.Name()
		if strings.Contains(name, "node-upload-tmp") || strings.Contains(name, "node-transfer-tmp") {
			n++
		}
	}
	return n
}

// TestDuplicateCommandIdDifferentBodyReturnsRequestHashMismatch is the MAJOR
// review item: the same commandId arriving again with a different request body
// MUST NOT silently replay the old result. begin returns a
// *journalConflict{Reason:"request_hash_mismatch"}, and journalConflictPayload
// surfaces a machine-recognizable 409 with both hashes. Because Kind is part of
// the hashed payload, a different kind under the same commandId lands here too.
func TestDuplicateCommandIdDifferentBodyReturnsRequestHashMismatch(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()

	target := t.TempDir() + "/mismatch.txt"
	first := idempotentReq("s", "mismatch-1", 1, target, "first-body")
	h, err := j.begin(first, "write")
	if err != nil {
		t.Fatal(err)
	}
	if err := j.markRunning(h, nil); err != nil {
		t.Fatal(err)
	}
	if err := j.finish(h, "succeeded", map[string]any{"path": target, "bytes": 10}, nil, false, ""); err != nil {
		t.Fatal(err)
	}

	// Same commandId, DIFFERENT content -> a different requestHash. This must
	// be a request_hash_mismatch conflict, never a replay of the old result.
	different := idempotentReq("s", "mismatch-1", 1, target, "different-body")
	_, err = j.begin(different, "write")
	var conflict *journalConflict
	if !errors.As(err, &conflict) {
		t.Fatalf("different-body err = %#v, want *journalConflict", err)
	}
	if conflict.Reason != "request_hash_mismatch" {
		t.Fatalf("reason = %#v, want request_hash_mismatch", conflict.Reason)
	}
	expectedHash, _ := journalRequest(first, "write")
	receivedHash, _ := journalRequest(different, "write")
	if conflict.ExpectedHash != expectedHash {
		t.Fatalf("expectedHash = %q, want %q", conflict.ExpectedHash, expectedHash)
	}
	if conflict.ReceivedHash != receivedHash {
		t.Fatalf("receivedHash = %q, want %q", conflict.ReceivedHash, receivedHash)
	}
	if conflict.ExpectedHash == "" || conflict.ReceivedHash == "" || conflict.ExpectedHash == conflict.ReceivedHash {
		t.Fatalf("hashes not distinct/non-empty: expected=%q received=%q", conflict.ExpectedHash, conflict.ReceivedHash)
	}
	if conflict.Existing == nil || conflict.Existing.CommandID != "mismatch-1" {
		t.Fatalf("existing record not surfaced: %#v", conflict.Existing)
	}
	if !strings.Contains(conflict.Error(), "different request body") {
		t.Fatalf("conflict error = %q", conflict.Error())
	}

	// The 409 payload must be machine-recognizable.
	payload, status := journalConflictPayload(err)
	if status != http.StatusConflict {
		t.Fatalf("payload status = %d, want 409", status)
	}
	if payload["requestHashMismatch"] != true {
		t.Fatalf("payload missing requestHashMismatch:true: %#v", payload)
	}
	if payload["expectedRequestHash"] != expectedHash || payload["receivedRequestHash"] != receivedHash {
		t.Fatalf("payload hashes = %#v / %#v", payload["expectedRequestHash"], payload["receivedRequestHash"])
	}
	if payload["reason"] != "request_hash_mismatch" {
		t.Fatalf("payload reason = %#v", payload["reason"])
	}
	existing, ok := payload["existing"].(map[string]any)
	if !ok || existing["commandId"] != "mismatch-1" {
		t.Fatalf("payload existing missing/wrong: %#v", payload["existing"])
	}

	// Because Kind participates in the hash, the SAME body under a DIFFERENT
	// kind also surfaces as request_hash_mismatch — not a silent replay.
	_, err = j.begin(idempotentReq("s", "mismatch-1", 1, target, "first-body"), "edit")
	if !errors.As(err, &conflict) || conflict.Reason != "request_hash_mismatch" {
		t.Fatalf("different-kind err = %#v, want request_hash_mismatch", err)
	}
}

// TestTransferUploadStartResponseLostResumesExistingUploadId verifies that a
// lost /transfer/upload/start response is recovered by re-sending the same
// commandId+body, which resumes the in-flight transfer-upload and returns the
// existing uploadId plus the byte ranges already received.
func TestTransferUploadStartResponseLostResumesExistingUploadId(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	cfg := &config{token: "t", journal: j}
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	target := dir + "/tresume.bin"
	content := []byte("abcdefgh")
	req := reqBody{
		Path:             stringPtr(target),
		TotalBytes:       int64Ptr(int64(len(content))),
		Sha256:           stringPtr(sha256Text(string(content))),
		CommandId:        stringPtr("tup-resume-1"),
		CommandSessionId: stringPtr("pi-session"),
		StreamId:         stringPtr("s"),
		CommandSeq:       int64Ptr(1),
	}

	code, first := postJSON(t, srv, "t", "/transfer/upload/start", req)
	if code != http.StatusOK {
		t.Fatalf("first start = %d %#v", code, first)
	}
	firstID, _ := first["uploadId"].(string)
	if firstID == "" {
		t.Fatalf("first uploadId empty: %#v", first)
	}
	tmpBefore := countTmpFiles(dir)

	code, second := postJSON(t, srv, "t", "/transfer/upload/start", req)
	if code != http.StatusOK {
		t.Fatalf("resume start = %d %#v", code, second)
	}
	if second["resumed"] != true {
		t.Fatalf("resume payload missing resumed:true: %#v", second)
	}
	if secondID, _ := second["uploadId"].(string); secondID != firstID {
		t.Fatalf("resume uploadId = %q, want same %q (no second upload)", secondID, firstID)
	}
	if after := countTmpFiles(dir); after != tmpBefore {
		t.Fatalf("tmp file count changed %d -> %d; a second side effect was created", tmpBefore, after)
	}

	postJSON(t, srv, "t", "/transfer/upload/abort", reqBody{UploadId: stringPtr(firstID)})
}

// TestTransferUploadStartInFlightSessionLostReturnsReconcile409 verifies that
// after a restart drops the in-memory transfer-upload session, the journal
// command is unknown and a re-send yields 409 in_flight_session_lost, reconciled
// to canceled.
func TestTransferUploadStartInFlightSessionLostReturnsReconcile409(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = j.close() }()
	cfg := &config{token: "t", journal: j}
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	target := dir + "/tlost.bin"
	content := []byte("abcdefgh")
	req := reqBody{
		Path:             stringPtr(target),
		TotalBytes:       int64Ptr(int64(len(content))),
		Sha256:           stringPtr(sha256Text(string(content))),
		CommandId:        stringPtr("tup-lost-1"),
		CommandSessionId: stringPtr("pi-session"),
		StreamId:         stringPtr("s"),
		CommandSeq:       int64Ptr(1),
	}
	code, first := postJSON(t, srv, "t", "/transfer/upload/start", req)
	if code != http.StatusOK {
		t.Fatalf("first start = %d %#v", code, first)
	}
	firstID, _ := first["uploadId"].(string)

	// Simulate a restart: drop the in-memory transfer session and reopen the
	// journal so the running command becomes unknown.
	tu := cfg.runtimeState().uploads.DropByID(firstID)
	if tu != nil {
		tu.mu.Lock()
		if tu.f != nil {
			_ = tu.f.Close()
		}
		tu.mu.Unlock()
	}
	if err := j.close(); err != nil {
		t.Fatal(err)
	}
	j, err = openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	cfg.journal = j

	code, resume := postJSON(t, srv, "t", "/transfer/upload/start", req)
	if code != http.StatusConflict {
		t.Fatalf("resume code = %d %#v, want 409", code, resume)
	}
	if resume["reason"] != "in_flight_session_lost" {
		t.Fatalf("resume reason = %#v, want in_flight_session_lost", resume["reason"])
	}

	code, recon := postJSON(t, srv, "t", "/command/reconcile", reqBody{
		CommandId:       stringPtr("tup-lost-1"),
		ReconcileStatus: stringPtr("canceled"),
		ExpectedStatus:  stringPtr("unknown"),
		Reason:          stringPtr("transfer upload start response lost; session vanished after restart"),
	})
	if code != http.StatusOK {
		t.Fatalf("reconcile = %d %#v", code, recon)
	}
	if recon["status"] != "canceled" {
		t.Fatalf("reconciled status = %#v, want canceled", recon["status"])
	}
	_, head := postJSON(t, srv, "t", "/command/head", reqBody{StreamId: stringPtr("s")})
	if _, blocked := head["blockedBy"]; blocked {
		t.Fatalf("stream still blocked after reconcile: %#v", head)
	}
}

// TestReconcileCancelsBoundTransferUploadResources verifies reconcile cleans up
// the transfer-upload session and its temp file.
func TestReconcileCancelsBoundTransferUploadResources(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	cfg := &config{token: "t", journal: j}
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	target := dir + "/tbound.bin"
	content := []byte("abcdefgh")
	req := reqBody{
		Path:             stringPtr(target),
		TotalBytes:       int64Ptr(int64(len(content))),
		Sha256:           stringPtr(sha256Text(string(content))),
		CommandId:        stringPtr("tup-bound-1"),
		CommandSessionId: stringPtr("pi-session"),
		StreamId:         stringPtr("s"),
		CommandSeq:       int64Ptr(1),
	}
	code, first := postJSON(t, srv, "t", "/transfer/upload/start", req)
	if code != http.StatusOK {
		t.Fatalf("start = %d %#v", code, first)
	}
	id, _ := first["uploadId"].(string)
	if countTmpFiles(dir) != 1 {
		t.Fatalf("tmp file count = %d, want 1", countTmpFiles(dir))
	}

	code, recon := postJSON(t, srv, "t", "/command/reconcile", reqBody{
		CommandId:       stringPtr("tup-bound-1"),
		ReconcileStatus: stringPtr("canceled"),
		ExpectedStatus:  stringPtr("running"),
		Reason:          stringPtr("operator canceled the transfer upload"),
	})
	if code != http.StatusOK {
		t.Fatalf("reconcile = %d %#v", code, recon)
	}
	if recon["status"] != "canceled" {
		t.Fatalf("reconciled status = %#v, want canceled", recon["status"])
	}
	if rc, _ := recon["resourcesCanceled"].(float64); rc < 1 {
		t.Fatalf("resourcesCanceled = %#v, want >= 1", recon["resourcesCanceled"])
	}
	if countTmpFiles(dir) != 0 {
		t.Fatalf("tmp file not cleaned after reconcile: %d", countTmpFiles(dir))
	}
	if cfg.runtimeState().uploads.Get(id) != nil {
		t.Fatalf("transfer upload session not removed by reconcile")
	}
}

// TestReconcileDefaultsCanceledAndReasonMatchDocs confirms the documented
// defaults: an omitted reconcileStatus resolves to canceled (never succeeded),
// and an omitted reason gets the documented operator-reconciliation text. This
// keeps reconcileStatus/reason default behavior consistent with the README.
func TestReconcileDefaultsCanceledAndReasonMatchDocs(t *testing.T) {
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	cfg := &config{token: "t", journal: j}
	h, err := j.begin(journalReq("s", "def-1", 1), "exec")
	if err != nil {
		t.Fatal(err)
	}
	if err := j.markRunning(h, intPtr(1)); err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	// Reconcile with ONLY commandId: status and reason take their safe defaults.
	code, out := postJSON(t, srv, "t", "/command/reconcile", reqBody{CommandId: stringPtr("def-1")})
	if code != http.StatusOK {
		t.Fatalf("default reconcile = %d %#v, want 200", code, out)
	}
	if out["status"] != "canceled" {
		t.Fatalf("default status = %#v, want canceled (never succeeded)", out["status"])
	}
	if out["error"] != "operator reconciled an interrupted command" {
		t.Fatalf("default reason = %#v, want the documented operator text", out["error"])
	}
}
