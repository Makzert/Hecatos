//go:build darwin

package main

import (
	"encoding/json"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestDarwinProbeSockSelectionAndValidation(t *testing.T) {
	shortDir := "/private/tmp/hecatos-short"
	gotShort := selectProbeSockPath(shortDir, "deadbeef")
	if gotShort != "/private/tmp/hecatos-short/.ul-deadbeef.sock" {
		t.Fatalf("unexpected short probe sock path: %s", gotShort)
	}

	longDir := "/private/tmp/" + strings.Repeat("a", 95)
	gotLong := selectProbeSockPath(longDir, "deadbeef")
	if gotLong != "/tmp/.ul-deadbeef.sock" {
		t.Fatalf("expected /tmp fallback for long dir, got %s", gotLong)
	}

	if !isAllowedProbeSock(gotShort, shortDir) {
		t.Fatal("short dir probe sock must be allowed")
	}
	if !isAllowedProbeSock("/tmp/.ul-deadbeef.sock", longDir) {
		t.Fatal("/tmp probe sock must be allowed")
	}
	if !isAllowedProbeSock("/private/tmp/.ul-deadbeef.sock", longDir) {
		t.Fatal("/private/tmp probe sock must be allowed")
	}

	rejected := []string{
		"/etc/passwd",
		"/var/run/docker.sock",
		filepath.Join(shortDir, "evil.sock"),
		filepath.Join(shortDir, ".ul-DEADBEEF.sock"),
		filepath.Join(shortDir, ".ul-deadbee.sock"),
		shortDir + "/../.ul-deadbeef.sock",
		"/tmp/.ul-deadbeef.sock/extra",
		"",
	}
	for _, bad := range rejected {
		if isAllowedProbeSock(bad, shortDir) {
			t.Fatalf("expected probe sock path %q to be rejected", bad)
		}
	}
}

func TestDarwinRecursiveDeadReaperRecovery(t *testing.T) {
	dir := t.TempDir()
	canonicalDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(canonicalDir, "nodes.json")
	lockFile := darwinLockFilePath(target)

	deadHolderID := "11111111111111111111111111111111"
	deadReaperID := "22222222222222222222222222222222"

	// Create stale Unix socket files with random 8-hex names so parallel/repeated runs never collide.
	h1, err := randomHex(4)
	if err != nil {
		t.Fatal(err)
	}
	h2, err := randomHex(4)
	if err != nil {
		t.Fatal(err)
	}
	deadHolderSock := selectProbeSockPath(canonicalDir, h1)
	deadReaperSock := selectProbeSockPath(canonicalDir, h2)
	t.Cleanup(func() {
		_ = os.Remove(deadHolderSock)
		_ = os.Remove(deadReaperSock)
	})
	ln1, err := net.Listen("unix", deadHolderSock)
	if err != nil {
		t.Fatal(err)
	}
	ln1.(*net.UnixListener).SetUnlinkOnClose(false)
	_ = ln1.Close()

	ln2, err := net.Listen("unix", deadReaperSock)
	if err != nil {
		t.Fatal(err)
	}
	ln2.(*net.UnixListener).SetUnlinkOnClose(false)
	_ = ln2.Close()

	// Write dead lock file with live PID (self) so it must probe socket -> ECONNREFUSED -> dead!
	holderPayload, _ := json.Marshal(darwinLockRecord{ID: deadHolderID, PID: os.Getpid(), Sock: deadHolderSock})
	if err := os.WriteFile(lockFile, holderPayload, 0o600); err != nil {
		t.Fatal(err)
	}
	// Write dead reaper file for deadHolderID also with live PID -> must recursively probe & reap!
	reapPath := target + ".reap." + deadHolderID
	reaperPayload, _ := json.Marshal(darwinLockRecord{ID: deadReaperID, PID: os.Getpid(), Sock: deadReaperSock})
	if err := os.WriteFile(reapPath, reaperPayload, 0o600); err != nil {
		t.Fatal(err)
	}

	probeState := newOSLockProbeState()
	unlock, busy, err := tryAcquireOSLock(nodesConfigLockScope, target, target, probeState)
	if err != nil {
		t.Fatalf("expected recursive reap to succeed, got error: %v", err)
	}
	if busy {
		t.Fatal("expected recursive reap + immediate acquire, got busy")
	}
	unlock()

	for _, p := range []string{lockFile, reapPath, deadHolderSock, deadReaperSock} {
		if _, err := os.Lstat(p); !os.IsNotExist(err) {
			t.Fatalf("expected %s to be cleaned up, lstat err=%v", p, err)
		}
	}
}

func TestDarwinProbeConnectsAtMostOncePerLockID(t *testing.T) {
	dir := t.TempDir()
	canonicalDir, err := filepath.EvalSymlinks(dir)
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(canonicalDir, "nodes.json")
	lockFile := darwinLockFilePath(target)
	h, err := randomHex(4)
	if err != nil {
		t.Fatal(err)
	}
	sockPath := selectProbeSockPath(canonicalDir, h)

	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = ln.Close()
		_ = os.Remove(sockPath)
	}()

	var connects atomic.Int32
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			connects.Add(1)
			_ = conn.Close()
		}
	}()

	payload, _ := json.Marshal(darwinLockRecord{
		ID:   "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		PID:  os.Getpid(),
		Sock: sockPath,
	})
	if err := os.WriteFile(lockFile, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	defer os.Remove(lockFile)

	state := newOSLockProbeState()
	for i := 0; i < 200; i++ {
		status, _, err := inspectDarwinLock(lockFile, canonicalDir, state)
		if err != nil {
			t.Fatalf("tick %d: %v", i, err)
		}
		if status != darwinLockAlive {
			t.Fatalf("tick %d: expected alive, got %v", i, status)
		}
	}
	if got := connects.Load(); got != 1 {
		t.Fatalf("expected exactly 1 socket connect across 200 ticks, got %d", got)
	}

	// Verify case-insensitive APFS matching in isAllowedProbeSock (e.g. /Users vs /users)
	if !isAllowedProbeSock("/Users/Admin/.pi/agent/.ul-1234abcd.sock", "/users/admin/.pi/agent") {
		t.Fatalf("expected case-insensitive APFS directory match to be allowed")
	}
	if isAllowedProbeSock("/Users/Admin/.pi/other/.ul-1234abcd.sock", "/users/admin/.pi/agent") {
		t.Fatalf("expected different directory to remain rejected")
	}
	for _, forged := range []string{
		`\tmp/.ul-deadbeef.sock`,
		`\private\tmp/.ul-deadbeef.sock`,
		`/Users/Admin/a\b/.ul-deadbeef.sock`,
	} {
		if isAllowedProbeSock(forged, "/Users/Admin/a/b") {
			t.Fatalf("forged backslash/relative probe sock %q must be rejected", forged)
		}
	}
}
