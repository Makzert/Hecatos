//go:build windows

package main

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestAtomicWritePreservesWindowsADS(t *testing.T) {
	path := filepath.Join(t.TempDir(), "ads.txt")
	if err := os.WriteFile(path, []byte("old"), 0o640); err != nil {
		t.Fatal(err)
	}
	streamPath := path + ":nodeagent:$DATA"
	if err := os.WriteFile(streamPath, []byte("preserve-me"), 0o600); err != nil {
		t.Skipf("NTFS ADS setup unavailable: %v", err)
	}

	before, err := captureXattrs(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(before.streams) != 1 {
		t.Fatalf("captured streams = %d, want 1: %#v", len(before.streams), before.streams)
	}

	result, status := handleWrite(reqBody{Path: stringPtr(path), Content: stringPtr("new")})
	if status != 200 {
		t.Fatalf("write status = %d: %#v", status, result)
	}
	after, err := captureXattrs(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(after.streams) != len(before.streams) {
		t.Fatalf("stream count changed: before=%d after=%d", len(before.streams), len(after.streams))
	}
	for name, want := range before.streams {
		if !bytes.Equal(want, after.streams[name]) {
			t.Fatalf("stream %s changed", name)
		}
	}
}

const testExtendedMetaStream = ":hecatos:$DATA"

func setTestExtendedMetadata(t *testing.T, path, val string) bool {
	t.Helper()
	if err := os.WriteFile(path+testExtendedMetaStream, []byte(val), 0o600); err != nil {
		return false
	}
	return true
}

func readTestExtendedMetadata(path string) (string, bool) {
	data, err := os.ReadFile(path + testExtendedMetaStream)
	if err != nil {
		return "", false
	}
	return string(data), true
}
