package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestHTTPRoutesPreserveAuthenticationAndMethods(t *testing.T) {
	server := handler(&config{token: "test-token"}, time.Now())
	paths := []string{
		"/health",
		"/media/ticket",
		"/update",
		"/exec",
		"/read",
		"/write",
		"/edit",
		"/list",
		"/session/create",
		"/session/state",
		"/session/close",
		"/session/list",
		"/bg/status",
		"/bg/read",
		"/bg/write",
		"/bg/kill",
		"/bg/list",
		"/result/status",
		"/result/read",
		"/job/cancel",
		"/job/status",
		"/fs/stat",
		"/uninstall",
		"/fs/rm",
		"/fs/mv",
		"/fs/cp",
		"/bg/start",
		"/session/exec",
		"/command/head",
		"/command/status",
		"/command/list",
		"/command/reconcile",
		"/transfer/upload/start",
		"/transfer/upload/commit",
		"/transfer/upload/abort",
		"/transfer/upload/part",
		"/transfer/upload/status",
		"/transfer/download/start",
		"/transfer/download/chunk",
		"/transfer/download/close",
	}
	for _, path := range paths {
		t.Run(path, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodPost, path, strings.NewReader("{}"))
			recorder := httptest.NewRecorder()
			server.ServeHTTP(recorder, request)
			if recorder.Code != http.StatusUnauthorized {
				t.Fatalf("unauthenticated %s: got %d, want 401", path, recorder.Code)
			}
			if recorder.Header().Get("Cache-Control") != "no-store" {
				t.Fatal("authentication response must not be cached")
			}
			request = httptest.NewRequest(http.MethodGet, path, nil)
			request.Header.Set("Authorization", "Bearer test-token")
			recorder = httptest.NewRecorder()
			server.ServeHTTP(recorder, request)
			expected := http.StatusMethodNotAllowed
			if path == "/health" {
				expected = http.StatusOK
			}
			if recorder.Code != expected {
				t.Fatalf("authenticated GET %s: got %d, want %d", path, recorder.Code, expected)
			}
		})
	}
}

func TestHTTPBodyValidationAfterSplit(t *testing.T) {
	server := handler(&config{token: "test-token"}, time.Now())
	cases := []struct {
		name string
		body string
	}{
		{name: "invalid JSON", body: "{"},
		{name: "body limit", body: "{\"path\":\"" + strings.Repeat("x", maxBody) + "\"}"},
	}
	for _, scenario := range cases {
		t.Run(scenario.name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodPost, "/read", strings.NewReader(scenario.body))
			request.Header.Set("Authorization", "Bearer test-token")
			recorder := httptest.NewRecorder()
			server.ServeHTTP(recorder, request)
			if recorder.Code != http.StatusBadRequest {
				t.Fatalf("got %d, want 400: %s", recorder.Code, recorder.Body.String())
			}
			if !strings.Contains(recorder.Body.String(), "invalid JSON body:") {
				t.Fatalf("unexpected error: %s", recorder.Body.String())
			}
		})
	}
}

func TestHTTPMediaStillRequiresSignedTicket(t *testing.T) {
	server := handler(&config{token: "test-token"}, time.Now())
	request := httptest.NewRequest(http.MethodGet, "/media", nil)
	request.Header.Set("Authorization", "Bearer test-token")
	recorder := httptest.NewRecorder()
	server.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusUnauthorized {
		t.Fatalf("media without ticket: got %d, want 401", recorder.Code)
	}
}

func TestHTTPExecConcurrencyLimitAndControlPlane(t *testing.T) {
	srv := httptest.NewServer(handlerWithExecLimit(&config{token: "test-token"}, time.Now(), 2))
	defer srv.Close()

	sleepCmd := "sleep 5"
	quickCmd := "echo ok"
	if runtime.GOOS == "windows" {
		sleepCmd = "ping -n 6 127.0.0.1 >nul"
		quickCmd = "echo ok"
	}

	doAuthReq := func(method, path, body string) (*http.Response, error) {
		req, err := http.NewRequest(method, srv.URL+path, strings.NewReader(body))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Authorization", "Bearer test-token")
		return http.DefaultClient.Do(req)
	}

	waitRunning := func(jobIDs []string) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			allRunning := true
			for _, id := range jobIDs {
				resp, err := doAuthReq(http.MethodPost, "/job/status", `{"jobId":"`+id+`"}`)
				if err != nil {
					t.Fatalf("probe /job/status %s failed: %v", id, err)
				}
				var payload map[string]any
				_ = json.NewDecoder(resp.Body).Decode(&payload)
				_ = resp.Body.Close()
				if resp.StatusCode != http.StatusOK || payload["status"] != "running" {
					allRunning = false
					break
				}
			}
			if allRunning {
				return
			}
			time.Sleep(15 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for jobs %v to reach running state", jobIDs)
	}

	startHolders := func(prefix string) ([]string, *sync.WaitGroup, []int, []error) {
		ids := []string{prefix + "-a-" + randHex(4), prefix + "-b-" + randHex(4)}
		codes := make([]int, len(ids))
		errs := make([]error, len(ids))
		var wg sync.WaitGroup
		for i, id := range ids {
			wg.Add(1)
			go func(idx int, jobID string) {
				defer wg.Done()
				resp, err := doAuthReq(http.MethodPost, "/exec", `{"command":"`+sleepCmd+`","jobId":"`+jobID+`","mutationLane":"detached"}`)
				if err != nil {
					errs[idx] = err
					return
				}
				codes[idx] = resp.StatusCode
				_ = resp.Body.Close()
			}(i, id)
		}
		return ids, &wg, codes, errs
	}

	// 1. Saturate both exec slots and observe via non-throttled /job/status (no race with /exec).
	jobIDs, wg, codes, errs := startHolders("sem-hold")
	waitRunning(jobIDs)

	// 2. A 3rd concurrent /exec must immediately receive 429 Too Many Requests.
	resp, err := doAuthReq(http.MethodPost, "/exec", `{"command":"`+quickCmd+`","mutationLane":"detached"}`)
	if err != nil {
		t.Fatalf("overflow /exec failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("overflow /exec got %d, want 429", resp.StatusCode)
	}

	// 3. Control plane endpoints must remain responsive while exec slots are full.
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/health", ""},
		{http.MethodPost, "/bg/list", "{}"},
		{http.MethodPost, "/job/status", `{"jobId":"` + jobIDs[0] + `"}`},
	} {
		ctrlResp, err := doAuthReq(tc.method, tc.path, tc.body)
		if err != nil {
			t.Fatalf("control plane %s %s failed under load: %v", tc.method, tc.path, err)
		}
		code := ctrlResp.StatusCode
		_ = ctrlResp.Body.Close()
		if code != http.StatusOK {
			t.Fatalf("control plane %s %s got %d, want 200", tc.method, tc.path, code)
		}
	}

	// 4. Cancel BOTH in-flight jobs via /job/cancel and wait for their HTTP responses.
	// Because /exec releases its semaphore slot before writing the HTTP response,
	// wg.Wait() establishes a happens-before edge that both permits are released.
	for _, id := range jobIDs {
		cancelResp, err := doAuthReq(http.MethodPost, "/job/cancel", `{"jobId":"`+id+`"}`)
		if err != nil {
			t.Fatalf("/job/cancel %s failed: %v", id, err)
		}
		code := cancelResp.StatusCode
		_ = cancelResp.Body.Close()
		if code != http.StatusOK {
			t.Fatalf("/job/cancel %s got %d, want 200", id, code)
		}
	}
	wg.Wait()
	for i := range jobIDs {
		if errs[i] != nil {
			t.Fatalf("holder %d failed: %v", i, errs[i])
		}
		if codes[i] != http.StatusOK {
			t.Fatalf("holder %d got status %d, want 200", i, codes[i])
		}
	}

	// 5. Verify BOTH permits were released by saturating both slots a second time.
	jobIDs2, wg2, codes2, errs2 := startHolders("sem-reuse")
	waitRunning(jobIDs2)
	for _, id := range jobIDs2 {
		cancelResp, err := doAuthReq(http.MethodPost, "/job/cancel", `{"jobId":"`+id+`"}`)
		if err != nil {
			t.Fatalf("/job/cancel %s failed: %v", id, err)
		}
		_ = cancelResp.Body.Close()
	}
	wg2.Wait()
	for i := range jobIDs2 {
		if errs2[i] != nil || codes2[i] != http.StatusOK {
			t.Fatalf("reuse holder %d failed: code=%d err=%v (semaphore permit leaked?)", i, codes2[i], errs2[i])
		}
	}
}
