//go:build !windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestInstallUpdateCleansTempStageOnFailure(t *testing.T) {
	dir := t.TempDir()
	fakeExe := filepath.Join(dir, "node-agent")
	if err := os.WriteFile(fakeExe, []byte("old-binary"), 0o755); err != nil {
		t.Fatal(err)
	}
	updateMu.Lock()
	prev := updatedExecutable
	updatedExecutable = fakeExe
	updateMu.Unlock()
	t.Cleanup(func() {
		updateMu.Lock()
		updatedExecutable = prev
		updateMu.Unlock()
	})

	// Missing tmpPath must fail and leave zero .node-agent.stage-* files behind.
	if err := installUpdate(filepath.Join(dir, "does-not-exist")); err == nil {
		t.Fatal("expected installUpdate to fail on missing tmpPath")
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".node-agent.stage-") {
			t.Fatalf("leaked stage temp file: %s", entry.Name())
		}
	}

	// Valid tmpPath atomically replaces fakeExe, creates .bak, removes tmpPath, and leaves zero stage files.
	tmp := filepath.Join(dir, "new.bin")
	if err := os.WriteFile(tmp, []byte("new-binary"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := installUpdate(tmp); err != nil {
		t.Fatalf("installUpdate valid failed: %v", err)
	}
	got, err := os.ReadFile(fakeExe)
	if err != nil || string(got) != "new-binary" {
		t.Fatalf("updated binary = %q (err=%v), want new-binary", string(got), err)
	}
	bak, err := os.ReadFile(fakeExe + ".bak")
	if err != nil || string(bak) != "old-binary" {
		t.Fatalf("backup binary = %q (err=%v), want old-binary", string(bak), err)
	}
	if _, err := os.Stat(tmp); !os.IsNotExist(err) {
		t.Fatalf("expected tmpPath to be removed after installUpdate")
	}
	entries, _ = os.ReadDir(dir)
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".node-agent.stage-") {
			t.Fatalf("leaked stage temp file after success: %s", entry.Name())
		}
	}
}

func TestStageAndInstallUpdatePreservesSelfAndRejectsSymlinkUnix(t *testing.T) {
	dir := t.TempDir()
	fakeExe := filepath.Join(dir, "node-agent")
	payload := []byte("self-replacement-content")
	if err := os.WriteFile(fakeExe, payload, 0o755); err != nil {
		t.Fatal(err)
	}
	updateMu.Lock()
	prev := updatedExecutable
	updatedExecutable = fakeExe
	updateMu.Unlock()
	t.Cleanup(func() {
		updateMu.Lock()
		updatedExecutable = prev
		updateMu.Unlock()
	})

	// Passing fakeExe itself as origPath must replace fakeExe cleanly and MUST NOT delete fakeExe!
	if status, err := stageAndInstallUpdate(fakeExe, sha256Text(string(payload))); err != nil || status != 200 {
		t.Fatalf("stageAndInstallUpdate(self) = (%d, %v), want (200, nil)", status, err)
	}
	if got, err := os.ReadFile(fakeExe); err != nil || string(got) != string(payload) {
		t.Fatalf("fakeExe missing or corrupted when origPath == self: err=%v got=%q", err, string(got))
	}

	// Symlink source must be rejected with 403 without creating staging files.
	symSrc := filepath.Join(dir, "update-link")
	if err := os.Symlink(fakeExe, symSrc); err != nil {
		t.Fatal(err)
	}
	if status, err := stageAndInstallUpdate(symSrc, sha256Text(string(payload))); status != 403 || err == nil {
		t.Fatalf("stageAndInstallUpdate(symlink) = (%d, %v), want (403, err)", status, err)
	}
}

func TestIsUnsupportedDirSyncErrorUnix(t *testing.T) {
	for _, err := range []error{
		os.ErrInvalid,
		syscall.EINVAL,
		syscall.ENOTSUP,
		syscall.EOPNOTSUPP,
		syscall.EROFS,
		fmt.Errorf("wrapped: %w", syscall.EINVAL),
		&os.PathError{Op: "sync", Path: "/tmp", Err: syscall.ENOTSUP},
	} {
		if !isUnsupportedDirSyncError(err) {
			t.Fatalf("isUnsupportedDirSyncError(%v) = false, want true", err)
		}
	}
	for _, err := range []error{
		nil,
		syscall.EIO,
		syscall.EACCES,
		fmt.Errorf("wrapped: %w", syscall.EIO),
	} {
		if isUnsupportedDirSyncError(err) {
			t.Fatalf("isUnsupportedDirSyncError(%v) = true, want false", err)
		}
	}
}

func createOptionalTestFIFO(path string) {
	_ = syscall.Mkfifo(path, 0o600)
}
