package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func fenceHTTPRequest(
	t *testing.T,
	h http.Handler,
	method, path, token, fence string,
	body any,
) (*httptest.ResponseRecorder, map[string]any) {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("encode body for %s %s: %v", method, path, err)
		}
	}
	req := httptest.NewRequest(method, path, &buf)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if fence != "" {
		req.Header.Set("x-hecatos-fence", fence)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec, out
}

func assertStaleFenceResponse(t *testing.T, label string, rec *httptest.ResponseRecorder, body map[string]any, wantCluster string, wantTerm, wantAct int64) {
	t.Helper()
	if rec.Code != http.StatusConflict {
		t.Fatalf("%s: status = %d, want 409; body=%s", label, rec.Code, rec.Body.String())
	}
	if body["errorCode"] != "fencing_token_stale" {
		t.Fatalf("%s: errorCode = %#v, want fencing_token_stale; body=%s", label, body["errorCode"], rec.Body.String())
	}
	if body["error"] != "stale fencing token" {
		t.Fatalf("%s: error = %#v, want %q", label, body["error"], "stale fencing token")
	}
	if body["retryable"] != false {
		t.Fatalf("%s: retryable = %#v, want false", label, body["retryable"])
	}
	if body["clusterId"] != wantCluster {
		t.Fatalf("%s: clusterId = %#v, want %q", label, body["clusterId"], wantCluster)
	}
	if gotTerm, ok := body["seenTerm"].(float64); !ok || int64(gotTerm) != wantTerm {
		t.Fatalf("%s: seenTerm = %#v, want %d", label, body["seenTerm"], wantTerm)
	}
	if gotAct, ok := body["seenActivationIndex"].(float64); !ok || int64(gotAct) != wantAct {
		t.Fatalf("%s: seenActivationIndex = %#v, want %d", label, body["seenActivationIndex"], wantAct)
	}
}

func TestFencingWatermarkBlocksStaleMutatingAndControlRoutes(t *testing.T) {
	tmp := t.TempDir()
	stateDir := filepath.Join(tmp, "state")
	j, err := openCommandJournal(stateDir)
	if err != nil {
		t.Fatalf("openCommandJournal: %v", err)
	}
	defer j.close()

	cfg := &config{token: "secret", journal: j, stateDir: stateDir}
	h := handler(cfg, time.Now())

	targetFile := filepath.Join(tmp, "target.txt")

	// 1. New host (clusterA, term=2, act=5) writes file and advances watermark + journal.
	rec, body := fenceHTTPRequest(t, h, http.MethodPost, "/write", "secret", "clusterA:2:5", map[string]any{
		"path":       targetFile,
		"content":    "new-host-v1",
		"commandId":  "cmd-new-1",
		"streamId":   "stream-a",
		"commandSeq": 1,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("initial fenced /write failed: status=%d body=%s", rec.Code, rec.Body.String())
	}
	if got, err := os.ReadFile(targetFile); err != nil || string(got) != "new-host-v1" {
		t.Fatalf("targetFile after initial write = %q, err=%v", string(got), err)
	}

	// Same activation (clusterA, 2, 5) remains idempotently allowed.
	rec, _ = fenceHTTPRequest(t, h, http.MethodPost, "/write", "secret", "clusterA:2:5", map[string]any{
		"path":       targetFile,
		"content":    "new-host-v2",
		"commandId":  "cmd-new-2",
		"streamId":   "stream-a",
		"commandSeq": 2,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("same-activation /write failed: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 2. Old host tokens (lower term 1:99 and same term lower activation 2:4)
	// must be rejected with 409 fencing_token_stale across ALL 20 mutating/control routes.
	fencedRoutes := []struct {
		path string
		body map[string]any
	}{
		{"/write", map[string]any{"path": targetFile, "content": "stale-overwrite", "commandId": "cmd-stale-write", "streamId": "stream-a", "commandSeq": 3}},
		{"/edit", map[string]any{"path": targetFile, "edits": []map[string]string{{"oldText": "new-host-v2", "newText": "stale"}}}},
		{"/exec", map[string]any{"command": "echo stale", "commandId": "cmd-stale-exec", "streamId": "stream-a", "commandSeq": 3}},
		{"/fs/rm", map[string]any{"path": targetFile}},
		{"/fs/mv", map[string]any{"src": targetFile, "dst": filepath.Join(tmp, "moved.txt")}},
		{"/fs/cp", map[string]any{"src": targetFile, "dst": filepath.Join(tmp, "copied.txt")}},
		{"/bg/start", map[string]any{"command": "echo stale-bg"}},
		{"/bg/write", map[string]any{"bgId": "bg-nonexistent", "input": "hello", "inputSeq": 1}},
		{"/bg/kill", map[string]any{"bgId": "bg-nonexistent"}},
		{"/job/cancel", map[string]any{"jobId": "job-nonexistent"}},
		{"/session/create", map[string]any{}},
		{"/session/exec", map[string]any{"sessionId": "sess-nonexistent", "command": "echo hi"}},
		{"/session/close", map[string]any{"sessionId": "sess-nonexistent"}},
		{"/transfer/upload/start", map[string]any{"path": filepath.Join(tmp, "up.bin"), "totalBytes": 4}},
		{"/transfer/upload/part", map[string]any{"uploadId": "up-nonexistent", "offset": 0, "data": "AAAA"}},
		{"/transfer/upload/commit", map[string]any{"uploadId": "up-nonexistent"}},
		{"/transfer/upload/abort", map[string]any{"uploadId": "up-nonexistent"}},
		{"/command/reconcile", map[string]any{"commandId": "cmd-new-1", "reconcileStatus": "canceled"}},
		{"/update", map[string]any{"path": filepath.Join(tmp, "missing-bin"), "sha256": strings.Repeat("a", 64)}},
		{"/uninstall", map[string]any{"dryRun": true}},
	}
	if len(fencedRoutes) != 20 {
		t.Fatalf("expected 20 fenced routes in test table, got %d", len(fencedRoutes))
	}

	for _, staleToken := range []string{"clusterA:1:99", "clusterA:2:4"} {
		for _, rt := range fencedRoutes {
			rec, body = fenceHTTPRequest(t, h, http.MethodPost, rt.path, "secret", staleToken, rt.body)
			assertStaleFenceResponse(t, fmt.Sprintf("%s [%s]", rt.path, staleToken), rec, body, "clusterA", 2, 5)
		}
	}

	// Verify disk content was NEVER touched by stale /write, /edit, or /fs/rm.
	if got, err := os.ReadFile(targetFile); err != nil || string(got) != "new-host-v2" {
		t.Fatalf("targetFile was mutated by stale request: got=%q err=%v", string(got), err)
	}
	// Verify command journal was NOT polluted by stale requests (headSeq still 2, stale commandId absent).
	head, err := j.head("stream-a")
	if err != nil {
		t.Fatalf("journal head: %v", err)
	}
	if head["headSeq"] != int64(2) {
		t.Fatalf("journal headSeq = %v, want 2 (stale request polluted journal)", head["headSeq"])
	}
	if _, err := j.commandStatus("cmd-stale-write"); err == nil {
		t.Fatalf("stale commandId cmd-stale-write unexpectedly exists in command journal")
	}
}

func TestFencingWatermarkPersistsAcrossJournalReopen(t *testing.T) {
	tmp := t.TempDir()
	stateDir := filepath.Join(tmp, "state")
	targetFile := filepath.Join(tmp, "persist.txt")

	// Process 1: advance watermark to (clusterA, 2, 5), then close journal.
	j1, err := openCommandJournal(stateDir)
	if err != nil {
		t.Fatalf("openCommandJournal #1: %v", err)
	}
	h1 := handler(&config{token: "secret", journal: j1, stateDir: stateDir}, time.Now())
	rec, _ := fenceHTTPRequest(t, h1, http.MethodPost, "/write", "secret", "clusterA:2:5", map[string]any{
		"path":       targetFile,
		"content":    "before-restart",
		"commandId":  "cmd-persist-1",
		"streamId":   "stream-persist",
		"commandSeq": 1,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("pre-restart /write failed: status=%d body=%s", rec.Code, rec.Body.String())
	}
	if err := j1.close(); err != nil {
		t.Fatalf("close journal #1: %v", err)
	}

	// Process 2: reopen the exact same commands.sqlite3.
	j2, err := openCommandJournal(stateDir)
	if err != nil {
		t.Fatalf("openCommandJournal #2: %v", err)
	}
	defer j2.close()
	h2 := handler(&config{token: "secret", journal: j2, stateDir: stateDir}, time.Now())

	// Stale tokens must still be blocked with 409 after restart.
	for _, stale := range []string{"clusterA:2:4", "clusterA:1:99"} {
		rec, body := fenceHTTPRequest(t, h2, http.MethodPost, "/write", "secret", stale, map[string]any{
			"path":    targetFile,
			"content": "stale-after-restart",
		})
		assertStaleFenceResponse(t, "post-restart "+stale, rec, body, "clusterA", 2, 5)
	}
	if got, err := os.ReadFile(targetFile); err != nil || string(got) != "before-restart" {
		t.Fatalf("file modified after restart by stale token: %q err=%v", string(got), err)
	}

	// Higher term (3, 1) succeeds and advances persisted watermark.
	rec, _ = fenceHTTPRequest(t, h2, http.MethodPost, "/write", "secret", "clusterA:3:1", map[string]any{
		"path":       targetFile,
		"content":    "term-3",
		"commandId":  "cmd-persist-2",
		"streamId":   "stream-persist",
		"commandSeq": 2,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("term 3 /write failed: status=%d body=%s", rec.Code, rec.Body.String())
	}
	// Previous watermark (2, 5) is now stale.
	rec, body := fenceHTTPRequest(t, h2, http.MethodPost, "/write", "secret", "clusterA:2:5", map[string]any{
		"path":    targetFile,
		"content": "old-term-2",
	})
	assertStaleFenceResponse(t, "post-advance 2:5", rec, body, "clusterA", 3, 1)
}

func TestFencingValidationBoundsMethodOrderRequireAndReadOnly(t *testing.T) {
	tmp := t.TempDir()
	stateDir := filepath.Join(tmp, "state")
	j, err := openCommandJournal(stateDir)
	if err != nil {
		t.Fatalf("openCommandJournal: %v", err)
	}
	defer j.close()

	cfg := &config{token: "secret", journal: j, stateDir: stateDir, requireFence: true}
	h := handler(cfg, time.Now())
	targetFile := filepath.Join(tmp, "sample.txt")

	// 1. /health advertises fencing-token-v1 and is unfenced even with --require-fence.
	rec, healthBody := fenceHTTPRequest(t, h, http.MethodGet, "/health", "secret", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("/health status=%d body=%s", rec.Code, rec.Body.String())
	}
	hasCap := false
	if caps, ok := healthBody["capabilities"].([]any); ok {
		for _, c := range caps {
			if c == "fencing-token-v1" {
				hasCap = true
				break
			}
		}
	}
	if !hasCap {
		t.Fatalf("/health missing capability fencing-token-v1: %#v", healthBody["capabilities"])
	}

	// 2. --require-fence rejects missing header with 403 fencing_token_required.
	rec, body := fenceHTTPRequest(t, h, http.MethodPost, "/write", "secret", "", map[string]any{
		"path":    targetFile,
		"content": "no-fence",
	})
	if rec.Code != http.StatusForbidden {
		t.Fatalf("missing fence under --require-fence: status=%d want 403 body=%s", rec.Code, rec.Body.String())
	}
	if body["errorCode"] != "fencing_token_required" || body["retryable"] != false {
		t.Fatalf("missing fence payload = %#v", body)
	}

	// 3. Out-of-range and malformed headers MUST return 400 invalid_fencing_token (NEVER 503).
	badTokens := []string{
		"clusterA:0:1",
		"clusterA:1:0",
		"clusterA:-1:1",
		"clusterA:1:-1",
		"clusterA:+1:1",
		"clusterA:1:+1",
		"clusterA:9007199254740992:1",
		"clusterA:1:9007199254740992",
		"clusterA:18446744073709551615:1",
		"clusterA:1:18446744073709551615",
		"clusterA:99999999999999999999999:1",
		"clusterA: 1:1",
		"clusterA:1:1 ",
		"clusterA:abc:1",
		":1:1",
		"bad cluster:1:1",
		"bad\tcluster:1:1",
		"bad\x00cluster:1:1",
		"bad\x7fcluster:1:1",
		strings.Repeat("a", 129) + ":1:1",
		"clusterA:1",
		"clusterA:1:2:3",
	}
	for _, bad := range badTokens {
		rec, body := fenceHTTPRequest(t, h, http.MethodPost, "/write", "secret", bad, map[string]any{
			"path":    targetFile,
			"content": "bad",
		})
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("bad token %q: status=%d want 400 (never 503); body=%s", bad, rec.Code, rec.Body.String())
		}
		if body["errorCode"] != "invalid_fencing_token" || body["retryable"] != false {
			t.Fatalf("bad token %q: body=%#v", bad, body)
		}
	}

	// Explicit empty header value -> 400.
	{
		req := httptest.NewRequest(http.MethodPost, "/write", strings.NewReader(`{"path":"x","content":"y"}`))
		req.Header.Set("Authorization", "Bearer secret")
		req.Header.Set("x-hecatos-fence", "")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("empty fence header: status=%d want 400; body=%s", rec.Code, rec.Body.String())
		}
	}

	// Multiple x-hecatos-fence headers -> 400.
	{
		req := httptest.NewRequest(http.MethodPost, "/write", strings.NewReader(`{"path":"x","content":"y"}`))
		req.Header.Set("Authorization", "Bearer secret")
		req.Header.Add("x-hecatos-fence", "clusterA:1:1")
		req.Header.Add("x-hecatos-fence", "clusterA:1:2")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("duplicate fence headers: status=%d want 400; body=%s", rec.Code, rec.Body.String())
		}
	}

	// Exact boundary valid values (128-byte clusterId and MaxSafeInteger 9007199254740991) succeed.
	maxCluster := strings.Repeat("c", 128)
	rec, _ = fenceHTTPRequest(t, h, http.MethodPost, "/write", "secret", maxCluster+":9007199254740991:9007199254740991", map[string]any{
		"path":       targetFile,
		"content":    "max-safe-ok",
		"commandId":  "cmd-val-1",
		"streamId":   "stream-val",
		"commandSeq": 1,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("max-safe boundary /write failed: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 4. Strict Auth -> Method (POST) -> Fence order:
	// Unauthenticated POST with higher fence returns 401 and does NOT advance watermark.
	rec, _ = fenceHTTPRequest(t, h, http.MethodPost, "/write", "wrong-token", "clusterOrder:99:99", map[string]any{
		"path":       targetFile,
		"content":    "unauth",
		"commandId":  "cmd-val-unauth",
		"streamId":   "stream-val",
		"commandSeq": 2,
	})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthenticated /write status=%d want 401", rec.Code)
	}
	// Authenticated GET with higher fence returns 405 and does NOT advance watermark.
	for _, path := range []string{"/write", "/transfer/upload/start", "/job/cancel", "/bg/write"} {
		rec, _ = fenceHTTPRequest(t, h, http.MethodGet, path, "secret", "clusterOrder:99:99", nil)
		if rec.Code != http.StatusMethodNotAllowed {
			t.Fatalf("GET %s status=%d want 405", path, rec.Code)
		}
	}
	// Subsequent valid POST with (clusterOrder, 1, 1) MUST succeed because neither 401 nor 405 advanced watermark.
	rec, _ = fenceHTTPRequest(t, h, http.MethodPost, "/write", "secret", "clusterOrder:1:1", map[string]any{
		"path":       targetFile,
		"content":    "order-verified",
		"commandId":  "cmd-val-2",
		"streamId":   "stream-val",
		"commandSeq": 2,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /write after 401/405 probes failed: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 5. Different clusterId is isolated: advancing clusterOrder to 10:10 does not block clusterIso at 1:1.
	rec, _ = fenceHTTPRequest(t, h, http.MethodPost, "/write", "secret", "clusterOrder:10:10", map[string]any{
		"path":       targetFile,
		"content":    "cluster-order-10",
		"commandId":  "cmd-val-3",
		"streamId":   "stream-val",
		"commandSeq": 3,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("clusterOrder 10:10 failed: status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec, _ = fenceHTTPRequest(t, h, http.MethodPost, "/write", "secret", "clusterIso:1:1", map[string]any{
		"path":       targetFile,
		"content":    "cluster-iso-1",
		"commandId":  "cmd-val-4",
		"streamId":   "stream-val",
		"commandSeq": 4,
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("clusterIso 1:1 should be isolated from clusterOrder: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 6. Read-only routes are NEVER blocked by --require-fence OR by a stale fence header.
	readChecks := []struct {
		method     string
		path       string
		body       any
		wantStatus int
	}{
		{http.MethodGet, "/health", nil, http.StatusOK},
		{http.MethodPost, "/read", map[string]any{"path": targetFile}, http.StatusOK},
		{http.MethodPost, "/list", map[string]any{"path": tmp}, http.StatusOK},
		{http.MethodPost, "/fs/stat", map[string]any{"path": targetFile}, http.StatusOK},
		{http.MethodPost, "/bg/list", map[string]any{}, http.StatusOK},
		{http.MethodPost, "/bg/read", map[string]any{"bgId": "missing-bg"}, http.StatusNotFound},
		{http.MethodPost, "/bg/status", map[string]any{"bgId": "missing-bg"}, http.StatusNotFound},
		{http.MethodPost, "/job/status", map[string]any{"jobId": "missing-job"}, http.StatusNotFound},
		{http.MethodPost, "/session/list", map[string]any{}, http.StatusOK},
		{http.MethodPost, "/command/head", map[string]any{"streamId": "stream-x"}, http.StatusOK},
		{http.MethodPost, "/transfer/upload/status", map[string]any{"uploadId": "missing-up"}, http.StatusNotFound},
		{http.MethodPost, "/transfer/download/start", map[string]any{"path": targetFile}, http.StatusOK},
	}
	for _, fenceVal := range []string{"", "clusterOrder:1:1"} {
		for _, rc := range readChecks {
			rec, body := fenceHTTPRequest(t, h, rc.method, rc.path, "secret", fenceVal, rc.body)
			if rec.Code != rc.wantStatus {
				t.Fatalf("read-only %s %s (fence=%q): status=%d want %d; body=%s", rc.method, rc.path, fenceVal, rec.Code, rc.wantStatus, rec.Body.String())
			}
			if body["errorCode"] == "fencing_token_stale" || body["errorCode"] == "fencing_token_required" {
				t.Fatalf("read-only %s %s unexpectedly fenced: %#v", rc.method, rc.path, body)
			}
			if rc.path == "/transfer/download/start" {
				if dlID, ok := body["downloadId"].(string); ok && dlID != "" {
					_, _ = fenceHTTPRequest(t, h, http.MethodPost, "/transfer/download/close", "secret", fenceVal, map[string]any{"downloadId": dlID})
				}
			}
		}
	}

	// 7. Fail-closed 503 when SQLite journal is unavailable.
	if err := j.close(); err != nil {
		t.Fatalf("close journal for 503 test: %v", err)
	}
	rec, body = fenceHTTPRequest(t, h, http.MethodPost, "/write", "secret", "clusterOrder:11:1", map[string]any{
		"path":    targetFile,
		"content": "db-down",
	})
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("closed journal fence check: status=%d want 503; body=%s", rec.Code, rec.Body.String())
	}
	if body["errorCode"] != "command_journal_unavailable" || body["retryable"] != true {
		t.Fatalf("closed journal fence payload = %#v", body)
	}
}

func TestFencingInMemoryFallbackWithoutJournal(t *testing.T) {
	tmp := t.TempDir()
	cfg := &config{token: "secret"} // journal == nil
	h := handler(cfg, time.Now())
	targetFile := filepath.Join(tmp, "mem.txt")

	rec, _ := fenceHTTPRequest(t, h, http.MethodPost, "/write", "secret", "clusterMem:2:5", map[string]any{
		"path":    targetFile,
		"content": "v1",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("in-memory fence /write failed: status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec, body := fenceHTTPRequest(t, h, http.MethodPost, "/write", "secret", "clusterMem:2:4", map[string]any{
		"path":    targetFile,
		"content": "stale",
	})
	assertStaleFenceResponse(t, "in-memory fallback stale", rec, body, "clusterMem", 2, 5)
}

func TestFencingConcurrentRaceStress(t *testing.T) {
	for _, withJournal := range []bool{true, false} {
		name := "memory"
		if withJournal {
			name = "sqlite"
		}
		t.Run(name, func(t *testing.T) {
			tmp := t.TempDir()
			cfg := &config{token: "secret"}
			if withJournal {
				j, err := openCommandJournal(filepath.Join(tmp, "state"))
				if err != nil {
					t.Fatalf("openCommandJournal: %v", err)
				}
				defer j.close()
				cfg.journal = j
			}
			h := handler(cfg, time.Now())

			const workers = 16
			const perWorker = 25
			const maxTerm = int64(8)
			const maxAct = int64(25)

			var wg sync.WaitGroup
			errCh := make(chan string, workers*perWorker)

			for w := 0; w < workers; w++ {
				w := w
				wg.Add(1)
				go func() {
					defer wg.Done()
					for i := 0; i < perWorker; i++ {
						// Deliberately interleave out-of-order (term, activationIndex) pairs
						// on the same clusterId, guaranteeing (maxTerm, maxAct) is reached.
						term := int64(((w*7 + i*3) % int(maxTerm)) + 1)
						act := int64(((w*11 + i*5) % int(maxAct)) + 1)
						if w == 0 && i == perWorker-1 {
							term = maxTerm
							act = maxAct
						}
						fence := fmt.Sprintf("clusterRace:%d:%d", term, act)
						req := httptest.NewRequest(http.MethodPost, "/job/cancel", strings.NewReader(`{"jobId":"nonexistent-race-job"}`))
						req.Header.Set("Authorization", "Bearer secret")
						req.Header.Set("x-hecatos-fence", fence)
						rec := httptest.NewRecorder()
						h.ServeHTTP(rec, req)

						// Accepted fence proceeds to handleJobCancel (404 not found);
						// rejected stale fence returns 409 fencing_token_stale.
						switch rec.Code {
						case http.StatusNotFound:
							// Fence allowed.
						case http.StatusConflict:
							var body map[string]any
							_ = json.Unmarshal(rec.Body.Bytes(), &body)
							if body["errorCode"] != "fencing_token_stale" {
								errCh <- fmt.Sprintf("unexpected 409 body for %s: %s", fence, rec.Body.String())
							}
						default:
							errCh <- fmt.Sprintf("unexpected status %d for %s: %s", rec.Code, fence, rec.Body.String())
						}
					}
				}()
			}
			wg.Wait()
			close(errCh)
			for msg := range errCh {
				t.Fatal(msg)
			}

			// Final watermark must be exactly (maxTerm, maxAct): (maxTerm, maxAct-1) must be 409 with seen=(maxTerm, maxAct).
			rec, body := fenceHTTPRequest(t, h, http.MethodPost, "/job/cancel", "secret", fmt.Sprintf("clusterRace:%d:%d", maxTerm, maxAct-1), map[string]any{
				"jobId": "nonexistent-race-job",
			})
			assertStaleFenceResponse(t, "final race watermark check", rec, body, "clusterRace", maxTerm, maxAct)
		})
	}
}

func TestResolveFenceConfigAndValidateClusterID(t *testing.T) {
	validClusterIDs := []string{
		"a",
		"clusterA",
		"prod-us-east_1.primary",
		strings.Repeat("c", maxFenceClusterIDLen),
		"集群-1",
	}
	for _, id := range validClusterIDs {
		if err := validateFenceClusterID(id); err != nil {
			t.Fatalf("validateFenceClusterID(%q) unexpected error: %v", id, err)
		}
	}

	invalidClusterIDs := []struct {
		name string
		id   string
	}{
		{"empty", ""},
		{"single space", " "},
		{"leading and trailing spaces", " prod "},
		{"colon", "a:b"},
		{"newline", "a\nb"},
		{"tab", "a\tb"},
		{"nul byte", "a\x00b"},
		{"del byte", "a\x7fb"},
		{"unicode nbsp", "a\u00a0b"},
		{"invalid utf8", string([]byte{0xff, 0xfe})},
		{"129 bytes", strings.Repeat("a", maxFenceClusterIDLen+1)},
	}
	for _, tc := range invalidClusterIDs {
		err := validateFenceClusterID(tc.id)
		if err == nil {
			t.Fatalf("validateFenceClusterID(%s=%q) succeeded, want error", tc.name, tc.id)
		}
		if strings.Contains(err.Error(), "invalid fencing token:") {
			t.Fatalf("validateFenceClusterID(%s) should return bare error message, got %q", tc.name, err.Error())
		}
		// parseFenceToken wraps validateFenceClusterID errors (for inputs without ':').
		if !strings.Contains(tc.id, ":") {
			_, parseErr := parseFenceToken(tc.id + ":1:1")
			if parseErr == nil || !strings.HasPrefix(parseErr.Error(), "invalid fencing token: ") {
				t.Fatalf("parseFenceToken(%s) err = %v, want prefixed error", tc.name, parseErr)
			}
		}
	}

	resolveCases := []struct {
		name           string
		requireFence   bool
		fenceClusterID string
		set            bool
		wantRequire    bool
		wantCluster    string
		wantErr        bool
	}{
		{
			name:         "omitted",
			requireFence: false, fenceClusterID: "", set: false,
			wantRequire: false, wantCluster: "", wantErr: false,
		},
		{
			name:         "require-fence only",
			requireFence: true, fenceClusterID: "", set: false,
			wantRequire: true, wantCluster: "", wantErr: false,
		},
		{
			name:         "fence-cluster-id implies require-fence",
			requireFence: false, fenceClusterID: "clusterA", set: true,
			wantRequire: true, wantCluster: "clusterA", wantErr: false,
		},
		{
			name:         "require-fence plus fence-cluster-id",
			requireFence: true, fenceClusterID: "clusterA", set: true,
			wantRequire: true, wantCluster: "clusterA", wantErr: false,
		},
		{
			name:         "explicit empty fence-cluster-id rejected",
			requireFence: false, fenceClusterID: "", set: true,
			wantErr: true,
		},
		{
			name:         "explicit empty fence-cluster-id with require-fence rejected",
			requireFence: true, fenceClusterID: "", set: true,
			wantErr: true,
		},
		{
			name:         "whitespace-padded fence-cluster-id rejected without trimming",
			requireFence: false, fenceClusterID: " prod ", set: true,
			wantErr: true,
		},
		{
			name:         "non-empty fence-cluster-id validated even if set=false",
			requireFence: false, fenceClusterID: "clusterA", set: false,
			wantRequire: true, wantCluster: "clusterA", wantErr: false,
		},
		{
			name:         "invalid fence-cluster-id with set=false rejected",
			requireFence: false, fenceClusterID: "a:b", set: false,
			wantErr: true,
		},
	}
	for _, tc := range resolveCases {
		gotReq, gotCluster, err := resolveFenceConfig(tc.requireFence, tc.fenceClusterID, tc.set)
		if tc.wantErr {
			if err == nil {
				t.Fatalf("%s: expected error, got require=%v cluster=%q", tc.name, gotReq, gotCluster)
			}
			continue
		}
		if err != nil {
			t.Fatalf("%s: unexpected error: %v", tc.name, err)
		}
		if gotReq != tc.wantRequire || gotCluster != tc.wantCluster {
			t.Fatalf("%s: got (%v, %q), want (%v, %q)", tc.name, gotReq, gotCluster, tc.wantRequire, tc.wantCluster)
		}
	}
}

func TestFencingClusterPinning(t *testing.T) {
	t.Run("sqlite", func(t *testing.T) {
		tmp := t.TempDir()
		stateDir := filepath.Join(tmp, "state")
		j, err := openCommandJournal(stateDir)
		if err != nil {
			t.Fatalf("openCommandJournal: %v", err)
		}
		defer j.close()

		// Deliberately leave requireFence=false to verify defense-in-depth when fenceClusterID is set.
		cfg := &config{token: "secret", journal: j, stateDir: stateDir, fenceClusterID: "clusterA"}
		h := handler(cfg, time.Now())

		targetFile := filepath.Join(tmp, "pinned.txt")
		if err := os.WriteFile(targetFile, []byte("initial-pinned"), 0o600); err != nil {
			t.Fatalf("seed targetFile: %v", err)
		}

		// 1. Missing header -> 403 fencing_token_required (defense-in-depth even with requireFence=false).
		rec, body := fenceHTTPRequest(t, h, http.MethodPost, "/write", "secret", "", map[string]any{
			"path":    targetFile,
			"content": "missing-fence",
		})
		if rec.Code != http.StatusForbidden {
			t.Fatalf("missing fence under fenceClusterID: status=%d want 403; body=%s", rec.Code, rec.Body.String())
		}
		if body["errorCode"] != "fencing_token_required" || body["retryable"] != false {
			t.Fatalf("missing fence payload = %#v", body)
		}
		if strings.Contains(rec.Body.String(), "clusterA") {
			t.Fatalf("missing fence response leaked pinned clusterId: %s", rec.Body.String())
		}

		// 2. Malformed header -> 400 invalid_fencing_token.
		rec, body = fenceHTTPRequest(t, h, http.MethodPost, "/write", "secret", "clusterB:0:1", map[string]any{
			"path":    targetFile,
			"content": "bad-fence",
		})
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("malformed fence under fenceClusterID: status=%d want 400; body=%s", rec.Code, rec.Body.String())
		}
		if body["errorCode"] != "invalid_fencing_token" || body["retryable"] != false {
			t.Fatalf("malformed fence payload = %#v", body)
		}

		// 3. Auth-before-fence and method-before-fence ordering preserved.
		rec, _ = fenceHTTPRequest(t, h, http.MethodPost, "/write", "wrong-secret", "clusterB:99:99", map[string]any{
			"path":    targetFile,
			"content": "unauth",
		})
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("wrong Bearer + wrong cluster: status=%d want 401; body=%s", rec.Code, rec.Body.String())
		}

		rec, _ = fenceHTTPRequest(t, h, http.MethodGet, "/write", "secret", "clusterB:99:99", nil)
		if rec.Code != http.StatusMethodNotAllowed {
			t.Fatalf("GET /write + wrong cluster: status=%d want 405; body=%s", rec.Code, rec.Body.String())
		}

		// 4. Foreign cluster (clusterB:99:99) rejected with 403 fencing_cluster_mismatch across ALL 20 fenced routes.
		fencedRoutes := []struct {
			path string
			body map[string]any
		}{
			{"/write", map[string]any{"path": targetFile, "content": "foreign-overwrite", "commandId": "cmd-foreign-write", "streamId": "stream-pin", "commandSeq": 1}},
			{"/edit", map[string]any{"path": targetFile, "edits": []map[string]string{{"oldText": "initial-pinned", "newText": "foreign"}}}},
			{"/exec", map[string]any{"command": "echo foreign", "commandId": "cmd-foreign-exec", "streamId": "stream-pin", "commandSeq": 1}},
			{"/fs/rm", map[string]any{"path": targetFile}},
			{"/fs/mv", map[string]any{"src": targetFile, "dst": filepath.Join(tmp, "moved.txt")}},
			{"/fs/cp", map[string]any{"src": targetFile, "dst": filepath.Join(tmp, "copied.txt")}},
			{"/bg/start", map[string]any{"command": "echo foreign-bg"}},
			{"/bg/write", map[string]any{"bgId": "bg-nonexistent", "input": "hello", "inputSeq": 1}},
			{"/bg/kill", map[string]any{"bgId": "bg-nonexistent"}},
			{"/job/cancel", map[string]any{"jobId": "job-nonexistent"}},
			{"/session/create", map[string]any{}},
			{"/session/exec", map[string]any{"sessionId": "sess-nonexistent", "command": "echo hi"}},
			{"/session/close", map[string]any{"sessionId": "sess-nonexistent"}},
			{"/transfer/upload/start", map[string]any{"path": filepath.Join(tmp, "up.bin"), "totalBytes": 4}},
			{"/transfer/upload/part", map[string]any{"uploadId": "up-nonexistent", "offset": 0, "data": "AAAA"}},
			{"/transfer/upload/commit", map[string]any{"uploadId": "up-nonexistent"}},
			{"/transfer/upload/abort", map[string]any{"uploadId": "up-nonexistent"}},
			{"/command/reconcile", map[string]any{"commandId": "cmd-foreign-1", "reconcileStatus": "canceled"}},
			{"/update", map[string]any{"path": filepath.Join(tmp, "missing-bin"), "sha256": strings.Repeat("a", 64)}},
			{"/uninstall", map[string]any{"dryRun": true}},
		}
		if len(fencedRoutes) != 20 {
			t.Fatalf("expected 20 fenced routes in test table, got %d", len(fencedRoutes))
		}

		for _, rt := range fencedRoutes {
			rec, body = fenceHTTPRequest(t, h, http.MethodPost, rt.path, "secret", "clusterB:99:99", rt.body)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("foreign cluster %s: status=%d want 403; body=%s", rt.path, rec.Code, rec.Body.String())
			}
			if body["errorCode"] != "fencing_cluster_mismatch" {
				t.Fatalf("foreign cluster %s: errorCode=%#v want fencing_cluster_mismatch; body=%s", rt.path, body["errorCode"], rec.Body.String())
			}
			if body["error"] != "fencing token cluster mismatch" {
				t.Fatalf("foreign cluster %s: error=%#v want %q", rt.path, body["error"], "fencing token cluster mismatch")
			}
			if body["retryable"] != false {
				t.Fatalf("foreign cluster %s: retryable=%#v want false", rt.path, body["retryable"])
			}
			if strings.Contains(rec.Body.String(), "clusterA") {
				t.Fatalf("foreign cluster %s response leaked pinned clusterId: %s", rt.path, rec.Body.String())
			}
		}

		// Disk untouched.
		if got, err := os.ReadFile(targetFile); err != nil || string(got) != "initial-pinned" {
			t.Fatalf("targetFile modified by foreign cluster: got=%q err=%v", string(got), err)
		}
		// SQLite fence_watermarks has NO row for clusterB.
		var foreignCount int
		if err := j.db.QueryRow(`SELECT COUNT(*) FROM fence_watermarks WHERE cluster_id=?`, "clusterB").Scan(&foreignCount); err != nil {
			t.Fatalf("query fence_watermarks for clusterB: %v", err)
		}
		if foreignCount != 0 {
			t.Fatalf("fence_watermarks unexpectedly recorded %d row(s) for foreign clusterB", foreignCount)
		}

		// 5. /health does NOT leak clusterA; read-only routes still work without header and with foreign cluster header.
		readOnlyChecks := []struct {
			method     string
			path       string
			body       any
			wantStatus int
		}{
			{http.MethodGet, "/health", nil, http.StatusOK},
			{http.MethodPost, "/read", map[string]any{"path": targetFile}, http.StatusOK},
			{http.MethodPost, "/bg/status", map[string]any{"bgId": "missing-bg"}, http.StatusNotFound},
		}
		for _, fenceVal := range []string{"", "clusterB:99:99"} {
			for _, rc := range readOnlyChecks {
				rec, body = fenceHTTPRequest(t, h, rc.method, rc.path, "secret", fenceVal, rc.body)
				if rec.Code != rc.wantStatus {
					t.Fatalf("read-only %s %s (fence=%q): status=%d want %d; body=%s", rc.method, rc.path, fenceVal, rec.Code, rc.wantStatus, rec.Body.String())
				}
				if body["errorCode"] == "fencing_cluster_mismatch" || body["errorCode"] == "fencing_token_required" {
					t.Fatalf("read-only %s %s unexpectedly blocked: %#v", rc.method, rc.path, body)
				}
				if rc.path == "/health" && strings.Contains(rec.Body.String(), "clusterA") {
					t.Fatalf("/health leaked pinned clusterId: %s", rec.Body.String())
				}
			}
		}

		// 6. Matching cluster (clusterA:2:5) succeeds and advances watermark; stale clusterA:2:4 returns 409.
		rec, _ = fenceHTTPRequest(t, h, http.MethodPost, "/write", "secret", "clusterA:2:5", map[string]any{
			"path":       targetFile,
			"content":    "clusterA-v1",
			"commandId":  "cmd-pin-ok-1",
			"streamId":   "stream-pin",
			"commandSeq": 1,
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("matching cluster /write failed: status=%d body=%s", rec.Code, rec.Body.String())
		}
		if got, err := os.ReadFile(targetFile); err != nil || string(got) != "clusterA-v1" {
			t.Fatalf("targetFile after matching write = %q err=%v", string(got), err)
		}

		rec, body = fenceHTTPRequest(t, h, http.MethodPost, "/write", "secret", "clusterA:2:4", map[string]any{
			"path":    targetFile,
			"content": "clusterA-stale",
		})
		assertStaleFenceResponse(t, "pinned clusterA stale 2:4", rec, body, "clusterA", 2, 5)
	})

	t.Run("memory", func(t *testing.T) {
		tmp := t.TempDir()
		cfg := &config{token: "secret", fenceClusterID: "clusterA"} // journal == nil, requireFence == false
		h := handler(cfg, time.Now())
		targetFile := filepath.Join(tmp, "mem-pinned.txt")

		rec, body := fenceHTTPRequest(t, h, http.MethodPost, "/write", "secret", "clusterB:99:99", map[string]any{
			"path":    targetFile,
			"content": "foreign-mem",
		})
		if rec.Code != http.StatusForbidden {
			t.Fatalf("in-memory foreign cluster: status=%d want 403; body=%s", rec.Code, rec.Body.String())
		}
		if body["errorCode"] != "fencing_cluster_mismatch" || body["retryable"] != false {
			t.Fatalf("in-memory foreign cluster payload = %#v", body)
		}
		if strings.Contains(rec.Body.String(), "clusterA") {
			t.Fatalf("in-memory foreign cluster response leaked clusterA: %s", rec.Body.String())
		}

		cfg.fenceMu.Lock()
		_, hasForeign := cfg.fenceWatermarks["clusterB"]
		cfg.fenceMu.Unlock()
		if hasForeign {
			t.Fatalf("in-memory fenceWatermarks unexpectedly contains foreign key clusterB")
		}

		// Matching cluster works and advances in-memory watermark.
		rec, _ = fenceHTTPRequest(t, h, http.MethodPost, "/write", "secret", "clusterA:2:5", map[string]any{
			"path":    targetFile,
			"content": "ok-mem",
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("in-memory matching cluster failed: status=%d body=%s", rec.Code, rec.Body.String())
		}
		rec, body = fenceHTTPRequest(t, h, http.MethodPost, "/write", "secret", "clusterA:2:4", map[string]any{
			"path":    targetFile,
			"content": "stale-mem",
		})
		assertStaleFenceResponse(t, "in-memory pinned stale", rec, body, "clusterA", 2, 5)
	})
}

func TestFencingPostQueueRecheckRejectsStaleRequest(t *testing.T) {
	tmp := t.TempDir()
	stateDir := filepath.Join(tmp, "state")
	j, err := openCommandJournal(stateDir)
	if err != nil {
		t.Fatalf("openCommandJournal: %v", err)
	}
	defer j.close()

	mq := newMutationQueue(8)
	cfg := &config{token: "secret", journal: j, stateDir: stateDir, mutationQueue: mq}
	h := handler(cfg, time.Now())

	targetFile := filepath.Join(tmp, "queued-stale.txt")
	holder, _, busy := mq.Acquire(context.Background(), "exclusive-holder", "cmd-holder", "hold", time.Second)
	if busy != nil {
		t.Fatalf("initial exclusive acquire failed: %#v", busy)
	}
	holderReleased := false
	defer func() {
		if !holderReleased {
			holder.Release()
		}
	}()

	type respResult struct {
		rec  *httptest.ResponseRecorder
		body map[string]any
	}
	queuedWriteDone := make(chan respResult, 1)
	queueWaitMs := 5000
	go func() {
		rec, body := fenceHTTPRequest(t, h, http.MethodPost, "/write", "secret", "clusterA:1:1", map[string]any{
			"path":        targetFile,
			"content":     "stale-overwrite",
			"queueWaitMs": queueWaitMs,
			"commandId":   "cmd-old-queued",
			"streamId":    "stream-post-queue",
			"commandSeq":  1,
		})
		queuedWriteDone <- respResult{rec: rec, body: body}
	}()

	// Wait until the old host request is queued behind the exclusive holder.
	deadline := time.Now().Add(3 * time.Second)
	queued := false
	for time.Now().Before(deadline) {
		if depth, _ := mq.Snapshot()["queueDepth"].(int); depth == 1 {
			queued = true
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !queued {
		t.Fatalf("old host /write never entered mutationQueue waiter list")
	}

	// New host advances watermark via detached /exec while the old host is queued.
	newRec, _ := fenceHTTPRequest(t, h, http.MethodPost, "/exec", "secret", "clusterA:2:1", map[string]any{
		"command":      "echo new-host",
		"mutationLane": "detached",
		"commandId":    "cmd-new-detached",
		"streamId":     "stream-post-queue",
		"commandSeq":   1,
	})
	if newRec.Code != http.StatusOK {
		t.Fatalf("new host detached /exec failed: status=%d body=%s", newRec.Code, newRec.Body.String())
	}

	// Release holder so the queued old host wakes up with queuedMs > 0.
	holder.Release()
	holderReleased = true

	res := <-queuedWriteDone
	assertStaleFenceResponse(t, "queued old host /write", res.rec, res.body, "clusterA", 2, 1)

	if _, err := os.Stat(targetFile); !os.IsNotExist(err) {
		t.Fatalf("stale queued /write touched targetFile on disk: err=%v", err)
	}
	if _, err := j.commandStatus("cmd-old-queued"); err == nil {
		t.Fatalf("stale queued /write unexpectedly recorded command in SQLite journal")
	}
	head, err := j.head("stream-post-queue")
	if err != nil {
		t.Fatalf("journal head: %v", err)
	}
	if head["headSeq"] != int64(1) {
		t.Fatalf("journal headSeq = %v, want 1", head["headSeq"])
	}

	// Also verify /transfer/upload/commit uses acquireMutationLease post-queue fence recheck.
	holder2, _, busy2 := mq.Acquire(context.Background(), "exclusive-holder-2", "cmd-holder-2", "hold", time.Second)
	if busy2 != nil {
		t.Fatalf("second exclusive acquire failed: %#v", busy2)
	}
	holder2Released := false
	defer func() {
		if !holder2Released {
			holder2.Release()
		}
	}()

	queuedCommitDone := make(chan respResult, 1)
	go func() {
		rec, body := fenceHTTPRequest(t, h, http.MethodPost, "/transfer/upload/commit", "secret", "clusterA:2:1", map[string]any{
			"uploadId":    "missing-upload",
			"queueWaitMs": queueWaitMs,
		})
		queuedCommitDone <- respResult{rec: rec, body: body}
	}()

	deadline = time.Now().Add(3 * time.Second)
	queued = false
	for time.Now().Before(deadline) {
		if depth, _ := mq.Snapshot()["queueDepth"].(int); depth == 1 {
			queued = true
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if !queued {
		t.Fatalf("old host /transfer/upload/commit never entered mutationQueue waiter list")
	}

	newRec2, _ := fenceHTTPRequest(t, h, http.MethodPost, "/exec", "secret", "clusterA:3:1", map[string]any{
		"command":      "echo newer-host",
		"mutationLane": "detached",
		"commandId":    "cmd-newer-detached",
		"streamId":     "stream-post-queue",
		"commandSeq":   2,
	})
	if newRec2.Code != http.StatusOK {
		t.Fatalf("newer host detached /exec failed: status=%d body=%s", newRec2.Code, newRec2.Body.String())
	}

	holder2.Release()
	holder2Released = true

	commitRes := <-queuedCommitDone
	assertStaleFenceResponse(t, "queued /transfer/upload/commit", commitRes.rec, commitRes.body, "clusterA", 3, 1)
}

type slowSplitBodyReader struct {
	first      []byte
	second     []byte
	stage      int
	enteredCh  chan struct{}
	releaseCh  chan struct{}
	enteredOne sync.Once
}

func newSlowSplitBodyReader(payload any) (*slowSplitBodyReader, <-chan struct{}, chan struct{}) {
	raw, err := json.Marshal(payload)
	if err != nil {
		panic(err)
	}
	mid := len(raw) / 2
	entered := make(chan struct{})
	release := make(chan struct{})
	return &slowSplitBodyReader{
		first:     raw[:mid],
		second:    raw[mid:],
		enteredCh: entered,
		releaseCh: release,
	}, entered, release
}

func (sr *slowSplitBodyReader) Read(p []byte) (int, error) {
	switch sr.stage {
	case 0:
		n := copy(p, sr.first)
		sr.first = sr.first[n:]
		if len(sr.first) == 0 {
			sr.stage = 1
		}
		return n, nil
	case 1:
		sr.enteredOne.Do(func() { close(sr.enteredCh) })
		<-sr.releaseCh
		sr.stage = 2
		fallthrough
	case 2:
		if len(sr.second) == 0 {
			return 0, io.EOF
		}
		n := copy(p, sr.second)
		sr.second = sr.second[n:]
		if len(sr.second) == 0 {
			return n, io.EOF
		}
		return n, nil
	default:
		return 0, io.EOF
	}
}

func serveSlowFenceRequest(
	t *testing.T,
	h http.Handler,
	path string,
	token string,
	initialFence string,
	body any,
	advanceFn func(),
) (*httptest.ResponseRecorder, map[string]any) {
	t.Helper()
	sr, entered, release := newSlowSplitBodyReader(body)
	req := httptest.NewRequest(http.MethodPost, path, sr)
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("x-hecatos-fence", initialFence)
	rec := httptest.NewRecorder()
	done := make(chan struct{})
	go func() {
		defer close(done)
		h.ServeHTTP(rec, req)
	}()

	<-entered
	advanceFn()
	close(release)
	<-done

	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec, out
}

func TestFencingPostBodyRecheckRejectsStaleUnqueuedSharedWrite(t *testing.T) {
	tmp := t.TempDir()
	stateDir := filepath.Join(tmp, "state")
	j, err := openCommandJournal(stateDir)
	if err != nil {
		t.Fatalf("openCommandJournal: %v", err)
	}
	defer j.close()

	mq := newMutationQueue(8)
	cfg := &config{token: "secret", journal: j, stateDir: stateDir, mutationQueue: mq}
	h := handler(cfg, time.Now())

	targetFile := filepath.Join(tmp, "unqueued-slow-write.txt")
	rec, body := serveSlowFenceRequest(t, h, "/write", "secret", "clusterA:1:1", map[string]any{
		"path":         targetFile,
		"content":      "stale-unqueued-write",
		"mutationLane": "concurrent",
		"commandId":    "cmd-slow-unqueued-write",
		"streamId":     "stream-slow-write",
		"commandSeq":   1,
	}, func() {
		// Advance watermark while the unqueued /write body is streaming (nothing holds mq).
		advRec, _ := fenceHTTPRequest(t, h, http.MethodPost, "/job/cancel", "secret", "clusterA:2:1", map[string]any{
			"jobId": "nonexistent-advance",
		})
		if advRec.Code != http.StatusNotFound {
			t.Fatalf("advance watermark /job/cancel status=%d, want 404: %s", advRec.Code, advRec.Body.String())
		}
	})
	assertStaleFenceResponse(t, "slow unqueued shared-lane /write", rec, body, "clusterA", 2, 1)

	if _, err := os.Stat(targetFile); !os.IsNotExist(err) {
		t.Fatalf("stale unqueued /write touched disk file: err=%v", err)
	}
	if _, err := j.commandStatus("cmd-slow-unqueued-write"); err == nil {
		t.Fatalf("stale unqueued /write unexpectedly recorded command in SQLite journal")
	}
	head, err := j.head("stream-slow-write")
	if err != nil {
		t.Fatalf("journal head: %v", err)
	}
	if head["headSeq"] != int64(0) {
		t.Fatalf("journal headSeq = %v, want 0", head["headSeq"])
	}
}

func TestFencingPostBodyRecheckRejectsStaleNonLeaseRoutes(t *testing.T) {
	tmp := t.TempDir()
	stateDir := filepath.Join(tmp, "state")
	j, err := openCommandJournal(stateDir)
	if err != nil {
		t.Fatalf("openCommandJournal: %v", err)
	}
	t.Cleanup(func() { _ = j.close() })
	t.Cleanup(func() { waitBgDrain(3 * time.Second) })

	mq := newMutationQueue(8)
	cfg := &config{token: "secret", journal: j, stateDir: stateDir, mutationQueue: mq}
	h := handler(cfg, time.Now())

	// 1. Slow-body /transfer/upload/part rejected after watermark advances mid-stream.
	uploadTarget := filepath.Join(tmp, "slow-part.bin")
	startRec, startBody := fenceHTTPRequest(t, h, http.MethodPost, "/transfer/upload/start", "secret", "clusterA:1:1", map[string]any{
		"path":       uploadTarget,
		"totalBytes": 4,
		"commandId":  "cmd-slow-part-upload",
		"streamId":   "stream-slow-routes",
		"commandSeq": 1,
	})
	if startRec.Code != http.StatusOK {
		t.Fatalf("/transfer/upload/start failed: %d %s", startRec.Code, startRec.Body.String())
	}
	uploadID, _ := startBody["uploadId"].(string)
	if uploadID == "" {
		t.Fatalf("missing uploadId: %#v", startBody)
	}
	t.Cleanup(func() {
		_, _ = handleTransferUploadAbort(reqBody{UploadId: &uploadID})
	})

	rec, body := serveSlowFenceRequest(t, h, "/transfer/upload/part", "secret", "clusterA:1:1", map[string]any{
		"uploadId": uploadID,
		"offset":   0,
		"data":     base64.StdEncoding.EncodeToString([]byte("test")),
	}, func() {
		advRec, _ := fenceHTTPRequest(t, h, http.MethodPost, "/job/cancel", "secret", "clusterA:2:1", map[string]any{
			"jobId": "advance-part",
		})
		if advRec.Code != http.StatusNotFound {
			t.Fatalf("advance watermark status=%d, want 404", advRec.Code)
		}
	})
	assertStaleFenceResponse(t, "slow-body /transfer/upload/part", rec, body, "clusterA", 2, 1)

	statusRec, statusBody := fenceHTTPRequest(t, h, http.MethodPost, "/transfer/upload/status", "secret", "", map[string]any{
		"uploadId": uploadID,
	})
	if statusRec.Code != http.StatusOK {
		t.Fatalf("/transfer/upload/status failed: %d %s", statusRec.Code, statusRec.Body.String())
	}
	if got, _ := statusBody["receivedTotal"].(float64); got != 0 {
		t.Fatalf("stale /transfer/upload/part wrote bytes: receivedTotal=%v, want 0", statusBody["receivedTotal"])
	}

	// 2. Slow-body /bg/kill rejected after watermark advances mid-stream, leaving job running.
	sleepCmd := "sleep 30"
	if runtime.GOOS == "windows" {
		sleepCmd = "ping -n 30 127.0.0.1 >nul"
	}
	bgRec, bgBody := fenceHTTPRequest(t, h, http.MethodPost, "/bg/start", "secret", "clusterA:2:1", map[string]any{
		"command":    sleepCmd,
		"commandId":  "cmd-slow-kill-bg",
		"streamId":   "stream-slow-routes",
		"commandSeq": 2,
	})
	if bgRec.Code != http.StatusOK {
		t.Fatalf("/bg/start failed: %d %s", bgRec.Code, bgRec.Body.String())
	}
	bgID, _ := bgBody["bgId"].(string)
	if bgID == "" {
		t.Fatalf("missing bgId: %#v", bgBody)
	}
	t.Cleanup(func() {
		_, _ = handleBgKill(reqBody{BgId: &bgID})
	})

	rec, body = serveSlowFenceRequest(t, h, "/bg/kill", "secret", "clusterA:2:1", map[string]any{
		"bgId":       bgID,
		"commandId":  "cmd-stale-bg-kill",
		"streamId":   "stream-slow-routes",
		"commandSeq": 3,
	}, func() {
		advRec, _ := fenceHTTPRequest(t, h, http.MethodPost, "/job/cancel", "secret", "clusterA:3:1", map[string]any{
			"jobId": "advance-bg-kill",
		})
		if advRec.Code != http.StatusNotFound {
			t.Fatalf("advance watermark status=%d, want 404", advRec.Code)
		}
	})
	assertStaleFenceResponse(t, "slow-body /bg/kill", rec, body, "clusterA", 3, 1)

	bgStatRec, bgStatBody := fenceHTTPRequest(t, h, http.MethodPost, "/bg/status", "secret", "", map[string]any{
		"bgId": bgID,
	})
	if bgStatRec.Code != http.StatusOK || bgStatBody["status"] != "running" {
		t.Fatalf("stale /bg/kill stopped bg job: status=%d body=%s", bgStatRec.Code, bgStatRec.Body.String())
	}
	if _, err := j.commandStatus("cmd-stale-bg-kill"); err == nil {
		t.Fatalf("stale /bg/kill unexpectedly recorded command in SQLite journal")
	}

	// 3. Remaining non-lease fenced routes (/transfer/upload/start, /transfer/upload/abort,
	//    /job/cancel, /bg/write, /command/reconcile) and detached /exec also recheck fence post-body.
	term := int64(3)
	otherRoutes := []struct {
		path string
		body map[string]any
	}{
		{"/transfer/upload/start", map[string]any{"path": filepath.Join(tmp, "never-created.bin"), "totalBytes": 4, "commandId": "cmd-stale-start", "streamId": "stream-slow-routes", "commandSeq": 3}},
		{"/transfer/upload/abort", map[string]any{"uploadId": uploadID}},
		{"/job/cancel", map[string]any{"jobId": bgID}},
		{"/bg/write", map[string]any{"bgId": bgID, "input": "hello", "inputSeq": 1}},
		{"/command/reconcile", map[string]any{"commandId": "cmd-slow-part-upload", "reconcileStatus": "canceled"}},
		{"/exec", map[string]any{"command": "echo stale-detached", "mutationLane": "detached", "commandId": "cmd-stale-detached", "streamId": "stream-slow-routes", "commandSeq": 3}},
	}
	for _, rt := range otherRoutes {
		curFence := fmt.Sprintf("clusterA:%d:1", term)
		nextTerm := term + 1
		nextFence := fmt.Sprintf("clusterA:%d:1", nextTerm)
		rec, body := serveSlowFenceRequest(t, h, rt.path, "secret", curFence, rt.body, func() {
			advRec, _ := fenceHTTPRequest(t, h, http.MethodPost, "/job/cancel", "secret", nextFence, map[string]any{
				"jobId": "advance-other-" + rt.path,
			})
			if advRec.Code != http.StatusNotFound {
				t.Fatalf("advance watermark for %s status=%d, want 404", rt.path, advRec.Code)
			}
		})
		assertStaleFenceResponse(t, "slow-body "+rt.path, rec, body, "clusterA", nextTerm, 1)
		term = nextTerm
	}
	// Verify upload is still open (not aborted by stale /transfer/upload/abort) and bg job still running.
	statusRec, _ = fenceHTTPRequest(t, h, http.MethodPost, "/transfer/upload/status", "secret", "", map[string]any{
		"uploadId": uploadID,
	})
	if statusRec.Code != http.StatusOK {
		t.Fatalf("stale /transfer/upload/abort closed upload: %d %s", statusRec.Code, statusRec.Body.String())
	}
	bgStatRec, bgStatBody = fenceHTTPRequest(t, h, http.MethodPost, "/bg/status", "secret", "", map[string]any{
		"bgId": bgID,
	})
	if bgStatRec.Code != http.StatusOK || bgStatBody["status"] != "running" {
		t.Fatalf("stale /job/cancel stopped bg job: %d %s", bgStatRec.Code, bgStatRec.Body.String())
	}
}
