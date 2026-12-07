package main

import (
	"fmt"
	"net/http"
	"sort"
	"time"
)

// transfer-v2 is the resumable, random-access file protocol used by the
// gateway for local uploads, downloads, and node-to-node copies.
const (
	maxTransferBytes    = 256 << 20 // 256 MB
	chunkBodyMax        = 12 << 20  // 12 MB request body for /transfer/upload/part
	defaultChunk        = 2 << 20   // 2 MB binary per chunk
	transferIdleTimeout = 30 * time.Minute
	transferTempAge     = 24 * time.Hour
	transferMaxRanges   = 8192
	transferRangeBytes  = 16
)

func isHex64(s string) bool {
	if len(s) != 64 {
		return false
	}
	for _, c := range s {
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

type transferRange struct {
	Start int64 `json:"start"`
	End   int64 `json:"end"`
}

func mergeTransferRange(ranges []transferRange, start, end int64) ([]transferRange, int64, bool, error) {
	if start < 0 || end <= start {
		return ranges, 0, false, fmt.Errorf("invalid transfer range %d..%d", start, end)
	}
	// ranges is maintained strictly sorted and disjoint/non-adjacent.
	// Find the first range with End >= start via binary search.
	pos := sort.Search(len(ranges), func(i int) bool { return ranges[i].End >= start })
	if pos < len(ranges) {
		r := ranges[pos]
		if start >= r.Start && end <= r.End {
			return ranges, 0, true, nil
		}
		if start < r.End && end > r.Start {
			return ranges, 0, false, fmt.Errorf("transfer range %d..%d overlaps existing range %d..%d", start, end, r.Start, r.End)
		}
	}
	// Check if start == ranges[pos].End (adjacent on the left) and next range overlaps.
	insertAt := pos
	mergeLeft := false
	if pos < len(ranges) && ranges[pos].End == start {
		mergeLeft = true
		insertAt = pos + 1
	}
	mergeRight := false
	if insertAt < len(ranges) {
		next := ranges[insertAt]
		if end > next.Start {
			return ranges, 0, false, fmt.Errorf("transfer range %d..%d overlaps existing range %d..%d", start, end, next.Start, next.End)
		}
		if end == next.Start {
			mergeRight = true
		}
	}
	switch {
	case mergeLeft && mergeRight:
		merged := make([]transferRange, 0, len(ranges)-1)
		merged = append(merged, ranges[:pos]...)
		merged = append(merged, transferRange{Start: ranges[pos].Start, End: ranges[insertAt].End})
		merged = append(merged, ranges[insertAt+1:]...)
		return merged, end - start, false, nil
	case mergeLeft:
		merged := make([]transferRange, len(ranges))
		copy(merged, ranges)
		merged[pos].End = end
		return merged, end - start, false, nil
	case mergeRight:
		merged := make([]transferRange, len(ranges))
		copy(merged, ranges)
		merged[insertAt].Start = start
		return merged, end - start, false, nil
	default:
		if len(ranges) >= transferMaxRanges {
			return ranges, 0, false, fmt.Errorf("too many transfer ranges")
		}
		merged := make([]transferRange, 0, len(ranges)+1)
		merged = append(merged, ranges[:insertAt]...)
		merged = append(merged, transferRange{Start: start, End: end})
		merged = append(merged, ranges[insertAt:]...)
		return merged, end - start, false, nil
	}
}

func transferNextOffset(ranges []transferRange) int64 {
	if len(ranges) == 0 || ranges[0].Start != 0 {
		return 0
	}
	return ranges[0].End
}

func cleanupExpiredTransfers() {
	cleanupExpiredTransfersWithConfig(nil)
}

func cleanupExpiredTransfersWithConfig(cfg *config) {
	now := time.Now()
	rt := cfg.runtimeState()
	uploads := rt.uploads.Snapshot()
	for _, u := range uploads {
		// A scan must not wait for another transfer's disk I/O. Its owner
		// still serializes publication and finalization under this lock.
		if !u.mu.TryLock() {
			continue
		}
		if u.closed && u.terminalResult != nil && now.Sub(u.lastUsed) > transferIdleTimeout {
			_, _ = settleTransferUpload(u)
		} else if !u.closed && now.Sub(u.lastUsed) > transferIdleTimeout {
			_, _ = finishTransferUpload(u, "canceled", map[string]any{"error": "transfer expired after idle timeout"}, http.StatusGone)
		}
		u.mu.Unlock()
	}

	downloads := rt.downloads.Snapshot()
	for _, d := range downloads {
		if !d.mu.TryLock() {
			continue
		}
		if !d.closed && now.Sub(d.lastUsed) > transferIdleTimeout {
			d.closed = true
			rt.downloads.Delete(d)
			_ = d.f.Close()
		}
		d.mu.Unlock()
	}
}

func registerTransferHandlers(
	mux *http.ServeMux,
	cfg *config,
	auth func(http.ResponseWriter, *http.Request) bool,
	authFenced func(http.ResponseWriter, *http.Request) bool,
	mq *mutationQueue,
) {
	commandStart := func(w http.ResponseWriter, r *http.Request) {
		if !authFenced(w, r) {
			return
		}
		b, ok := parseBody(w, r)
		if !ok {
			return
		}
		if !checkRequestFence(cfg, w, r) {
			return
		}
		if busy := mq.IsDraining(); busy != nil {
			writeJSON(w, busy.Status, busy.Payload)
			return
		}
		if r.Context().Err() != nil {
			return
		}
		res, status := startJournaledTransferUpload(cfg, b, func(b reqBody) (map[string]any, int) {
			return handleTransferUploadStartWithConfig(cfg, b)
		})
		writeJSON(w, status, res)
	}
	jsonTransfer := func(path string, fn func(reqBody) (map[string]any, int), max int64, fenced bool) {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
			if fenced {
				if !authFenced(w, r) {
					return
				}
			} else {
				if !auth(w, r) {
					return
				}
				if r.Method != http.MethodPost {
					httpErr(w, http.StatusMethodNotAllowed, "method not allowed")
					return
				}
			}
			b, ok := parseBodyMax(w, r, max)
			if !ok {
				return
			}
			if fenced && !checkRequestFence(cfg, w, r) {
				return
			}
			res, status := fn(b)
			writeJSON(w, status, res)
		})
	}

	mux.HandleFunc("/transfer/upload/start", commandStart)
	mux.HandleFunc("/transfer/upload/commit", func(w http.ResponseWriter, r *http.Request) {
		if !authFenced(w, r) {
			return
		}
		b, ok := parseBodyMax(w, r, maxBody)
		if !ok {
			return
		}
		_, lease, queuedMs, ok := acquireMutationLease(cfg, w, r, mq, b, "transfer-upload-commit", false, false)
		if !ok {
			return
		}
		defer lease.Release()
		res, status := handleTransferUploadCommitWithConfig(cfg, b)
		lease.Release()
		if status >= 200 && status < 300 && queuedMs > 0 {
			writeJSON(w, status, attachQueuedMs(res, queuedMs))
			return
		}
		writeJSON(w, status, res)
	})
	jsonTransfer("/transfer/upload/abort", func(b reqBody) (map[string]any, int) {
		return handleTransferUploadAbortWithConfig(cfg, b)
	}, maxBody, true)
	mux.HandleFunc("/transfer/upload/part", func(w http.ResponseWriter, r *http.Request) {
		if !authFenced(w, r) {
			return
		}
		b, ok := parseBodyMax(w, r, chunkBodyMax)
		if !ok {
			return
		}
		if !checkRequestFence(cfg, w, r) {
			return
		}
		if busy := mq.IsDraining(); busy != nil {
			writeJSON(w, busy.Status, busy.Payload)
			return
		}
		res, status := handleTransferUploadPartWithConfig(cfg, b)
		writeJSON(w, status, res)
	})
	jsonTransfer("/transfer/upload/status", func(b reqBody) (map[string]any, int) {
		return handleTransferUploadStatusWithConfig(cfg, b)
	}, maxBody, false)
	jsonTransfer("/transfer/download/start", func(b reqBody) (map[string]any, int) {
		return handleTransferDownloadStartWithConfig(cfg, b)
	}, maxBody, false)
	jsonTransfer("/transfer/download/chunk", func(b reqBody) (map[string]any, int) {
		return handleTransferDownloadChunkWithConfig(cfg, b)
	}, maxBody, false)
	jsonTransfer("/transfer/download/close", func(b reqBody) (map[string]any, int) {
		return handleTransferDownloadCloseWithConfig(cfg, b)
	}, maxBody, false)
}
