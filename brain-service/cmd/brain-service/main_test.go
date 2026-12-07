package main

import (
	"bufio"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	bbolt "go.etcd.io/bbolt"
)

func buildTestBinary(t *testing.T) string {
	t.Helper()
	bin := filepath.Join(t.TempDir(), "brain-service")
	if runtime.GOOS == "windows" {
		bin += ".exe"
	}
	cmd := exec.Command("go", "build", "-o", bin, ".")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("go build failed: %v\n%s", err, out)
	}
	return bin
}

func writeSingleNodeConfig(t *testing.T, dataDir string) string {
	t.Helper()
	cfg := map[string]any{
		"clusterId":       "stdin-eof-test",
		"replicaId":       "local-1",
		"dataDir":         dataDir,
		"raftAddress":     "127.0.0.1:0",
		"httpAddress":     "127.0.0.1:0",
		"startupMode":     "bootstrap",
		"allowSingleNode": true,
		"peers": []map[string]any{
			{
				"id":          "local-1",
				"raftAddress": "127.0.0.1:0",
				"httpUrl":     "http://127.0.0.1:0",
			},
		},
	}
	raw, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(cfgPath, raw, 0600); err != nil {
		t.Fatal(err)
	}
	return cfgPath
}

func waitReadyLine(t *testing.T, cmd *exec.Cmd, readyCh <-chan string) string {
	t.Helper()
	select {
	case line, ok := <-readyCh:
		if !ok || line == "" {
			_ = cmd.Wait()
			t.Fatal("brain-service exited before printing ready line")
		}
		return line
	case <-time.After(5 * time.Second):
		_ = cmd.Process.Kill()
		<-readyCh
		_ = cmd.Wait()
		t.Fatal("timed out waiting for brain-service ready line")
		return ""
	}
}

func TestExitOnStdinEOFReleasesBoltLock(t *testing.T) {
	bin := buildTestBinary(t)
	dataDir := t.TempDir()
	cfgPath := writeSingleNodeConfig(t, dataDir)

	cmd := exec.Command(bin, "-config", cfgPath, "-exit-on-stdin-eof")
	cmd.Env = append(os.Environ(), "HECATOS_BRAIN_TOKEN=test-stdin-eof-token")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}

	readyCh := make(chan string, 1)
	go func() {
		scanner := bufio.NewScanner(stdout)
		if scanner.Scan() {
			readyCh <- scanner.Text()
		}
		close(readyCh)
	}()

	line := waitReadyLine(t, cmd, readyCh)
	var ready struct {
		HTTPURL     string `json:"httpUrl"`
		RaftAddress string `json:"raftAddress"`
	}
	if err := json.Unmarshal([]byte(line), &ready); err != nil || ready.HTTPURL == "" || ready.RaftAddress == "" {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		t.Fatalf("invalid ready line %q: %v", line, err)
	}

	waitCh := make(chan error, 1)
	go func() { waitCh <- cmd.Wait() }()
	waited := false
	defer func() {
		if !waited {
			_ = cmd.Process.Kill()
			<-waitCh
		}
	}()

	// Closing stdin simulates parent exit / SIGKILL on the pipe write end.
	if err := stdin.Close(); err != nil {
		t.Fatal(err)
	}

	select {
	case err := <-waitCh:
		waited = true
		if err != nil {
			t.Fatalf("expected exit 0 on stdin EOF, got: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("brain-service did not shut down within 5s after stdin EOF")
	}

	// Verify the bbolt exclusive file lock on raft.db was immediately released.
	db, err := bbolt.Open(filepath.Join(dataDir, "raft.db"), 0600, &bbolt.Options{Timeout: 200 * time.Millisecond})
	if err != nil {
		t.Fatalf("failed to open raft.db after stdin EOF shutdown (lock not released?): %v", err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
}

func TestDefaultDoesNotExitOnStdinEOF(t *testing.T) {
	bin := buildTestBinary(t)
	dataDir := t.TempDir()
	cfgPath := writeSingleNodeConfig(t, dataDir)

	cmd := exec.Command(bin, "-config", cfgPath)
	cmd.Env = append(os.Environ(), "HECATOS_BRAIN_TOKEN=test-default-stdin-token")
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}

	readyCh := make(chan string, 1)
	go func() {
		scanner := bufio.NewScanner(stdout)
		if scanner.Scan() {
			readyCh <- scanner.Text()
		}
		close(readyCh)
	}()

	_ = waitReadyLine(t, cmd, readyCh)

	waitCh := make(chan error, 1)
	go func() { waitCh <- cmd.Wait() }()
	waited := false
	defer func() {
		if !waited {
			_ = cmd.Process.Kill()
			<-waitCh
		}
	}()

	if err := stdin.Close(); err != nil {
		t.Fatal(err)
	}

	select {
	case err := <-waitCh:
		waited = true
		t.Fatalf("brain-service unexpectedly exited on stdin EOF without -exit-on-stdin-eof: %v", err)
	case <-time.After(300 * time.Millisecond):
		// Still running as expected; defer will kill and reap it.
	}
}
