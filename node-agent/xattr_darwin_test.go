//go:build darwin

package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestAtomicWritePreservesDarwinExtendedAttributes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "xattr.txt")
	if err := os.WriteFile(path, []byte("old"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := exec.Command("xattr", "-w", "com.example.nodeagent.test", "preserve-me", path).Run(); err != nil {
		t.Skipf("macOS xattr setup unavailable: %v", err)
	}
	before, err := captureXattrs(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(before.attrs) == 0 {
		t.Skip("filesystem did not expose extended attributes")
	}

	result, status := handleWrite(reqBody{Path: stringPtr(path), Content: stringPtr("new")})
	if status != 200 {
		t.Fatalf("write status = %d: %#v", status, result)
	}
	after, err := captureXattrs(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(before.attrs) != len(after.attrs) {
		t.Fatalf("xattr count changed: before=%d after=%d", len(before.attrs), len(after.attrs))
	}
	for name, want := range before.attrs {
		if !bytes.Equal(want, after.attrs[name]) {
			t.Fatalf("xattr %s changed", name)
		}
	}
}
