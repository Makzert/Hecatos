package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"testing"
)

func int64Ptr(value int64) *int64 { return &value }

func TestTransferUploadAcceptsOutOfOrderAndDuplicateParts(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "target.bin")
	content := []byte("abcdefgh")
	sum := sha256.Sum256(content)
	start, status := handleTransferUploadStart(reqBody{
		Path:       stringPtr(path),
		TotalBytes: int64Ptr(int64(len(content))),
		Sha256:     stringPtr(hex.EncodeToString(sum[:])),
	})
	if status != 200 {
		t.Fatalf("start status = %d: %#v", status, start)
	}
	id, ok := start["uploadId"].(string)
	if !ok || id == "" {
		t.Fatalf("upload id = %#v", start["uploadId"])
	}

	part := func(offset int64, data []byte) map[string]any {
		encoded := base64.StdEncoding.EncodeToString(data)
		result, status := handleTransferUploadPart(reqBody{
			UploadId: stringPtr(id),
			Offset:   int64Ptr(offset),
			Data:     stringPtr(encoded),
		})
		if status != 200 {
			t.Fatalf("part at %d status = %d: %#v", offset, status, result)
		}
		return result
	}

	part(4, content[4:])
	part(0, content[:4])
	duplicate := part(0, content[:4])
	if duplicate["duplicate"] != true {
		t.Fatalf("duplicate part response = %#v", duplicate)
	}

	state, status := handleTransferUploadStatus(reqBody{UploadId: stringPtr(id)})
	if status != 200 || state["receivedTotal"] != int64(len(content)) {
		t.Fatalf("status = %d: %#v", status, state)
	}
	committed, status := handleTransferUploadCommit(reqBody{UploadId: stringPtr(id)})
	if status != 200 {
		t.Fatalf("commit status = %d: %#v", status, committed)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(content) {
		t.Fatalf("content = %q, want %q", got, content)
	}
}

func TestFsStatCanReturnSha256(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "hash.txt")
	if err := os.WriteFile(path, []byte("hash me"), 0o644); err != nil {
		t.Fatal(err)
	}
	result, status := handleFsStat(reqBody{Path: stringPtr(path), Hash: boolPtr(true)})
	if status != 200 {
		t.Fatalf("stat status = %d: %#v", status, result)
	}
	if result["sha256"] != sha256Text("hash me") {
		t.Fatalf("sha256 = %#v", result["sha256"])
	}
}

func boolPtr(value bool) *bool { return &value }

func TestTransferDownloadSupportsRandomAccess(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "source.bin")
	content := []byte("0123456789")
	if err := os.WriteFile(path, content, 0o644); err != nil {
		t.Fatal(err)
	}
	start, status := handleTransferDownloadStart(reqBody{Path: stringPtr(path)})
	if status != 200 {
		t.Fatalf("start status = %d: %#v", status, start)
	}
	id := start["downloadId"].(string)
	chunk, status := handleTransferDownloadChunk(reqBody{DownloadId: stringPtr(id), Offset: int64Ptr(5), Size: int64Ptr(3)})
	if status != 200 {
		t.Fatalf("chunk status = %d: %#v", status, chunk)
	}
	got, err := base64.StdEncoding.DecodeString(chunk["data"].(string))
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "567" || chunk["last"] != false {
		t.Fatalf("chunk = %#v / %q", chunk, got)
	}
	if _, status := handleTransferDownloadClose(reqBody{DownloadId: stringPtr(id)}); status != 200 {
		t.Fatalf("close status = %d", status)
	}
}

func TestTransferDownloadHashesOpenedFDAndSurvivesPathSwap(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "swap.bin")
	orig := []byte("original-file-bytes-12345")
	if err := os.WriteFile(path, orig, 0o644); err != nil {
		t.Fatal(err)
	}
	start, status := handleTransferDownloadStart(reqBody{Path: stringPtr(path)})
	if status != http.StatusOK {
		t.Fatalf("start status = %d: %#v", status, start)
	}
	wantSum := sha256.Sum256(orig)
	if start["sha256"] != hex.EncodeToString(wantSum[:]) {
		t.Fatalf("sha256 = %v, want %s", start["sha256"], hex.EncodeToString(wantSum[:]))
	}
	id := start["downloadId"].(string)
	defer handleTransferDownloadClose(reqBody{DownloadId: stringPtr(id)})
	// On POSIX, atomically swapping the path to a new inode must not affect the already-opened FD.
	if runtime.GOOS != "windows" {
		tmp := filepath.Join(dir, "swap.new")
		if err := os.WriteFile(tmp, []byte("mutated-content"), 0o644); err != nil {
			t.Fatal(err)
		}
		if err := os.Rename(tmp, path); err != nil {
			t.Fatal(err)
		}
	}
	chunk, status := handleTransferDownloadChunk(reqBody{DownloadId: stringPtr(id), Offset: int64Ptr(0), Size: int64Ptr(int64(len(orig)))})
	if status != http.StatusOK {
		t.Fatalf("chunk status = %d: %#v", status, chunk)
	}
	got, err := base64.StdEncoding.DecodeString(chunk["data"].(string))
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != string(orig) {
		t.Fatalf("downloaded bytes = %q, want %q", got, orig)
	}
}

func TestMergeTransferRangeOrderedCoalescingAndIncrementalMetadataBudget(t *testing.T) {
	var ranges []transferRange
	var added int64
	var dup bool
	var err error
	if ranges, added, dup, err = mergeTransferRange(ranges, 20, 30); err != nil || added != 10 || dup {
		t.Fatalf("insert 20..30 = %+v %d %v %v", ranges, added, dup, err)
	}
	if ranges, added, dup, err = mergeTransferRange(ranges, 0, 10); err != nil || added != 10 || dup {
		t.Fatalf("insert 0..10 = %+v %d %v %v", ranges, added, dup, err)
	}
	if ranges, added, dup, err = mergeTransferRange(ranges, 10, 20); err != nil || added != 10 || dup {
		t.Fatalf("coalesce 10..20 = %+v %d %v %v", ranges, added, dup, err)
	}
	if len(ranges) != 1 || ranges[0].Start != 0 || ranges[0].End != 30 {
		t.Fatalf("coalesced ranges = %+v, want [{0 30}]", ranges)
	}
	if ranges, _, _, err = mergeTransferRange(ranges, 40, 50); err != nil {
		t.Fatalf("insert 40..50 err = %v", err)
	}
	if _, _, _, err = mergeTransferRange(ranges, 35, 42); err == nil {
		t.Fatal("expected partial overlap 35..42 to be rejected")
	}
	if _, _, dup, err = mergeTransferRange(ranges, 40, 50); err != nil || !dup {
		t.Fatalf("expected duplicate 40..50, got dup=%v err=%v", dup, err)
	}
	if transferMaxRanges != 8192 {
		t.Fatalf("transferMaxRanges = %d, want 8192", transferMaxRanges)
	}

	// Incremental metadata budget: tracks growth, refuses overflow, and credits shrink on coalesce.
	before := defaultRuntimeState.transferMeta.Load()
	var lease atomic.Int64
	defer releaseTransferMetadata(&lease)
	if !adjustTransferMetadata(&lease, 64) {
		t.Fatal("initial metadata lease failed")
	}
	if got := defaultRuntimeState.transferMeta.Load() - before; got != 64 || lease.Load() != 64 {
		t.Fatalf("after +64: global delta=%d lease=%d", got, lease.Load())
	}
	if !adjustTransferMetadata(&lease, -32) {
		t.Fatal("shrink metadata lease failed")
	}
	if got := defaultRuntimeState.transferMeta.Load() - before; got != 32 || lease.Load() != 32 {
		t.Fatalf("after -32: global delta=%d lease=%d", got, lease.Load())
	}
	// Exceeding 32 MiB global budget must be rejected without mutating global or lease.
	if adjustTransferMetadata(&lease, (32<<20)+1) {
		t.Fatal("expected over-budget adjustTransferMetadata to return false")
	}
	if got := defaultRuntimeState.transferMeta.Load() - before; got != 32 || lease.Load() != 32 {
		t.Fatalf("rejected growth mutated budget: global delta=%d lease=%d", got, lease.Load())
	}
}

func TestFsWriteReturnsJSONErrorWhenParentIsRegularFile(t *testing.T) {
	dir := t.TempDir()
	blocker := filepath.Join(dir, "file-not-dir")
	if err := os.WriteFile(blocker, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(blocker, "child.txt")
	content := "hello"
	res, status := handleWrite(reqBody{Path: stringPtr(target), Content: stringPtr(content)})
	if status != http.StatusInternalServerError || res == nil || res["error"] == nil {
		t.Fatalf("expected 500 JSON error on MkdirAll failure, got status=%d res=%#v", status, res)
	}
}
