package main

import (
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"syscall"
	"testing"
	"time"
)

func TestFsRmAndWritePathLockConcurrency(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "concurrent.txt")

	const workers = 6
	const iters = 30
	var wg sync.WaitGroup
	for g := 0; g < workers; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < iters; i++ {
				if (id+i)%2 == 0 {
					content := fmt.Sprintf("worker-%d-iter-%d", id, i)
					p := target
					_, status := handleWriteWithConfig(nil, reqBody{Path: &p, Content: &content})
					if status != http.StatusOK {
						t.Errorf("write failed: status=%d", status)
						return
					}
				} else {
					p := target
					_, status := handleFsRmWithConfig(nil, reqBody{Path: &p})
					if status != http.StatusOK && status != http.StatusNotFound {
						t.Errorf("rm failed with unexpected status=%d", status)
						return
					}
				}
			}
		}(g)
	}
	wg.Wait()

	// Ensure writeLocks refcount map has zero leaks for target.
	key := writeLockKeyForOS(runtime.GOOS, target)
	if defaultRuntimeState.writeLocks.HasLock(key) {
		t.Fatalf("writeLocks leaked entry for %q", key)
	}
}

func TestFsMvOpposingDirectionNoDeadlock(t *testing.T) {
	dir := t.TempDir()
	pathA := filepath.Join(dir, "alpha.txt")
	pathB := filepath.Join(dir, "Beta.txt")
	if err := os.WriteFile(pathA, []byte("payload"), 0o644); err != nil {
		t.Fatal(err)
	}

	done := make(chan struct{})
	go func() {
		defer close(done)
		// 1. Same-key case-insensitive lockTwoWritePaths must not self-deadlock.
		unlockSame := lockTwoWritePaths(filepath.Join(dir, "Same.txt"), filepath.Join(dir, "same.txt"))
		unlockSame()

		// 2. Concurrent opposing mv A->B and mv B->A must never ABBA-deadlock.
		var wg sync.WaitGroup
		const iters = 40
		wg.Add(2)
		go func() {
			defer wg.Done()
			for i := 0; i < iters; i++ {
				src, dst := pathA, pathB
				_, status := handleFsMvWithConfig(nil, reqBody{Src: &src, Dst: &dst})
				if status != http.StatusOK && status != http.StatusNotFound {
					t.Errorf("mv A->B unexpected status=%d", status)
					return
				}
			}
		}()
		go func() {
			defer wg.Done()
			for i := 0; i < iters; i++ {
				src, dst := pathB, pathA
				_, status := handleFsMvWithConfig(nil, reqBody{Src: &src, Dst: &dst})
				if status != http.StatusOK && status != http.StatusNotFound {
					t.Errorf("mv B->A unexpected status=%d", status)
					return
				}
			}
		}()
		wg.Wait()
	}()

	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("opposing mv A->B / B->A deadlocked")
	}
}

func TestFsMvCrossDeviceEXDEVNoSelfDeadlock(t *testing.T) {
	dir := t.TempDir()
	exdevRename := func(_, _ string) error {
		return &os.LinkError{Op: "rename", Err: syscall.EXDEV}
	}

	runWithDeadline := func(name string, fn func()) {
		t.Helper()
		done := make(chan struct{})
		go func() {
			defer close(done)
			fn()
		}()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatalf("%s deadlocked under EXDEV fallback", name)
		}
	}

	// 1. Regular file EXDEV move (calls copyFile -> lockWritePath(dst) internally).
	runWithDeadline("file-exdev", func() {
		src := filepath.Join(dir, "file-src.txt")
		dst := filepath.Join(dir, "file-dst.txt")
		if err := os.WriteFile(src, []byte("cross-device-file"), 0o644); err != nil {
			t.Fatal(err)
		}
		res, status := handleFsMvWithOpsAndConfig(nil, reqBody{Src: &src, Dst: &dst}, exdevRename, os.Remove, os.RemoveAll)
		if status != http.StatusOK {
			t.Fatalf("file EXDEV move failed: status=%d res=%+v", status, res)
		}
		got, err := os.ReadFile(dst)
		if err != nil || string(got) != "cross-device-file" {
			t.Fatalf("dst content=%q err=%v", string(got), err)
		}
		if _, err := os.Stat(src); !os.IsNotExist(err) {
			t.Fatalf("expected src removed after EXDEV move, err=%v", err)
		}
	})

	// 2. Directory EXDEV move (calls copyDirWithConfig -> copyFile -> lockWritePath internally).
	runWithDeadline("dir-exdev", func() {
		srcDir := filepath.Join(dir, "dir-src")
		dstDir := filepath.Join(dir, "dir-dst")
		if err := os.MkdirAll(srcDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(srcDir, "nested.txt"), []byte("nested-data"), 0o644); err != nil {
			t.Fatal(err)
		}
		res, status := handleFsMvWithOpsAndConfig(nil, reqBody{Src: &srcDir, Dst: &dstDir}, exdevRename, os.Remove, os.RemoveAll)
		if status != http.StatusOK {
			t.Fatalf("dir EXDEV move failed: status=%d res=%+v", status, res)
		}
		got, err := os.ReadFile(filepath.Join(dstDir, "nested.txt"))
		if err != nil || string(got) != "nested-data" {
			t.Fatalf("nested dst content=%q err=%v", string(got), err)
		}
		if _, err := os.Stat(srcDir); !os.IsNotExist(err) {
			t.Fatalf("expected srcDir removed after EXDEV move, err=%v", err)
		}
	})

	// 3. Symlink EXDEV move (Unix).
	if runtime.GOOS != "windows" {
		runWithDeadline("symlink-exdev", func() {
			linkTarget := filepath.Join(dir, "link-target.txt")
			if err := os.WriteFile(linkTarget, []byte("target"), 0o644); err != nil {
				t.Fatal(err)
			}
			srcLink := filepath.Join(dir, "link-src")
			dstLink := filepath.Join(dir, "link-dst")
			if err := os.Symlink(linkTarget, srcLink); err != nil {
				t.Fatal(err)
			}
			res, status := handleFsMvWithOpsAndConfig(nil, reqBody{Src: &srcLink, Dst: &dstLink}, exdevRename, os.Remove, os.RemoveAll)
			if status != http.StatusOK {
				t.Fatalf("symlink EXDEV move failed: status=%d res=%+v", status, res)
			}
			gotTarget, err := os.Readlink(dstLink)
			if err != nil || gotTarget != linkTarget {
				t.Fatalf("dstLink target=%q want=%q err=%v", gotTarget, linkTarget, err)
			}
			if _, err := os.Lstat(srcLink); !os.IsNotExist(err) {
				t.Fatalf("expected srcLink removed after EXDEV move, err=%v", err)
			}
		})
	}
}

func TestCrossDeviceMoveReportsSourceCleanupFailure(t *testing.T) {
	for _, directory := range []bool{false, true} {
		t.Run(map[bool]string{false: "file", true: "directory"}[directory], func(t *testing.T) {
			dir := t.TempDir()
			src := filepath.Join(dir, "src")
			dst := filepath.Join(dir, "dst")
			sourceFile := src
			targetFile := dst
			if directory {
				if err := os.Mkdir(src, 0700); err != nil {
					t.Fatal(err)
				}
				sourceFile = filepath.Join(src, "file")
				targetFile = filepath.Join(dst, "file")
			}
			if err := os.WriteFile(sourceFile, []byte("content"), 0600); err != nil {
				t.Fatal(err)
			}
			failRemove := func(string) error { return errors.New("injected source cleanup failure") }
			res, code := handleFsMvWithOps(reqBody{Src: &src, Dst: &dst}, func(string, string) error { return syscall.EXDEV }, failRemove, failRemove)
			if code != 500 || res["moved"] != false || res["copied"] != true || res["errorCode"] != "move_source_cleanup_failed" {
				t.Fatal(code, res)
			}
			for _, file := range []string{sourceFile, targetFile} {
				data, err := os.ReadFile(file)
				if err != nil || string(data) != "content" {
					t.Fatal(file, err)
				}
			}
		})
	}
}
