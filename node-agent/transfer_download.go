package main

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

type transferDownload struct {
	id       string
	f        *os.File
	size     int64
	sha256   string
	pos      int64
	lastUsed time.Time
	closed   bool
	mu       sync.Mutex
}

func getTransferDownload(id string) *transferDownload {
	return defaultRuntimeState.downloads.Get(id)
}

func deleteTransferDownload(d *transferDownload) {
	defaultRuntimeState.downloads.Delete(d)
}

func handleTransferDownloadStart(b reqBody) (map[string]any, int) {
	return handleTransferDownloadStartWithConfig(nil, b)
}

func handleTransferDownloadStartWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	cleanupExpiredTransfersWithConfig(cfg)
	if b.Path == nil || strings.TrimSpace(*b.Path) == "" {
		return map[string]any{"error": "path is required"}, http.StatusBadRequest
	}
	p, errmsg, status := resolveSafePath(cfg, *b.Path, true)
	if status != 0 {
		return map[string]any{"error": errmsg}, status
	}
	f, err := openInRootNoSymlink(cfg, p)
	if err != nil {
		if errors.Is(err, errPathForbidden) {
			return map[string]any{"error": err.Error()}, http.StatusForbidden
		}
		return map[string]any{"error": fmt.Sprintf("cannot open %s: %v", p, err)}, http.StatusNotFound
	}
	st, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return map[string]any{"error": "stat failed: " + err.Error()}, http.StatusInternalServerError
	}
	if !st.Mode().IsRegular() {
		_ = f.Close()
		return map[string]any{"error": "cannot download a non-regular file: " + p}, http.StatusBadRequest
	}
	if st.Size() > maxTransferBytes {
		_ = f.Close()
		return map[string]any{"error": fmt.Sprintf("file too large (max %d bytes)", maxTransferBytes)}, http.StatusBadRequest
	}
	h := sha256.New()
	hashedBytes, err := io.Copy(h, io.LimitReader(f, st.Size()+1))
	if err != nil {
		_ = f.Close()
		return map[string]any{"error": "hash failed: " + err.Error()}, http.StatusInternalServerError
	}
	if hashedBytes != st.Size() {
		_ = f.Close()
		return map[string]any{"error": fmt.Sprintf("file changed size while hashing (%d != %d)", hashedBytes, st.Size())}, http.StatusConflict
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		_ = f.Close()
		return map[string]any{"error": "seek failed: " + err.Error()}, http.StatusInternalServerError
	}
	got := hex.EncodeToString(h.Sum(nil))
	id := randHex(16)
	d := &transferDownload{id: id, f: f, size: st.Size(), sha256: got, lastUsed: time.Now()}
	if !cfg.runtimeState().downloads.Admit(d) {
		_ = f.Close()
		return map[string]any{"errorCode": "transfer_capacity_exhausted"}, http.StatusTooManyRequests
	}
	return map[string]any{
		"downloadId": id,
		"path":       p,
		"totalBytes": st.Size(),
		"sha256":     got,
		"modifiedAt": st.ModTime(),
		"nextOffset": int64(0),
	}, http.StatusOK
}

func handleTransferDownloadChunk(b reqBody) (map[string]any, int) {
	return handleTransferDownloadChunkWithConfig(nil, b)
}

func handleTransferDownloadChunkWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	cleanupExpiredTransfersWithConfig(cfg)
	if b.DownloadId == nil {
		return map[string]any{"error": "downloadId is required"}, http.StatusBadRequest
	}
	d := cfg.runtimeState().downloads.Get(*b.DownloadId)
	if d == nil {
		return map[string]any{"error": "unknown download: " + *b.DownloadId}, http.StatusNotFound
	}
	size := int64(defaultChunk)
	if b.Size != nil && *b.Size > 0 {
		size = *b.Size
	}
	if size > 8<<20 {
		size = 8 << 20
	}
	explicitOffset := b.Offset != nil
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.closed {
		return map[string]any{"error": "download is closed"}, http.StatusGone
	}
	offset := d.pos
	if explicitOffset {
		offset = *b.Offset
	}
	if offset < 0 || offset > d.size {
		return map[string]any{"error": "offset is outside file"}, http.StatusBadRequest
	}
	buf := make([]byte, size)
	n, err := d.f.ReadAt(buf, offset)
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return map[string]any{"error": "read failed: " + err.Error()}, http.StatusInternalServerError
	}
	if !explicitOffset {
		d.pos = offset + int64(n)
	}
	d.lastUsed = time.Now()
	return map[string]any{
		"data":   base64.StdEncoding.EncodeToString(buf[:n]),
		"offset": offset,
		"bytes":  n,
		"last":   offset+int64(n) >= d.size,
	}, http.StatusOK
}

func handleTransferDownloadClose(b reqBody) (map[string]any, int) {
	return handleTransferDownloadCloseWithConfig(nil, b)
}

func handleTransferDownloadCloseWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	cleanupExpiredTransfersWithConfig(cfg)
	if b.DownloadId == nil {
		return map[string]any{"error": "downloadId is required"}, http.StatusBadRequest
	}
	d := cfg.runtimeState().downloads.Get(*b.DownloadId)
	if d == nil {
		return map[string]any{"error": "unknown download: " + *b.DownloadId}, http.StatusNotFound
	}
	d.mu.Lock()
	if d.closed {
		d.mu.Unlock()
		return map[string]any{"error": "download is closed"}, http.StatusGone
	}
	d.closed = true
	cfg.runtimeState().downloads.Delete(d)
	_ = d.f.Close()
	d.mu.Unlock()
	return map[string]any{"closed": true, "downloadId": *b.DownloadId}, http.StatusOK
}
