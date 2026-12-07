package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestRegisterConcurrentConfigTransactions(t *testing.T) {
	a := newTestApp(t)
	invites := make([]string, 10)
	for i := 0; i < 10; i++ {
		invites[i] = fmt.Sprintf("CLAM-CONC-%d", i)
	}
	expiredInvite := "CLAM-EXPIRED"
	raceInvite := "CLAM-RACE"
	reregInvite := "CLAM-REREG"
	rawSeed := map[string]any{
		"nodes": []map[string]any{
			{"name": "linux-node", "url": "http://127.0.0.1:1", "token": "node-secret", "approval": false},
		},
		"bootstrap": map[string]any{
			"invites": append(append([]string{}, invites...), expiredInvite, raceInvite, reregInvite),
			"inviteExpiries": map[string]int64{
				expiredInvite: time.Now().Add(-time.Minute).UnixMilli(),
				raceInvite:    time.Now().Add(time.Hour).UnixMilli(),
			},
			"welcomeFile": "keep",
		},
	}
	seedBytes, err := json.Marshal(rawSeed)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(a.nodesFile, seedBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	handler := a.handler()
	var wg sync.WaitGroup
	codes := make(chan int, 10)
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			inv := invites[i]
			body := fmt.Sprintf(`{"invite":%q,"name":"node-%d","token":"t","url":"http://127.0.0.1:1"}`, inv, i)
			res := doRequestFrom(t, handler, http.MethodPost, "/register", "127.0.0.1:12345", map[string]string{"X-Onboard-Invite": inv}, body)
			codes <- res.Code
		}(i)
	}
	wg.Wait()
	close(codes)
	for code := range codes {
		if code != 200 {
			t.Fatalf("concurrent registration returned %d, want 200", code)
		}
	}
	nf, err := a.load()
	if err != nil {
		t.Fatal(err)
	}
	if len(nf.Nodes) != 11 {
		t.Fatalf("len(nf.Nodes) = %d, want 11", len(nf.Nodes))
	}
	for _, n := range nf.Nodes {
		if strings.HasPrefix(n.Name, "node-") && !n.Approval {
			t.Fatalf("new node %q defaulted to approval=false, want true", n.Name)
		}
	}

	// Same-token re-registration of an existing node preserves its existing approval (false).
	reregBody := fmt.Sprintf(`{"invite":%q,"name":"linux-node","token":"node-secret","url":"http://127.0.0.1:2"}`, reregInvite)
	if res := doRequestFrom(t, handler, http.MethodPost, "/register", "127.0.0.1:12345", map[string]string{"X-Onboard-Invite": reregInvite}, reregBody); res.Code != http.StatusOK {
		t.Fatalf("same-token re-registration status = %d, want 200 (%s)", res.Code, res.Body.String())
	}
	nf, err = a.load()
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range nf.Nodes {
		if n.Name == "linux-node" && n.Approval {
			t.Fatalf("same-token re-registration flipped existing approval=false to true")
		}
	}

	// Reusing a consumed invite must be rejected with 403.
	dupBody := fmt.Sprintf(`{"invite":%q,"name":"node-dup","token":"t","url":"http://127.0.0.1:1"}`, invites[0])
	if res := doRequestFrom(t, handler, http.MethodPost, "/register", "127.0.0.1:12345", map[string]string{"X-Onboard-Invite": invites[0]}, dupBody); res.Code != http.StatusForbidden {
		t.Fatalf("consumed invite reuse status = %d, want 403 (%s)", res.Code, res.Body.String())
	}

	// Concurrent duplicate registrations competing for one invite: exactly one 200 and one 403.
	var raceWG sync.WaitGroup
	raceCodes := make(chan int, 2)
	for i := 0; i < 2; i++ {
		raceWG.Add(1)
		go func(i int) {
			defer raceWG.Done()
			body := fmt.Sprintf(`{"invite":%q,"name":"race-%d","token":"t","url":"http://127.0.0.1:1"}`, raceInvite, i)
			res := doRequestFrom(t, handler, http.MethodPost, "/register", "127.0.0.1:12345", map[string]string{"X-Onboard-Invite": raceInvite}, body)
			raceCodes <- res.Code
		}(i)
	}
	raceWG.Wait()
	close(raceCodes)
	okCount, forbiddenCount := 0, 0
	for code := range raceCodes {
		switch code {
		case http.StatusOK:
			okCount++
		case http.StatusForbidden:
			forbiddenCount++
		default:
			t.Fatalf("unexpected concurrent duplicate invite status %d", code)
		}
	}
	if okCount != 1 || forbiddenCount != 1 {
		t.Fatalf("concurrent duplicate invite outcomes: 200=%d 403=%d, want 1 and 1", okCount, forbiddenCount)
	}

	// Expired invite must return 403 across all onboarding endpoints.
	for _, tc := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/i/" + expiredInvite, ""},
		{http.MethodGet, "/binary/node-agent-linux-amd64", ""},
		{http.MethodGet, "/welcome", ""},
		{http.MethodPost, "/register", fmt.Sprintf(`{"invite":%q,"name":"exp-node","token":"t","url":"http://127.0.0.1:1"}`, expiredInvite)},
	} {
		res := doRequestFrom(t, handler, tc.method, tc.path, "127.0.0.1:12345", map[string]string{"X-Onboard-Invite": expiredInvite}, tc.body)
		if res.Code != http.StatusForbidden {
			t.Fatalf("expired invite %s %s status = %d, want 403 (%s)", tc.method, tc.path, res.Code, res.Body.String())
		}
	}

	// Verify consumed raceInvite was deleted from both invites and inviteExpiries while unknown bootstrap keys survived.
	rawBytes, err := os.ReadFile(a.nodesFile)
	if err != nil {
		t.Fatal(err)
	}
	var rawDoc map[string]any
	if err := json.Unmarshal(rawBytes, &rawDoc); err != nil {
		t.Fatal(err)
	}
	bootMap := rawDoc["bootstrap"].(map[string]any)
	if bootMap["welcomeFile"] != "keep" {
		t.Fatalf("bootstrap.welcomeFile was lost: %#v", bootMap)
	}
	if expiries, ok := bootMap["inviteExpiries"].(map[string]any); ok {
		if _, stillPresent := expiries[raceInvite]; stillPresent {
			t.Fatalf("consumed %s still present in bootstrap.inviteExpiries: %#v", raceInvite, expiries)
		}
	}
}

func TestNodesConfigOSLockReleasesAfterOwnerSIGKILL(t *testing.T) {
	a := newTestApp(t)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	child := exec.Command(self, "-test.run=^TestNodesConfigOSLockChild$")
	child.Env = append(os.Environ(), "HECATOS_CONFIG_LOCK_CHILD="+a.nodesFile)
	stdout, err := child.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	child.Stderr = os.Stderr
	if err := child.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = child.Process.Kill(); _ = child.Wait() }()
	ready := make(chan bool, 1)
	go func() { scanner := bufio.NewScanner(stdout); ready <- scanner.Scan() && scanner.Text() == "LOCKED" }()
	select {
	case ok := <-ready:
		if !ok {
			t.Fatal("lock helper did not acquire OS lock")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("lock helper startup timeout")
	}
	canonical, err := filepath.EvalSymlinks(a.nodesFile)
	if err != nil {
		t.Fatal(err)
	}
	probeState := newOSLockProbeState()
	if unlock, busy, err := tryAcquireOSLock(nodesConfigLockScope, canonical, canonical, probeState); err != nil {
		t.Fatalf("unexpected lock probe error: %v", err)
	} else if !busy {
		unlock()
		t.Fatal("second owner acquired the same OS lock while holder was alive")
	}
	if err := child.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	_ = child.Wait()
	unlock, err := a.lockConfig()
	if err != nil {
		t.Fatalf("owner death left an abandoned lock: %v", err)
	}
	nf, err := a.load()
	if err != nil {
		unlock()
		t.Fatal(err)
	}
	nf.Nodes = append(nf.Nodes, nodeConfig{Name: "after-owner-death"})
	if err := a.save(nf); err != nil {
		unlock()
		t.Fatal(err)
	}
	unlock()
	if _, err := os.Stat(a.nodesFile + ".lock"); !os.IsNotExist(err) {
		t.Fatal("OS lock created a persistent legacy directory tombstone")
	}
	if runtime.GOOS == "darwin" {
		entries, err := os.ReadDir(filepath.Dir(canonical))
		if err != nil {
			t.Fatal(err)
		}
		for _, entry := range entries {
			name := entry.Name()
			if strings.HasSuffix(name, ".lock.v3") || strings.Contains(name, ".reap.") || strings.HasPrefix(name, ".ul-") {
				t.Fatalf("unexpected leftover lock artifact after release: %s", name)
			}
		}
	}
}

func TestNodesConfigOSLockNormalizationGolden(t *testing.T) {
	if got := osLockDigestHex(nodesConfigLockScope, "/tmp/nodes.json", "linux"); got != "fcfd7684069c41d3eb05e44a8a4f79aa" {
		t.Fatalf("linux digest mismatch: %s", got)
	}
	if got := osLockDigestHex(nodesConfigLockScope, "/Users/İpek/Σ/nodes.json", "darwin"); got != "0cadd3e96ae83bf2e7c4c26f9b379f63" {
		t.Fatalf("darwin cross-language ASCII normalization differs: %s", got)
	}
	if got := osLockDigestHex(nodesConfigLockScope, `C:\Users\Admin\nodes.json`, "windows"); got != "4efe33d2bfb1bb6392dc894f7bb75e20" {
		t.Fatalf("windows digest mismatch: %s", got)
	}
	if osLockDigestHex(nodesConfigLockScope, `C:\User\Nodes.JSON`, "windows") != osLockDigestHex(nodesConfigLockScope, "c:/user/nodes.json", "windows") {
		t.Fatal("windows path normalization should be ASCII case-insensitive and slash-normalized")
	}
	if osLockDigestHex(nodesConfigLockScope, "/User/Nodes.JSON", "darwin") != osLockDigestHex(nodesConfigLockScope, "/user/nodes.json", "darwin") {
		t.Fatal("darwin path normalization should be ASCII case-insensitive")
	}
	if osLockDigestHex(nodesConfigLockScope, "/User/Nodes.JSON", "linux") == osLockDigestHex(nodesConfigLockScope, "/user/nodes.json", "linux") {
		t.Fatal("linux path normalization must remain case-sensitive")
	}
	if got := linuxAbstractLockAddr(nodesConfigLockScope, "/tmp/nodes.json"); got != "\x00hecatos-lock-v3-fcfd7684069c41d3eb05e44a8a4f79aa" {
		t.Fatalf("unexpected linux abstract addr: %q", got)
	}
	if got := windowsPipeLockName(nodesConfigLockScope, `C:\Users\Admin\nodes.json`); got != `\\.\pipe\hecatos-lock-v3-4efe33d2bfb1bb6392dc894f7bb75e20` {
		t.Fatalf("unexpected windows pipe name: %q", got)
	}
}

func TestNodesConfigOSLockChild(t *testing.T) {
	path := os.Getenv("HECATOS_CONFIG_LOCK_CHILD")
	if path == "" {
		t.Skip("subprocess helper")
	}
	a := &app{nodesFile: path}
	unlock, err := a.lockConfig()
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	fmt.Fprintln(os.Stdout, "LOCKED")
	<-time.After(time.Minute)
}

func TestNodesConfigOSLockChildWrite(t *testing.T) {
	path := os.Getenv("HECATOS_CONFIG_LOCK_CHILD_WRITE")
	if path == "" {
		t.Skip("subprocess helper")
	}
	nodeName := os.Getenv("HECATOS_CONFIG_LOCK_NODE_NAME")
	if nodeName == "" {
		nodeName = "go-after-node-kill"
	}
	a := &app{nodesFile: path}
	unlock, err := a.lockConfig()
	if err != nil {
		t.Fatal(err)
	}
	defer unlock()
	nf, err := a.load()
	if err != nil {
		t.Fatal(err)
	}
	nf.Nodes = append(nf.Nodes, nodeConfig{Name: nodeName, URL: "http://127.0.0.1", Token: "t"})
	if err := a.save(nf); err != nil {
		t.Fatal(err)
	}
	fmt.Fprintln(os.Stdout, "WRITTEN")
}

func TestConfigTransactionReloadsAfterSharedLock(t *testing.T) {
	a := newTestApp(t)
	if err := os.Mkdir(a.nodesFile+".lock", 0700); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		unlock, err := a.lockConfig()
		if err != nil {
			done <- err
			return
		}
		defer unlock()
		nf, err := a.load()
		if err != nil {
			done <- err
			return
		}
		nf.Nodes = append(nf.Nodes, nodeConfig{Name: "registered"})
		done <- a.save(nf)
	}()
	time.Sleep(50 * time.Millisecond)
	raw := map[string]any{"nodes": []any{}, "bootstrap": map[string]any{"invites": []string{"new"}, "welcomeFile": "keep"}, "extension": "keep"}
	data, _ := json.Marshal(raw)
	if err := os.WriteFile(a.nodesFile, data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(a.nodesFile + ".lock"); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(a.nodesFile)
	if err != nil {
		t.Fatal(err)
	}
	var result map[string]any
	if err := json.Unmarshal(data, &result); err != nil {
		t.Fatal(err)
	}
	if result["extension"] != "keep" || result["bootstrap"].(map[string]any)["welcomeFile"] != "keep" {
		t.Fatal(result)
	}
}
