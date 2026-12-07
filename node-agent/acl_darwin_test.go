//go:build darwin

package main

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"
	"testing"
)

func lsDarwinACLText(t *testing.T, path string) string {
	t.Helper()
	out, err := exec.Command("/bin/ls", "-lde", "--", path).CombinedOutput()
	if err != nil {
		t.Fatalf("ls -lde %s failed: %v (%s)", path, err, strings.TrimSpace(string(out)))
	}
	lines := strings.Split(strings.TrimRight(string(out), "\n"), "\n")
	if len(lines) <= 1 {
		return ""
	}
	return strings.Join(lines[1:], "\n")
}

func TestAtomicWritePreservesDarwinACL(t *testing.T) {
	missingPath := filepath.Join(t.TempDir(), "does-not-exist.txt")
	if _, err := captureACL(missingPath); !os.IsNotExist(err) || !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("captureACL on missing path: want os.IsNotExist/os.ErrNotExist, got %v", err)
	}

	path := filepath.Join(t.TempDir(), "acl.txt")
	if err := os.WriteFile(path, []byte("old"), 0o640); err != nil {
		t.Fatal(err)
	}
	cur, err := user.Current()
	if err != nil || cur.Username == "" {
		t.Skipf("cannot resolve current user for macOS ACL test: %v", err)
	}
	if err := exec.Command("chmod", "+a", "user:"+cur.Username+" allow read", path).Run(); err != nil {
		t.Skipf("macOS ACL setup unavailable: %v", err)
	}
	before, err := captureACL(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(before.data) == 0 {
		t.Skip("filesystem did not expose a macOS ACL")
	}
	beforeLS := lsDarwinACLText(t, path)
	if beforeLS == "" {
		t.Skip("ls -lde did not expose a macOS ACL")
	}

	result, status := handleWrite(reqBody{Path: stringPtr(path), Content: stringPtr("new")})
	if status != 200 {
		t.Fatalf("write status = %d: %#v", status, result)
	}
	after, err := captureACL(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(before.data, after.data) {
		t.Fatalf("ACL bytes changed: before=%x after=%x", before.data, after.data)
	}
	afterLS := lsDarwinACLText(t, path)
	if beforeLS != afterLS {
		t.Fatalf("ls -lde ACL changed:\nbefore:\n%s\nafter:\n%s", beforeLS, afterLS)
	}
}

func TestRootFDAtomicDarwinACLNoTOCTOU(t *testing.T) {
	cur, err := user.Current()
	if err != nil || cur.Username == "" {
		t.Skipf("cannot resolve current user for macOS ACL test: %v", err)
	}

	rootDir := t.TempDir()
	root, err := os.OpenRoot(rootDir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()

	// 1. Verify atomicWriteFileInRoot preserves ACLs under --root.
	rel := "target.txt"
	targetAbs := filepath.Join(rootDir, rel)
	if err := os.WriteFile(targetAbs, []byte("v1"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := exec.Command("chmod", "+a", "user:"+cur.Username+" allow read", targetAbs).Run(); err != nil {
		t.Skipf("macOS ACL setup unavailable: %v", err)
	}
	beforeRootSnap, err := captureACLInRoot(root, rel)
	if err != nil {
		t.Fatal(err)
	}
	if len(beforeRootSnap.data) == 0 {
		t.Skip("filesystem did not expose a macOS ACL")
	}
	beforeRootLS := lsDarwinACLText(t, targetAbs)

	if err := atomicWriteFileInRoot(root, rel, targetAbs, []byte("v2"), 0o640, ""); err != nil {
		t.Fatalf("atomicWriteFileInRoot failed: %v", err)
	}
	afterRootSnap, err := captureACLInRoot(root, rel)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(beforeRootSnap.data, afterRootSnap.data) {
		t.Fatalf("root write ACL bytes changed: before=%x after=%x", beforeRootSnap.data, afterRootSnap.data)
	}
	if afterRootLS := lsDarwinACLText(t, targetAbs); beforeRootLS != afterRootLS {
		t.Fatalf("root write ls -lde ACL changed:\nbefore:\n%s\nafter:\n%s", beforeRootLS, afterRootLS)
	}

	// 2. Prove zero TOCTOU on open FDs: unlink and replace both source and
	// destination paths while keeping their original file descriptors open.
	srcRel := "src-unlinked.txt"
	srcAbs := filepath.Join(rootDir, srcRel)
	if err := os.WriteFile(srcAbs, []byte("src"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := exec.Command("chmod", "+a", "user:"+cur.Username+" allow read,append", srcAbs).Run(); err != nil {
		t.Fatalf("chmod +a on src failed: %v", err)
	}
	srcFD, err := root.Open(srcRel)
	if err != nil {
		t.Fatal(err)
	}
	defer srcFD.Close()
	// Unlink and replace the path with a completely different file having no ACL.
	if err := os.Remove(srcAbs); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(srcAbs, []byte("replacement-no-acl"), 0o640); err != nil {
		t.Fatal(err)
	}

	capturedFromUnlinkedFD, err := captureACLFDInRoot(srcFD)
	if err != nil {
		t.Fatalf("captureACLFDInRoot on unlinked FD failed: %v", err)
	}
	if len(capturedFromUnlinkedFD.data) == 0 {
		t.Fatalf("expected non-empty ACL snapshot from unlinked original FD")
	}

	dstRel := "dst-unlinked.txt"
	dstAbs := filepath.Join(rootDir, dstRel)
	dstFD, err := root.OpenFile(dstRel, os.O_CREATE|os.O_RDWR|os.O_TRUNC, 0o640)
	if err != nil {
		t.Fatal(err)
	}
	defer dstFD.Close()
	// Unlink and replace dstAbs with a different file before applying ACL to dstFD.
	if err := os.Remove(dstAbs); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dstAbs, []byte("decoy"), 0o640); err != nil {
		t.Fatal(err)
	}

	if err := applyACLFDInRoot(dstFD, capturedFromUnlinkedFD); err != nil {
		t.Fatalf("applyACLFDInRoot on unlinked FD failed: %v", err)
	}
	appliedOnUnlinkedFD, err := captureACLFDInRoot(dstFD)
	if err != nil {
		t.Fatalf("re-capture on unlinked dstFD failed: %v", err)
	}
	if !bytes.Equal(capturedFromUnlinkedFD.data, appliedOnUnlinkedFD.data) {
		t.Fatalf("unlinked dstFD ACL mismatch: want=%x got=%x", capturedFromUnlinkedFD.data, appliedOnUnlinkedFD.data)
	}
	// Verify the decoy file at dstAbs was NOT modified.
	decoySnap, err := captureACL(dstAbs)
	if err != nil {
		t.Fatalf("captureACL on decoy failed: %v", err)
	}
	if len(decoySnap.data) != 0 {
		t.Fatalf("decoy file unexpectedly received ACL: %x", decoySnap.data)
	}

	// 3. Verify directory FD ACL capture & apply works on O_RDONLY directory FDs.
	srcDirRel := "src-dir"
	dstDirRel := "dst-dir"
	srcDirAbs := filepath.Join(rootDir, srcDirRel)
	dstDirAbs := filepath.Join(rootDir, dstDirRel)
	if err := os.Mkdir(srcDirAbs, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(dstDirAbs, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := exec.Command("chmod", "+a", "user:"+cur.Username+" allow list,search", srcDirAbs).Run(); err != nil {
		t.Fatalf("chmod +a on src-dir failed: %v", err)
	}
	srcDirFD, err := root.Open(srcDirRel)
	if err != nil {
		t.Fatal(err)
	}
	defer srcDirFD.Close()
	dirACL, err := captureACLFDInRoot(srcDirFD)
	if err != nil {
		t.Fatalf("captureACLFDInRoot on directory FD failed: %v", err)
	}
	if len(dirACL.data) == 0 {
		t.Fatalf("expected non-empty directory ACL snapshot")
	}
	dstDirFD, err := root.Open(dstDirRel)
	if err != nil {
		t.Fatal(err)
	}
	defer dstDirFD.Close()
	if err := applyACLFDInRoot(dstDirFD, dirACL); err != nil {
		t.Fatalf("applyACLFDInRoot on directory FD failed: %v", err)
	}
	dstDirACL, err := captureACLFDInRoot(dstDirFD)
	if err != nil {
		t.Fatalf("re-capture directory ACL failed: %v", err)
	}
	if !bytes.Equal(dirACL.data, dstDirACL.data) {
		t.Fatalf("directory ACL mismatch: want=%x got=%x", dirACL.data, dstDirACL.data)
	}
	if srcLS, dstLS := lsDarwinACLText(t, srcDirAbs), lsDarwinACLText(t, dstDirAbs); srcLS != dstLS {
		t.Fatalf("directory ls -lde ACL mismatch:\nsrc:\n%s\ndst:\n%s", srcLS, dstLS)
	}
}
