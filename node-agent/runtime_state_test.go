package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func postJSONWithToken(t *testing.T, baseURL, token, route string, payload any) (int, map[string]any) {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal %s payload: %v", route, err)
	}
	req, err := http.NewRequest(http.MethodPost, baseURL+route, bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("new request %s: %v", route, err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST %s: %v", route, err)
	}
	defer resp.Body.Close()
	bodyBytes, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read %s body: %v", route, err)
	}
	var out map[string]any
	if len(bodyBytes) > 0 {
		if err := json.Unmarshal(bodyBytes, &out); err != nil {
			t.Fatalf("unmarshal %s (%d: %s): %v", route, resp.StatusCode, string(bodyBytes), err)
		}
	}
	return resp.StatusCode, out
}

func TestIsolatedNodeRuntimeStateOverHTTP(t *testing.T) {
	cfgA := &config{token: "tok-a", runtime: newNodeRuntimeState()}
	cfgB := &config{token: "tok-b", runtime: newNodeRuntimeState()}

	srvA := httptest.NewServer(handler(cfgA, time.Now()))
	defer srvA.Close()
	srvB := httptest.NewServer(handler(cfgB, time.Now()))
	defer srvB.Close()

	dirA := t.TempDir()
	dirB := t.TempDir()

	// 1. Sessions created via HTTP in srvA must not be visible in srvB.
	code, resA := postJSONWithToken(t, srvA.URL, cfgA.token, "/session/create", map[string]any{"cwd": dirA})
	if code != http.StatusOK {
		t.Fatalf("srvA /session/create = %d (%v)", code, resA)
	}
	sidA, _ := resA["sessionId"].(string)
	codeB, _ := postJSONWithToken(t, srvB.URL, cfgB.token, "/session/close", map[string]any{"sessionId": sidA})
	if codeB != http.StatusNotFound {
		t.Fatalf("srvB /session/close for srvA session = %d, want 404", codeB)
	}
	_, _ = postJSONWithToken(t, srvA.URL, cfgA.token, "/session/close", map[string]any{"sessionId": sidA})

	// 2. Expired upload slots in cfgA must be reaped on demand by HTTP /transfer/upload/start.
	expiredAt := time.Now().Add(-time.Hour)
	for i := 0; i < maxActiveTransferSessions; i++ {
		id := fmt.Sprintf("expired-upload-%02d", i)
		ok := cfgA.runtimeState().uploads.Admit(&transferUpload{
			id:       id,
			cfg:      cfgA,
			path:     filepath.Join(dirA, fmt.Sprintf("stale-%02d.bin", i)),
			lastUsed: expiredAt,
		}, 128)
		if !ok {
			t.Fatalf("seed expired upload #%d failed", i)
		}
	}
	uploadTarget := filepath.Join(dirA, "fresh-upload.bin")
	upCode, upRes := postJSONWithToken(t, srvA.URL, cfgA.token, "/transfer/upload/start", map[string]any{
		"path":       uploadTarget,
		"totalBytes": 0,
	})
	if upCode != http.StatusOK {
		t.Fatalf("srvA /transfer/upload/start after 64 expired slots = %d (%v), want 200", upCode, upRes)
	}
	uploadID, _ := upRes["uploadId"].(string)

	// 3. HTTP textCredits isolation across /write, /read (text:true), and /edit.
	fileA := filepath.Join(dirA, "doc.txt")
	fileB := filepath.Join(dirB, "doc.txt")
	if err := os.WriteFile(fileA, []byte("alpha old"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(fileB, []byte("bravo old"), 0o644); err != nil {
		t.Fatal(err)
	}

	drainA, ok := cfgA.runtimeState().textCredits.Reserve(textFileCreditBytes)
	if !ok {
		t.Fatal("failed to reserve full textCredits on cfgA")
	}

	// srvA text HTTP operations fail with 429 text_capacity_exhausted...
	if c, r := postJSONWithToken(t, srvA.URL, cfgA.token, "/read", map[string]any{"path": fileA, "text": true}); c != http.StatusTooManyRequests || r["errorCode"] != "text_capacity_exhausted" {
		t.Fatalf("srvA /read (text) under exhausted cfgA credits = %d (%v), want 429 text_capacity_exhausted", c, r)
	}
	if c, r := postJSONWithToken(t, srvA.URL, cfgA.token, "/write", map[string]any{"path": fileA, "content": "blocked"}); c != http.StatusTooManyRequests || r["errorCode"] != "text_capacity_exhausted" {
		t.Fatalf("srvA /write (utf8) under exhausted cfgA credits = %d (%v), want 429 text_capacity_exhausted", c, r)
	}
	if c, r := postJSONWithToken(t, srvA.URL, cfgA.token, "/edit", map[string]any{
		"path":  fileA,
		"edits": []map[string]string{{"oldText": "old", "newText": "new-longer-content"}},
	}); c != http.StatusTooManyRequests || r["errorCode"] != "text_capacity_exhausted" {
		t.Fatalf("srvA /edit under exhausted cfgA credits = %d (%v), want 429 text_capacity_exhausted", c, r)
	}

	// ...while srvB text HTTP operations succeed and defaultRuntimeState remains untouched!
	if c, r := postJSONWithToken(t, srvB.URL, cfgB.token, "/read", map[string]any{"path": fileB, "text": true}); c != http.StatusOK {
		t.Fatalf("srvB /read (text) = %d (%v), want 200", c, r)
	}
	if c, r := postJSONWithToken(t, srvB.URL, cfgB.token, "/edit", map[string]any{
		"path":  fileB,
		"edits": []map[string]string{{"oldText": "old", "newText": "updated"}},
	}); c != http.StatusOK {
		t.Fatalf("srvB /edit = %d (%v), want 200", c, r)
	}
	if c, r := postJSONWithToken(t, srvB.URL, cfgB.token, "/write", map[string]any{"path": fileB, "content": "bravo final"}); c != http.StatusOK {
		t.Fatalf("srvB /write = %d (%v), want 200", c, r)
	}
	if got := defaultRuntimeState.textCredits.Load(); got != 0 {
		t.Fatalf("defaultRuntimeState.textCredits leaked load = %d, want 0", got)
	}
	drainA()

	// 4. HTTP writeLocks isolation across /write, /edit, /fs/cp, /fs/mv, /fs/rm, and /transfer/upload/commit.
	cpTarget := filepath.Join(dirA, "copied.txt")
	mvTarget := filepath.Join(dirA, "moved.txt")
	allKeys := []string{
		writeLockKeyForOS(runtime.GOOS, fileA),
		writeLockKeyForOS(runtime.GOOS, cpTarget),
		writeLockKeyForOS(runtime.GOOS, mvTarget),
		writeLockKeyForOS(runtime.GOOS, uploadTarget),
	}
	// Hold locks in BOTH defaultRuntimeState and cfgB for all srvA target paths:
	// if any srvA HTTP route fell back to global defaultRuntimeState, it would deadlock here!
	var cleanups []func()
	for _, k := range allKeys {
		cleanups = append(cleanups, defaultRuntimeState.writeLocks.LockKey(k))
		cleanups = append(cleanups, cfgB.runtimeState().writeLocks.LockKey(k))
	}
	defer func() {
		for _, fn := range cleanups {
			fn()
		}
	}()

	if c, r := postJSONWithToken(t, srvA.URL, cfgA.token, "/write", map[string]any{"path": fileA, "content": "hello world"}); c != http.StatusOK {
		t.Fatalf("srvA /write blocked or failed: %d (%v)", c, r)
	}
	if c, r := postJSONWithToken(t, srvA.URL, cfgA.token, "/edit", map[string]any{
		"path":  fileA,
		"edits": []map[string]string{{"oldText": "world", "newText": "hecatos"}},
	}); c != http.StatusOK {
		t.Fatalf("srvA /edit blocked or failed: %d (%v)", c, r)
	}
	if c, r := postJSONWithToken(t, srvA.URL, cfgA.token, "/fs/cp", map[string]any{"src": fileA, "dst": cpTarget}); c != http.StatusOK {
		t.Fatalf("srvA /fs/cp blocked or failed: %d (%v)", c, r)
	}
	if c, r := postJSONWithToken(t, srvA.URL, cfgA.token, "/fs/mv", map[string]any{"src": cpTarget, "dst": mvTarget}); c != http.StatusOK {
		t.Fatalf("srvA /fs/mv blocked or failed: %d (%v)", c, r)
	}
	if c, r := postJSONWithToken(t, srvA.URL, cfgA.token, "/fs/rm", map[string]any{"path": mvTarget}); c != http.StatusOK {
		t.Fatalf("srvA /fs/rm blocked or failed: %d (%v)", c, r)
	}
	if c, r := postJSONWithToken(t, srvA.URL, cfgA.token, "/transfer/upload/commit", map[string]any{"uploadId": uploadID}); c != http.StatusOK {
		t.Fatalf("srvA /transfer/upload/commit blocked or failed: %d (%v)", c, r)
	}

	// Conversely, holding cfgA's own writeLock for fileA MUST block srvA's HTTP /write until unlocked.
	keyFileA := writeLockKeyForOS(runtime.GOOS, fileA)
	unlockCfgA := cfgA.runtimeState().writeLocks.LockKey(keyFileA)
	writeDone := make(chan int, 1)
	go func() {
		c, _ := postJSONWithToken(t, srvA.URL, cfgA.token, "/write", map[string]any{"path": fileA, "content": "serialized"})
		writeDone <- c
	}()

	select {
	case c := <-writeDone:
		unlockCfgA()
		t.Fatalf("srvA /write completed (%d) while cfgA.writeLocks held lock on %s", c, keyFileA)
	case <-time.After(60 * time.Millisecond):
	}
	unlockCfgA()
	select {
	case c := <-writeDone:
		if c != http.StatusOK {
			t.Fatalf("srvA /write after unlock = %d, want 200", c)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("srvA /write did not complete after cfgA writeLock was released")
	}
}
