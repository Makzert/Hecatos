package main

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func buildNodeAgentBinary(t *testing.T) string {
	t.Helper()
	name := "node-agent-test"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	bin := filepath.Join(t.TempDir(), name)
	cmd := exec.Command("go", "build", "-o", bin, ".")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("go build node-agent failed: %v\n%s", err, string(out))
	}
	return bin
}

type runningAgent struct {
	cmd     *exec.Cmd
	baseURL string
	port    int
	stderr  *bytes.Buffer
	mu      sync.Mutex
	exited  chan error
}

var listenPortRE = regexp.MustCompile(`listening on http://127\.0\.0\.1:(\d+)`)

func startNodeAgentSubprocess(t *testing.T, bin, stateDir, token string, extraArgs ...string) *runningAgent {
	t.Helper()
	args := []string{
		"--host", "127.0.0.1",
		"--port", "0",
		"--token", token,
		"--state-dir", stateDir,
	}
	args = append(args, extraArgs...)
	cmd := exec.Command(bin, args...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatalf("stdout pipe: %v", err)
	}
	var stderrBuf bytes.Buffer
	cmd.Stderr = &stderrBuf

	if err := cmd.Start(); err != nil {
		t.Fatalf("start node-agent: %v", err)
	}

	portCh := make(chan int, 1)
	go func() {
		sc := bufio.NewScanner(stdout)
		for sc.Scan() {
			line := sc.Text()
			if m := listenPortRE.FindStringSubmatch(line); len(m) == 2 {
				if p, err := strconv.Atoi(m[1]); err == nil && p > 0 {
					select {
					case portCh <- p:
					default:
					}
				}
			}
		}
	}()

	exited := make(chan error, 1)
	go func() {
		exited <- cmd.Wait()
	}()

	var port int
	select {
	case port = <-portCh:
	case err := <-exited:
		t.Fatalf("node-agent exited before listening: %v\nstderr:\n%s", err, stderrBuf.String())
	case <-time.After(15 * time.Second):
		_ = cmd.Process.Kill()
		t.Fatalf("timed out waiting for node-agent listening port\nstderr:\n%s", stderrBuf.String())
	}

	if port <= 0 {
		_ = cmd.Process.Kill()
		t.Fatalf("node-agent reported non-positive port %d for --port 0", port)
	}

	baseURL := fmt.Sprintf("http://127.0.0.1:%d", port)
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		req, _ := http.NewRequest(http.MethodGet, baseURL+"/health", nil)
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := http.DefaultClient.Do(req)
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return &runningAgent{
					cmd:     cmd,
					baseURL: baseURL,
					port:    port,
					stderr:  &stderrBuf,
					exited:  exited,
				}
			}
		}
		time.Sleep(25 * time.Millisecond)
	}
	_ = cmd.Process.Kill()
	t.Fatalf("node-agent at %s never became healthy\nstderr:\n%s", baseURL, stderrBuf.String())
	return nil
}

func (a *runningAgent) killNow(t *testing.T) {
	t.Helper()
	if err := a.cmd.Process.Kill(); err != nil && !errors.Is(err, os.ErrProcessDone) {
		t.Fatalf("kill node-agent: %v", err)
	}
	select {
	case <-a.exited:
	case <-time.After(10 * time.Second):
		t.Fatal("timed out waiting for killed node-agent process to exit")
	}
}

func doAgentPost(t *testing.T, baseURL, token, path string, body any) (int, map[string]any) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal %s: %v", path, err)
	}
	req, err := http.NewRequest(http.MethodPost, baseURL+path, bytes.NewReader(raw))
	if err != nil {
		t.Fatalf("new request %s: %v", path, err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST %s failed: %v", path, err)
	}
	defer resp.Body.Close()
	respBytes, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read response %s: %v", path, err)
	}
	var out map[string]any
	if err := json.Unmarshal(respBytes, &out); err != nil {
		t.Fatalf("unmarshal %s (%d): %v body=%q", path, resp.StatusCode, err, string(respBytes))
	}
	return resp.StatusCode, out
}

func TestSubprocessCrashRecoveryAndReconciliation(t *testing.T) {
	bin := buildNodeAgentBinary(t)
	stateDir := t.TempDir()
	workDir := t.TempDir()
	token := "crash-recovery-token-" + randHex(8)

	agent1 := startNodeAgentSubprocess(t, bin, stateDir, token)
	killed := false
	t.Cleanup(func() {
		if !killed {
			_ = agent1.cmd.Process.Kill()
			<-agent1.exited
		}
	})

	// 1. Start a long-running /bg/start command that prints a marker and stays alive.
	bgCmd := "echo crash-marker-stdout; sleep 60"
	if runtime.GOOS == "windows" {
		bgCmd = "echo crash-marker-stdout & ping -n 60 127.0.0.1 >nul"
	}
	code, bgStart := doAgentPost(t, agent1.baseURL, token, "/bg/start", map[string]any{
		"command":    bgCmd,
		"streamId":   "stream-bg-crash",
		"commandId":  "cmd-bg-crash-1",
		"commandSeq": 1,
	})
	if code != http.StatusOK {
		t.Fatalf("/bg/start status=%d body=%#v", code, bgStart)
	}
	if pidFloat, ok := bgStart["osPid"].(float64); ok && pidFloat > 0 {
		pid := int(pidFloat)
		t.Cleanup(func() {
			if p, err := os.FindProcess(pid); err == nil {
				_ = p.Kill()
			}
		})
	}

	// Wait until the stdout chunk has been durably persisted in SQLite before crashing.
	var bgResultID string
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		stCode, stBody := doAgentPost(t, agent1.baseURL, token, "/command/status", map[string]any{
			"commandId": "cmd-bg-crash-1",
		})
		if stCode == http.StatusOK {
			if ref, ok := stBody["resultRef"].(map[string]any); ok {
				if id, ok := ref["id"].(string); ok && id != "" {
					bgResultID = id
					rCode, rBody := doAgentPost(t, agent1.baseURL, token, "/result/read", map[string]any{
						"resultId": id,
						"section":  "stdout",
						"offset":   0,
						"limit":    1024,
					})
					if rCode == http.StatusOK {
						if data, _ := rBody["data"].(string); strings.Contains(data, "crash-marker-stdout") {
							break
						}
					}
				}
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	if bgResultID == "" {
		t.Fatal("background command resultRef was never created before crash")
	}

	// 2. Start a /transfer/upload/start + /transfer/upload/part (leave uncommitted).
	uploadPath := filepath.Join(workDir, "partial-upload.bin")
	uploadStartReq := map[string]any{
		"path":       uploadPath,
		"totalBytes": 64,
		"streamId":   "stream-upload-crash",
		"commandId":  "cmd-upload-crash-1",
		"commandSeq": 1,
	}
	code, upStart := doAgentPost(t, agent1.baseURL, token, "/transfer/upload/start", uploadStartReq)
	if code != http.StatusOK {
		t.Fatalf("/transfer/upload/start status=%d body=%#v", code, upStart)
	}
	uploadID, _ := upStart["uploadId"].(string)
	if uploadID == "" {
		t.Fatalf("missing uploadId: %#v", upStart)
	}

	partData := []byte("partial-chunk-before-kill")
	code, upPart := doAgentPost(t, agent1.baseURL, token, "/transfer/upload/part", map[string]any{
		"uploadId": uploadID,
		"offset":   0,
		"data":     base64.StdEncoding.EncodeToString(partData),
	})
	if code != http.StatusOK {
		t.Fatalf("/transfer/upload/part status=%d body=%#v", code, upPart)
	}

	// 3. Abruptly kill the node-agent subprocess (cross-platform Process.Kill).
	agent1.killNow(t)
	killed = true

	// 4. Restart a fresh node-agent subprocess on the same stateDir.
	agent2 := startNodeAgentSubprocess(t, bin, stateDir, token)
	t.Cleanup(func() {
		_ = agent2.cmd.Process.Kill()
		<-agent2.exited
	})

	// 5. Assert /command/head reports both streams blocked by status="unknown".
	for _, tc := range []struct {
		streamID  string
		commandID string
	}{
		{"stream-bg-crash", "cmd-bg-crash-1"},
		{"stream-upload-crash", "cmd-upload-crash-1"},
	} {
		code, head := doAgentPost(t, agent2.baseURL, token, "/command/head", map[string]any{
			"streamId": tc.streamID,
		})
		if code != http.StatusOK {
			t.Fatalf("/command/head %s status=%d body=%#v", tc.streamID, code, head)
		}
		blocked, ok := head["blockedBy"].(map[string]any)
		if !ok {
			t.Fatalf("/command/head %s missing blockedBy: %#v", tc.streamID, head)
		}
		if blocked["status"] != "unknown" || blocked["commandId"] != tc.commandID {
			t.Fatalf("/command/head %s blockedBy=%#v, want unknown/%s", tc.streamID, blocked, tc.commandID)
		}
	}

	// 6. Assert /result/status is incomplete & captureComplete=false, and /result/read returns persisted chunks.
	code, resStatus := doAgentPost(t, agent2.baseURL, token, "/result/status", map[string]any{
		"resultId": bgResultID,
	})
	if code != http.StatusOK || resStatus["state"] != "incomplete" || resStatus["captureComplete"] != false {
		t.Fatalf("/result/status status=%d body=%#v, want 200 incomplete captureComplete=false", code, resStatus)
	}

	code, resRead := doAgentPost(t, agent2.baseURL, token, "/result/read", map[string]any{
		"resultId": bgResultID,
		"section":  "stdout",
		"offset":   0,
		"limit":    1024,
	})
	if code != http.StatusOK {
		t.Fatalf("/result/read status=%d body=%#v", code, resRead)
	}
	if data, _ := resRead["data"].(string); !strings.Contains(data, "crash-marker-stdout") {
		t.Fatalf("/result/read data=%q, want substring crash-marker-stdout", data)
	}

	// 7. Assert /transfer/upload/status returns 404 and duplicate /transfer/upload/start returns 409.
	code, upStatus := doAgentPost(t, agent2.baseURL, token, "/transfer/upload/status", map[string]any{
		"uploadId": uploadID,
	})
	if code != http.StatusNotFound {
		t.Fatalf("/transfer/upload/status after crash got %d, want 404: %#v", code, upStatus)
	}

	code, dupStart := doAgentPost(t, agent2.baseURL, token, "/transfer/upload/start", uploadStartReq)
	if code != http.StatusConflict {
		t.Fatalf("duplicate /transfer/upload/start after crash got %d, want 409: %#v", code, dupStart)
	}

	// 8. Assert /command/reconcile rejects "succeeded" and "unknown", accepts expectedStatus="unknown" + reconcileStatus="canceled".
	for _, badStatus := range []string{"succeeded", "unknown"} {
		code, rec := doAgentPost(t, agent2.baseURL, token, "/command/reconcile", map[string]any{
			"commandId":       "cmd-bg-crash-1",
			"expectedStatus":  "unknown",
			"reconcileStatus": badStatus,
			"reason":          "invalid reconcile attempt",
		})
		if code != http.StatusConflict {
			t.Fatalf("/command/reconcile with %q got %d, want 409: %#v", badStatus, code, rec)
		}
	}

	for _, cmdID := range []string{"cmd-bg-crash-1", "cmd-upload-crash-1"} {
		code, rec := doAgentPost(t, agent2.baseURL, token, "/command/reconcile", map[string]any{
			"commandId":       cmdID,
			"expectedStatus":  "unknown",
			"reconcileStatus": "canceled",
			"reason":          "operator reconciled after process kill",
		})
		if code != http.StatusOK || rec["status"] != "canceled" {
			t.Fatalf("/command/reconcile %s status=%d body=%#v", cmdID, code, rec)
		}
	}

	// 9. After reconciliation, new commandId + next commandSeq execute and commit cleanly.
	code, execRes := doAgentPost(t, agent2.baseURL, token, "/exec", map[string]any{
		"command":    "echo recovered-ok",
		"streamId":   "stream-bg-crash",
		"commandId":  "cmd-bg-after-2",
		"commandSeq": 2,
	})
	if code != http.StatusOK || !strings.Contains(fmt.Sprint(execRes["stdout"]), "recovered-ok") {
		t.Fatalf("post-reconcile /exec status=%d body=%#v", code, execRes)
	}

	finalPath := filepath.Join(workDir, "recovered-upload.txt")
	finalData := []byte("clean-after")
	code, up2Start := doAgentPost(t, agent2.baseURL, token, "/transfer/upload/start", map[string]any{
		"path":       finalPath,
		"totalBytes": len(finalData),
		"streamId":   "stream-upload-crash",
		"commandId":  "cmd-upload-after-2",
		"commandSeq": 2,
	})
	if code != http.StatusOK {
		t.Fatalf("post-reconcile /transfer/upload/start status=%d body=%#v", code, up2Start)
	}
	up2ID := up2Start["uploadId"].(string)
	code, up2Part := doAgentPost(t, agent2.baseURL, token, "/transfer/upload/part", map[string]any{
		"uploadId": up2ID,
		"offset":   0,
		"data":     base64.StdEncoding.EncodeToString(finalData),
	})
	if code != http.StatusOK {
		t.Fatalf("post-reconcile /transfer/upload/part status=%d body=%#v", code, up2Part)
	}
	code, up2Commit := doAgentPost(t, agent2.baseURL, token, "/transfer/upload/commit", map[string]any{
		"uploadId": up2ID,
	})
	if code != http.StatusOK {
		t.Fatalf("post-reconcile /transfer/upload/commit status=%d body=%#v", code, up2Commit)
	}
	gotBytes, err := os.ReadFile(finalPath)
	if err != nil || string(gotBytes) != string(finalData) {
		t.Fatalf("recovered upload file=%q err=%v, want %q", string(gotBytes), err, string(finalData))
	}
}

func TestEmptyTokenFileFailsStartupWithExitCode2(t *testing.T) {
	bin := buildNodeAgentBinary(t)
	tokenFile := filepath.Join(t.TempDir(), "empty.token")
	if err := os.WriteFile(tokenFile, []byte("   \n\t  "), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bin, "--host", "127.0.0.1", "--port", "0", "--state-dir", t.TempDir(), "--token-file", tokenFile)
	out, err := cmd.CombinedOutput()
	if err == nil {
		t.Fatalf("expected startup failure on empty --token-file, got exit 0:\n%s", string(out))
	}
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) || exitErr.ExitCode() != 2 {
		t.Fatalf("exit err=%v (code=%d), want exit code 2\noutput:\n%s", err, exitErr.ExitCode(), string(out))
	}
}
