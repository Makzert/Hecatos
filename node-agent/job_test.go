package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"time"
)

func testSleepCommand() string {
	if runtime.GOOS == "windows" {
		return "ping -n 6 127.0.0.1 >nul"
	}
	return "sleep 5"
}

func cleanupTestJobEntries(t *testing.T, jobIDs []string, commandIDs []string) {
	t.Helper()
	t.Cleanup(func() {
		jobMu.Lock()
		for _, id := range jobIDs {
			delete(jobs, id)
		}
		for _, cid := range commandIDs {
			delete(jobsCI, cid)
		}
		jobMu.Unlock()
	})
}

func TestJobIdCollisionReturns409AndKeepsFirstCancellable(t *testing.T) {
	jobID := "collision-job-" + randHex(4)
	cmdID1 := "collision-cmd-1-" + randHex(4)
	cmdID2 := "collision-cmd-2-" + randHex(4)
	cleanupTestJobEntries(t, []string{jobID}, []string{cmdID1, cmdID2})

	srv := httptest.NewServer(handler(&config{token: "secret"}, time.Now()))
	defer srv.Close()

	post := func(path string, body map[string]any) (int, map[string]any) {
		var buf bytes.Buffer
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("encode %s: %v", path, err)
		}
		req, err := http.NewRequest(http.MethodPost, srv.URL+path, &buf)
		if err != nil {
			t.Fatalf("new request %s: %v", path, err)
		}
		req.Header.Set("Authorization", "Bearer secret")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("do %s: %v", path, err)
		}
		defer resp.Body.Close()
		var out map[string]any
		_ = json.NewDecoder(resp.Body).Decode(&out)
		return resp.StatusCode, out
	}

	type execOutcome struct {
		status int
		body   map[string]any
	}
	firstDone := make(chan execOutcome, 1)
	go func() {
		st, body := post("/exec", map[string]any{
			"command":      testSleepCommand(),
			"jobId":        jobID,
			"commandId":    cmdID1,
			"mutationLane": "detached",
		})
		firstDone <- execOutcome{status: st, body: body}
	}()

	// Wait until the first job reaches running state.
	deadline := time.Now().Add(5 * time.Second)
	running := false
	for time.Now().Before(deadline) {
		st, body := post("/job/status", map[string]any{"jobId": jobID})
		if st == http.StatusOK && body["status"] == "running" {
			running = true
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !running {
		t.Fatalf("first job %s never reached running state", jobID)
	}

	// Duplicate /exec with the same in-flight jobId must fail with 409 Conflict.
	dupCode, dupBody := post("/exec", map[string]any{
		"command":      "echo duplicate",
		"jobId":        jobID,
		"commandId":    cmdID2,
		"mutationLane": "detached",
	})
	if dupCode != http.StatusConflict {
		t.Fatalf("duplicate /exec status = %d, want 409; body=%#v", dupCode, dupBody)
	}
	if msg, _ := dupBody["error"].(string); !strings.Contains(msg, "jobId is already in flight") {
		t.Fatalf("duplicate /exec error = %q, want jobId is already in flight", msg)
	}

	// Duplicate /session/exec with the same in-flight jobId must also fail with 409.
	scCode, scBody := post("/session/create", map[string]any{})
	if scCode != http.StatusOK {
		t.Fatalf("/session/create status = %d: %#v", scCode, scBody)
	}
	sessID, _ := scBody["sessionId"].(string)
	defer post("/session/close", map[string]any{"sessionId": sessID})

	dupSessCode, dupSessBody := post("/session/exec", map[string]any{
		"sessionId":    sessID,
		"command":      "echo duplicate-sess",
		"jobId":        jobID,
		"mutationLane": "detached",
	})
	if dupSessCode != http.StatusConflict {
		t.Fatalf("duplicate /session/exec status = %d, want 409; body=%#v", dupSessCode, dupSessBody)
	}
	if msg, _ := dupSessBody["error"].(string); !strings.Contains(msg, "jobId is already in flight") {
		t.Fatalf("duplicate /session/exec error = %q, want jobId is already in flight", msg)
	}

	// The first job must still be intact and cancellable by jobId.
	cancelCode, cancelBody := post("/job/cancel", map[string]any{"jobId": jobID})
	if cancelCode != http.StatusOK || cancelBody["canceled"] != true {
		t.Fatalf("/job/cancel status=%d body=%#v", cancelCode, cancelBody)
	}
	outcome := <-firstDone
	if outcome.status != http.StatusOK || outcome.body["reason"] != reasonCanceled {
		t.Fatalf("first job outcome = (%d, %#v), want 200 canceled", outcome.status, outcome.body)
	}

	// After completion, reusing the same jobId is permitted again.
	reusedCode, reusedBody := post("/exec", map[string]any{
		"command":      "echo ok",
		"jobId":        jobID,
		"mutationLane": "detached",
	})
	if reusedCode != http.StatusOK || reusedBody["reason"] != reasonCompleted {
		t.Fatalf("reused jobId after finish = (%d, %#v), want 200 completed", reusedCode, reusedBody)
	}
}

func TestJobReservationReleasedOnPreSpawnFailure(t *testing.T) {
	jobID1 := "prespawn-bin-" + randHex(4)
	jobID2 := "prespawn-cap-" + randHex(4)
	cmdID2 := "prespawn-cmd-" + randHex(4)
	cleanupTestJobEntries(t, []string{jobID1, jobID2}, []string{cmdID2})

	// 1. Pre-spawn failure inside runCommand (non-existent argv binary).
	res, status := handleExec(reqBody{
		Program: stringPtr("/nonexistent-hecatos-binary-" + randHex(6)),
		JobId:   stringPtr(jobID1),
	}, &config{}, context.Background())
	if status != http.StatusOK || res.Reason != reasonError || res.Error == "" {
		t.Fatalf("expected runCommand pre-spawn error, got status=%d res=%+v", status, res)
	}
	if !tryReserveJob(jobID1, "") {
		t.Fatalf("jobId %q reservation leaked after runCommand pre-spawn failure", jobID1)
	}
	releaseJobReservation(jobID1)

	// 2. Pre-spawn failure in handleExec (spec.capture.err != nil).
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatalf("openCommandJournal: %v", err)
	}
	_ = j.close() // force capture() DB error
	res, status = handleExec(reqBody{
		Command:   stringPtr("echo unreachable"),
		JobId:     stringPtr(jobID2),
		CommandId: stringPtr(cmdID2),
	}, &config{journal: j}, context.Background())
	if status != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 on broken journal capture, got status=%d res=%+v", status, res)
	}
	if !tryReserveJob(jobID2, cmdID2) {
		t.Fatalf("jobId %q reservation leaked after capture error", jobID2)
	}
	releaseJobReservation(jobID2)
}

func TestPreAttachCancelPropagatesOnRegisterJob(t *testing.T) {
	jobID := "preattach-cancel-" + randHex(4)
	cmdID := "preattach-cmd-" + randHex(4)
	cleanupTestJobEntries(t, []string{jobID}, []string{cmdID})

	if !tryReserveJob(jobID, cmdID) {
		t.Fatalf("tryReserveJob(%q) failed", jobID)
	}
	if _, ok := cancelJob(jobID, ""); !ok {
		t.Fatalf("cancelJob(%q) returned false on reserved entry", jobID)
	}

	cmd := buildCmd(commandSpec{mode: "shell", program: testSleepCommand()})
	defer abandonManagedCommandPreparation(cmd)
	if err := startManagedCommand(cmd); err != nil {
		t.Fatalf("startManagedCommand: %v", err)
	}
	tree, err := newProcessTree(cmd)
	if err != nil {
		_ = cmd.Process.Kill()
		_ = waitManagedCommand(cmd)
		t.Fatalf("newProcessTree: %v", err)
	}
	defer tree.close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	registerJob(jobID, cmdID, tree, cancel, nil)

	if ctx.Err() != context.Canceled {
		t.Fatalf("ctx.Err() = %v after registerJob on pre-canceled reservation, want context.Canceled", ctx.Err())
	}

	waitDone := make(chan error, 1)
	go func() { waitDone <- waitManagedCommand(cmd) }()
	select {
	case <-waitDone:
	case <-time.After(3 * time.Second):
		tree.kill()
		<-waitDone
		t.Fatalf("pre-attach cancel did not kill child process tree promptly")
	}
	finishJob(jobID)
}
