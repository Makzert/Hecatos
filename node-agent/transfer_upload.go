package main

import (
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type transferUpload struct {
	metadataLease  atomic.Int64
	terminalStatus string
	terminalResult map[string]any
	terminalHTTP   int
	// Instance-local fault hooks, nil in production.
	commit    func(*os.File, string, string) error
	finish    func() error
	id        string
	path      string
	tmp       string
	root      *os.Root
	rel       string
	tmpRel    string
	cfg       *config
	f         *os.File
	journal   *journalHandle
	journalDB *commandJournal
	perm      os.FileMode
	acl       aclSnapshot
	xattrs    xattrSnapshot
	total     int64
	sha256    string
	ranges    []transferRange
	received  int64
	lastUsed  time.Time
	closed    bool
	mu        sync.Mutex
}

func liveTransferUploadIDForCommandWithConfig(cfg *config, commandID string) string {
	return cfg.runtimeState().uploads.LiveIDForCommand(commandID)
}

func liveTransferUploadIDForCommand(commandID string) string {
	return defaultRuntimeState.uploads.LiveIDForCommand(commandID)
}

func getTransferUpload(id string) *transferUpload {
	return defaultRuntimeState.uploads.Get(id)
}

func deleteTransferUpload(u *transferUpload) {
	u.cfg.runtimeState().uploads.Delete(u)
}

// Admission and reconciliation share a command-scoped gate even before an
// upload object exists. Lock order: command gate -> upload -> journal.
type transferCommandLock struct {
	mu   sync.Mutex
	refs int
}

func (j *commandJournal) lockTransferCommand(id string) func() {
	j.transferLocksMu.Lock()
	if j.transferLocks == nil {
		j.transferLocks = map[string]*transferCommandLock{}
	}
	gate := j.transferLocks[id]
	if gate == nil {
		gate = &transferCommandLock{}
		j.transferLocks[id] = gate
	}
	gate.refs++
	j.transferLocksMu.Unlock()
	gate.mu.Lock()
	return func() {
		gate.mu.Unlock()
		j.transferLocksMu.Lock()
		gate.refs--
		if gate.refs == 0 {
			delete(j.transferLocks, id)
		}
		j.transferLocksMu.Unlock()
	}
}

// findTransferUploadByCommand returns the in-memory transfer-upload session
// bound to a journal commandID, if one is still live. It is the recovery hook
// for a lost /transfer/upload/start response: a re-send with the same
// commandId and body is resolved by begin() as a *journalResume, and the
// handler uses this to find the original uploadId so parts resume against the
// same tmp file instead of creating a second side effect.
func findTransferUploadByCommandWithConfig(cfg *config, commandID string) *transferUpload {
	for _, u := range cfg.runtimeState().uploads.Snapshot() {
		u.mu.Lock()
		match := u.journal != nil && u.journal.commandID == commandID
		u.mu.Unlock()
		if match {
			return u
		}
	}
	return nil
}

func findTransferUploadByCommand(commandID string) *transferUpload {
	return findTransferUploadByCommandWithConfig(nil, commandID)
}

// Called under u.mu; retain the closed record until the original outcome is
// journaled. A retry only repeats bookkeeping, never filesystem publication.
func settleTransferUpload(u *transferUpload) (map[string]any, int) {
	var err error
	if u.finish != nil {
		err = u.finish()
	} else if u.journalDB != nil && u.journal != nil {
		err = u.journalDB.finish(u.journal, u.terminalStatus, u.terminalResult, nil, false, journalErrorText(u.terminalResult))
		if err == nil {
			var recorded map[string]any
			recorded, err = u.journalDB.commandStatus(u.journal.commandID)
			if err == nil && recorded["status"] != u.terminalStatus {
				err = fmt.Errorf("journal outcome conflict: expected %s, found %v", u.terminalStatus, recorded["status"])
			}
		}
	}
	if err != nil {
		var conflict *journalTerminalConflict
		if errors.As(err, &conflict) {
			deleteTransferUpload(u)
			return journalFinishFailure(err, u.terminalResult)
		}
		return map[string]any{"error": "transfer result persistence failed: " + err.Error(), "errorCode": "transfer_journal_unavailable", "status": "unknown"}, 503
	}
	deleteTransferUpload(u)
	withTerminalStatus := func(src map[string]any) map[string]any {
		if u.terminalHTTP < 400 || src == nil {
			return src
		}
		if _, exists := src["status"]; exists {
			return src
		}
		cloned := make(map[string]any, len(src)+1)
		for k, v := range src {
			cloned[k] = v
		}
		cloned["status"] = u.terminalStatus
		return cloned
	}
	if u.journalDB != nil && u.journal != nil {
		if result, ok := u.journalDB.storedEnvelope("command", u.journal.commandID, u.terminalResult).(map[string]any); ok {
			return withTerminalStatus(result), u.terminalHTTP
		}
	}
	return withTerminalStatus(u.terminalResult), u.terminalHTTP
}
func finishTransferUpload(u *transferUpload, status string, result map[string]any, code int) (map[string]any, int) {
	u.closed = true
	u.terminalStatus = status
	u.terminalResult = result
	u.terminalHTTP = code
	cleanupTransferUpload(u, true)
	return settleTransferUpload(u)
}

// Do not enter a journal transaction before obtaining the live upload lock.
func reconcileTransferCommand(j *commandJournal, id, status, expected, reason string) (map[string]any, error) {
	return reconcileTransferCommandWithConfig(nil, j, id, status, expected, reason)
}

func reconcileTransferCommandWithConfig(cfg *config, j *commandJournal, id, status, expected, reason string) (map[string]any, error) {
	unlock := j.lockTransferCommand(id)
	defer unlock()
	u := findTransferUploadByCommandWithConfig(cfg, id)
	if u == nil {
		return j.reconcile(id, status, expected, reason)
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.closed && u.terminalResult != nil {
		if _, code := settleTransferUpload(u); code == 503 {
			return nil, errors.New("transfer result persistence failed; retry reconciliation later")
		}
	}
	result, err := j.reconcile(id, status, expected, reason)
	if err != nil {
		return nil, err
	}
	if !u.closed && (result["status"] == "canceled" || result["status"] == "failed") {
		u.closed = true
		cleanupTransferUpload(u, true)
		deleteTransferUpload(u)
		result["resourcesCanceled"] = 1
	}
	return result, nil
}

func cleanupTransferUpload(u *transferUpload, removeTemp bool) {
	if u.f != nil {
		_ = u.f.Close()
		u.f = nil
	}
	if removeTemp {
		if u.root != nil {
			if u.tmpRel != "" {
				_ = u.root.Remove(u.tmpRel)
				u.tmpRel = ""
			}
			u.tmp = ""
		} else if u.tmp != "" {
			_ = os.Remove(u.tmp)
			u.tmp = ""
		}
	}
}

func handleTransferUploadStart(b reqBody) (map[string]any, int) {
	return handleTransferUploadStartWithConfig(nil, b)
}

func handleTransferUploadStartWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	if allowlistBlocksUnrootedWrite(cfg) {
		return map[string]any{"error": allowlistUnrootedWriteDeniedMsg}, http.StatusForbidden
	}
	cleanupExpiredTransfersWithConfig(cfg)
	if b.Path == nil || strings.TrimSpace(*b.Path) == "" {
		return map[string]any{"error": "path is required"}, http.StatusBadRequest
	}
	if b.TotalBytes == nil || *b.TotalBytes < 0 || *b.TotalBytes > maxTransferBytes {
		return map[string]any{"error": fmt.Sprintf("totalBytes is required and must be in range (0..%d)", maxTransferBytes)}, http.StatusBadRequest
	}
	p, errmsg, status := resolveSafePath(cfg, *b.Path, true)
	if status != 0 {
		return map[string]any{"error": errmsg}, status
	}
	total := *b.TotalBytes
	sha := ""
	if b.Sha256 != nil {
		sha = strings.ToLower(strings.TrimSpace(*b.Sha256))
		if sha != "" && !isHex64(sha) {
			return map[string]any{"error": "sha256 must be a 64-char hex string"}, http.StatusBadRequest
		}
	}

	perm := os.FileMode(0o644)
	var root *os.Root
	var rel string
	if hasSandboxRoots(cfg) {
		var rerr error
		root, rel, rerr = cfg.openRootFor(p)
		if rerr != nil {
			return map[string]any{"error": rerr.Error()}, http.StatusForbidden
		}
		if info, statErr := root.Lstat(rel); statErr == nil {
			if isLink, jerr := isRootLinkOrJunction(root, rel, info); jerr != nil || isLink {
				return map[string]any{"error": "symlinks are not permitted under --root: " + p}, http.StatusForbidden
			}
			if !info.Mode().IsRegular() {
				return map[string]any{"error": "target exists and is not a regular file: " + p}, http.StatusBadRequest
			}
			perm = info.Mode().Perm()
		} else if !os.IsNotExist(statErr) {
			return map[string]any{"error": "stat target failed: " + statErr.Error()}, http.StatusInternalServerError
		}
	} else {
		if info, statErr := os.Stat(p); statErr == nil {
			if !info.Mode().IsRegular() {
				return map[string]any{"error": "target exists and is not a regular file: " + p}, http.StatusBadRequest
			}
			perm = info.Mode().Perm()
		} else if !os.IsNotExist(statErr) {
			return map[string]any{"error": "stat target failed: " + statErr.Error()}, http.StatusInternalServerError
		}
	}
	var acl aclSnapshot
	var aclErr error
	var xattrs xattrSnapshot
	var xattrErr error
	if root != nil {
		acl, aclErr = captureACLInRoot(root, rel)
		xattrs, xattrErr = captureXattrsInRoot(root, rel)
	} else {
		acl, aclErr = captureACL(p)
		xattrs, xattrErr = captureXattrs(p)
	}
	if aclErr != nil && !os.IsNotExist(aclErr) {
		return map[string]any{"error": "capture target ACL failed: " + aclErr.Error()}, http.StatusInternalServerError
	}
	if aclErr != nil {
		acl = aclSnapshot{}
	}
	if xattrErr != nil && !os.IsNotExist(xattrErr) {
		return map[string]any{"error": "capture target extended attributes failed: " + xattrErr.Error()}, http.StatusInternalServerError
	}
	if xattrErr != nil {
		xattrs = xattrSnapshot{}
	}
	var tmp string
	var tmpRel string
	var f *os.File
	var err error
	if root != nil {
		dirRel := filepath.Dir(rel)
		if dirRel == "" {
			dirRel = "."
		}
		if dirRel != "." {
			if err := root.MkdirAll(dirRel, 0o755); err != nil {
				return map[string]any{"error": "mkdir failed: " + err.Error()}, http.StatusInternalServerError
			}
		}
		cleanupStaleTempsInRoot(root, dirRel, "", ".node-transfer-tmp-", transferTempAge, false)
		f, tmpRel, err = createTempInRoot(root, dirRel, fmt.Sprintf(".node-transfer-tmp-%d-", os.Getpid()), 0o600)
		if err != nil {
			return map[string]any{"error": "cannot create temp file: " + err.Error()}, http.StatusInternalServerError
		}
		tmp = filepath.Join(filepath.Dir(p), filepath.Base(tmpRel))
	} else {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			return map[string]any{"error": "mkdir failed: " + err.Error()}, http.StatusInternalServerError
		}
		cleanupStaleTemps(filepath.Dir(p), ".node-transfer-tmp-", transferTempAge, false)
		tmp = filepath.Join(filepath.Dir(p), fmt.Sprintf(".node-transfer-tmp-%d-%s", os.Getpid(), randHex(8)))
		f, err = os.OpenFile(tmp, os.O_RDWR|os.O_CREATE|os.O_TRUNC, 0o600)
		if err != nil {
			return map[string]any{"error": "cannot create temp file: " + err.Error()}, http.StatusInternalServerError
		}
	}
	id := randHex(16)
	u := &transferUpload{
		id:       id,
		path:     p,
		tmp:      tmp,
		root:     root,
		rel:      rel,
		tmpRel:   tmpRel,
		cfg:      cfg,
		f:        f,
		perm:     perm,
		acl:      acl,
		xattrs:   xattrs,
		total:    total,
		sha256:   sha,
		lastUsed: time.Now(),
	}
	metaCharge := int64(len(p)+len(tmp)+4096) + acl.retainedBytes() + xattrs.retainedBytes()
	if !cfg.runtimeState().uploads.Admit(u, metaCharge) {
		cleanupTransferUpload(u, true)
		return map[string]any{"errorCode": "transfer_capacity_exhausted"}, http.StatusTooManyRequests
	}
	return map[string]any{"uploadId": id, "path": p, "totalBytes": total, "sha256": sha, "receivedTotal": int64(0), "nextOffset": int64(0)}, http.StatusOK
}

func handleTransferUploadPart(b reqBody) (map[string]any, int) {
	return handleTransferUploadPartWithConfig(nil, b)
}

func handleTransferUploadPartWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	if allowlistBlocksUnrootedWrite(cfg) {
		return map[string]any{"error": allowlistUnrootedWriteDeniedMsg}, http.StatusForbidden
	}
	cleanupExpiredTransfersWithConfig(cfg)
	if b.UploadId == nil || b.Data == nil || b.Offset == nil {
		return map[string]any{"error": "uploadId, offset, and data are required"}, http.StatusBadRequest
	}
	u := cfg.runtimeState().uploads.Get(*b.UploadId)
	if u == nil {
		return map[string]any{"error": "unknown upload: " + *b.UploadId}, http.StatusNotFound
	}
	effCfg := cfg
	if effCfg == nil {
		effCfg = u.cfg
	}
	if allowlistBlocksUnrootedWrite(effCfg) {
		return map[string]any{"error": allowlistUnrootedWriteDeniedMsg}, http.StatusForbidden
	}
	data, err := base64.StdEncoding.DecodeString(*b.Data)
	if err != nil {
		return map[string]any{"error": "invalid base64 data"}, http.StatusBadRequest
	}
	if len(data) == 0 {
		return map[string]any{"error": "empty transfer part"}, http.StatusBadRequest
	}
	offset := *b.Offset
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.closed {
		return map[string]any{"error": "upload is closed"}, http.StatusGone
	}
	if offset < 0 || offset+int64(len(data)) > u.total {
		return map[string]any{"error": "transfer part is outside declared totalBytes"}, http.StatusBadRequest
	}
	ranges, added, duplicate, err := mergeTransferRange(u.ranges, offset, offset+int64(len(data)))
	if err != nil {
		return map[string]any{"error": err.Error()}, http.StatusConflict
	}
	if !duplicate {
		budget := effCfg.runtimeState().transferMeta
		rangeDelta := int64(len(ranges)-len(u.ranges)) * transferRangeBytes
		if rangeDelta > 0 && !budget.AdjustLease(&u.metadataLease, rangeDelta) {
			return map[string]any{"errorCode": "transfer_capacity_exhausted", "error": "transfer metadata budget exhausted"}, http.StatusTooManyRequests
		}
		n, writeErr := u.f.WriteAt(data, offset)
		if writeErr != nil {
			if rangeDelta > 0 {
				budget.AdjustLease(&u.metadataLease, -rangeDelta)
			}
			return map[string]any{"error": "write failed: " + writeErr.Error()}, http.StatusInternalServerError
		}
		if n != len(data) {
			if rangeDelta > 0 {
				budget.AdjustLease(&u.metadataLease, -rangeDelta)
			}
			return map[string]any{"error": io.ErrShortWrite.Error()}, http.StatusInternalServerError
		}
		if rangeDelta < 0 {
			budget.AdjustLease(&u.metadataLease, rangeDelta)
		}
		u.ranges = ranges
		u.received += added
	}
	u.lastUsed = time.Now()
	return map[string]any{
		"offset":        offset,
		"received":      len(data),
		"duplicate":     duplicate,
		"receivedTotal": u.received,
		"nextOffset":    transferNextOffset(u.ranges),
	}, http.StatusOK
}

func transferRangesResponse(ranges []transferRange) []transferRange {
	result := make([]transferRange, len(ranges))
	copy(result, ranges)
	return result
}

func handleTransferUploadStatus(b reqBody) (map[string]any, int) {
	return handleTransferUploadStatusWithConfig(nil, b)
}

func handleTransferUploadStatusWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	cleanupExpiredTransfersWithConfig(cfg)
	if b.UploadId == nil {
		return map[string]any{"error": "uploadId is required"}, http.StatusBadRequest
	}
	u := cfg.runtimeState().uploads.Get(*b.UploadId)
	if u == nil {
		return map[string]any{"error": "unknown upload: " + *b.UploadId}, http.StatusNotFound
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.closed {
		return map[string]any{"error": "upload is closed"}, http.StatusGone
	}
	u.lastUsed = time.Now()
	return map[string]any{
		"uploadId":      u.id,
		"path":          u.path,
		"totalBytes":    u.total,
		"sha256":        u.sha256,
		"receivedTotal": u.received,
		"nextOffset":    transferNextOffset(u.ranges),
		"ranges":        transferRangesResponse(u.ranges),
	}, http.StatusOK
}

func applyUploadMetadata(targetRoot *os.Root, file *os.File, tmpPath string, u *transferUpload) error {
	if err := file.Chmod(u.perm); err != nil {
		return fmt.Errorf("apply target mode failed: %w", err)
	}
	if targetRoot != nil {
		if err := applyXattrsFD(file, u.xattrs); err != nil {
			return fmt.Errorf("apply target extended attributes: %w", err)
		}
		if err := applyACLFDInRoot(file, u.acl); err != nil {
			return fmt.Errorf("apply target ACL failed: %w", err)
		}
		return nil
	}
	if err := applyXattrs(tmpPath, u.xattrs); err != nil {
		return fmt.Errorf("apply target extended attributes: %w", err)
	}
	if err := applyACL(tmpPath, u.acl); err != nil {
		return fmt.Errorf("apply target ACL failed: %w", err)
	}
	return nil
}

func handleTransferUploadCommit(b reqBody) (map[string]any, int) {
	return handleTransferUploadCommitWithConfig(nil, b)
}

func handleTransferUploadCommitWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	if allowlistBlocksUnrootedWrite(cfg) {
		return map[string]any{"error": allowlistUnrootedWriteDeniedMsg}, http.StatusForbidden
	}
	cleanupExpiredTransfersWithConfig(cfg)
	if b.UploadId == nil {
		return map[string]any{"error": "uploadId is required"}, http.StatusBadRequest
	}
	u := cfg.runtimeState().uploads.Get(*b.UploadId)
	if u == nil {
		return map[string]any{"error": "unknown upload: " + *b.UploadId}, http.StatusNotFound
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.closed {
		if u.terminalResult != nil {
			return settleTransferUpload(u)
		}
		return map[string]any{"error": "upload is closed"}, http.StatusGone
	}
	u.lastUsed = time.Now()
	effCfg := cfg
	if effCfg == nil {
		effCfg = u.cfg
	}
	if allowlistBlocksUnrootedWrite(effCfg) {
		return finishTransferUpload(u, "failed", map[string]any{"error": allowlistUnrootedWriteDeniedMsg}, http.StatusForbidden)
	}
	if u.journalDB != nil && u.journal != nil {
		state, err := u.journalDB.commandStatus(u.journal.commandID)
		if err != nil {
			return map[string]any{"error": err.Error(), "errorCode": "transfer_journal_unavailable"}, 503
		}
		if state["status"] != "accepted" && state["status"] != "running" {
			u.closed = true
			cleanupTransferUpload(u, true)
			deleteTransferUpload(u)
			return map[string]any{"error": "upload command is no longer active", "status": state["status"], "errorCode": "transfer_command_not_active"}, 409
		}
	}
	if u.received != u.total {
		return map[string]any{"error": fmt.Sprintf("size mismatch: received %d, expected %d", u.received, u.total), "receivedTotal": u.received, "nextOffset": transferNextOffset(u.ranges)}, http.StatusBadRequest
	}
	if err := u.f.Sync(); err != nil {
		return finishTransferUpload(u, "failed", map[string]any{"error": "sync failed: " + err.Error()}, http.StatusInternalServerError)
	}
	if u.sha256 != "" {
		var got string
		var err error
		if u.root != nil && u.tmpRel != "" {
			got, err = sha256FileInRoot(u.root, u.tmpRel)
		} else {
			got, err = sha256File(u.tmp)
		}
		if err != nil {
			return finishTransferUpload(u, "failed", map[string]any{"error": "cannot hash upload: " + err.Error()}, http.StatusInternalServerError)
		}
		if got != u.sha256 {
			return finishTransferUpload(u, "failed", map[string]any{"error": "sha256 mismatch: received " + got, "sha256": got}, http.StatusUnprocessableEntity)
		}
	}
	unlock := lockWritePathWithConfig(effCfg, u.path)
	defer unlock()
	resolvedPath, errmsg, status := resolveSafePath(effCfg, u.path, true)
	if status != 0 {
		return finishTransferUpload(u, "failed", map[string]any{"error": errmsg}, status)
	}
	if hasSandboxRoots(effCfg) && resolvedPath != u.path {
		return finishTransferUpload(u, "failed", map[string]any{"error": "upload target path changed before commit"}, http.StatusForbidden)
	}
	var commitErr error
	if u.commit != nil {
		if err := applyUploadMetadata(u.root, u.f, u.tmp, u); err != nil {
			return finishTransferUpload(u, "failed", map[string]any{"error": err.Error()}, http.StatusInternalServerError)
		}
		commitErr = u.commit(u.f, u.tmp, u.path)
	} else if hasSandboxRoots(effCfg) {
		dstRoot, dstRel, rerr := effCfg.openRootFor(resolvedPath)
		if rerr != nil {
			return finishTransferUpload(u, "failed", map[string]any{"error": rerr.Error()}, http.StatusForbidden)
		}
		if dstInfo, lerr := dstRoot.Lstat(dstRel); lerr == nil {
			if isLink, jerr := isRootLinkOrJunction(dstRoot, dstRel, dstInfo); jerr != nil || isLink {
				return finishTransferUpload(u, "failed", map[string]any{"error": "symlinks are not permitted under --root: " + u.path}, http.StatusForbidden)
			}
		} else if !os.IsNotExist(lerr) {
			return finishTransferUpload(u, "failed", map[string]any{"error": "stat target failed: " + lerr.Error()}, http.StatusInternalServerError)
		}
		if u.root == dstRoot && u.tmpRel != "" {
			fStat, serr := u.f.Stat()
			if serr != nil {
				return finishTransferUpload(u, "failed", map[string]any{"error": "stat upload temp failed: " + serr.Error()}, http.StatusInternalServerError)
			}
			tmpInfo, lerr := dstRoot.Lstat(u.tmpRel)
			if lerr != nil {
				return finishTransferUpload(u, "failed", map[string]any{"error": "upload temp file missing before commit: " + lerr.Error()}, http.StatusForbidden)
			}
			if isLink, jerr := isRootLinkOrJunction(dstRoot, u.tmpRel, tmpInfo); jerr != nil || isLink || !os.SameFile(fStat, tmpInfo) {
				return finishTransferUpload(u, "failed", map[string]any{"error": "upload temp file changed before commit"}, http.StatusForbidden)
			}
			if err := applyUploadMetadata(u.root, u.f, u.tmp, u); err != nil {
				return finishTransferUpload(u, "failed", map[string]any{"error": err.Error()}, http.StatusInternalServerError)
			}
			commitErr = commitTempFileInRoot(dstRoot, u.f, u.tmpRel, dstRel, u.path)
			u.f = nil
			var ce *atomicCommitError
			if commitErr == nil || (errors.As(commitErr, &ce) && ce.Published) {
				u.tmpRel = ""
				u.tmp = ""
			}
		} else {
			// Fallback when a staged file was not opened inside dstRoot (e.g. cross-root or unit test fixture):
			// copy into a temp file inside dstRoot and publish via dstRoot.Rename.
			var src io.Reader
			var closeSrc func()
			if u.f != nil {
				if _, err := u.f.Seek(0, io.SeekStart); err != nil {
					return finishTransferUpload(u, "failed", map[string]any{"error": "rewind upload temp failed: " + err.Error()}, http.StatusInternalServerError)
				}
				src = u.f
				closeSrc = func() {
					_ = u.f.Close()
					u.f = nil
				}
			} else if u.root == nil && u.tmp != "" {
				in, err := os.Open(u.tmp)
				if err != nil {
					return finishTransferUpload(u, "failed", map[string]any{"error": "reopen upload temp failed: " + err.Error()}, http.StatusInternalServerError)
				}
				src = in
				closeSrc = func() { _ = in.Close() }
			} else {
				return finishTransferUpload(u, "failed", map[string]any{"error": "upload temp handle is unavailable"}, http.StatusInternalServerError)
			}
			dstDirRel := filepath.Dir(dstRel)
			if dstDirRel == "" {
				dstDirRel = "."
			}
			if dstDirRel != "." {
				if err := dstRoot.MkdirAll(dstDirRel, 0o755); err != nil {
					closeSrc()
					return finishTransferUpload(u, "failed", map[string]any{"error": "mkdir failed: " + err.Error()}, http.StatusInternalServerError)
				}
			}
			stageFile, stageRel, err := createTempInRoot(dstRoot, dstDirRel, ".node-transfer-stage-", 0o600)
			if err != nil {
				closeSrc()
				return finishTransferUpload(u, "failed", map[string]any{"error": "create stage file failed: " + err.Error()}, http.StatusInternalServerError)
			}
			_, copyErr := io.Copy(stageFile, src)
			closeSrc()
			if copyErr != nil {
				_ = stageFile.Close()
				_ = dstRoot.Remove(stageRel)
				return finishTransferUpload(u, "failed", map[string]any{"error": "stage copy failed: " + copyErr.Error()}, http.StatusInternalServerError)
			}
			if err := applyUploadMetadata(dstRoot, stageFile, "", u); err != nil {
				_ = stageFile.Close()
				_ = dstRoot.Remove(stageRel)
				return finishTransferUpload(u, "failed", map[string]any{"error": err.Error()}, http.StatusInternalServerError)
			}
			commitErr = commitTempFileInRoot(dstRoot, stageFile, stageRel, dstRel, u.path)
			if commitErr != nil {
				var ce *atomicCommitError
				if !errors.As(commitErr, &ce) || !ce.Published {
					_ = dstRoot.Remove(stageRel)
				}
			}
		}
	} else {
		if err := applyUploadMetadata(nil, u.f, u.tmp, u); err != nil {
			return finishTransferUpload(u, "failed", map[string]any{"error": err.Error()}, http.StatusInternalServerError)
		}
		commitErr = commitTempFile(u.f, u.tmp, u.path)
	}
	if commitErr != nil {
		state := "failed"
		var commitErrTyped *atomicCommitError
		if errors.As(commitErr, &commitErrTyped) && commitErrTyped.Published {
			state = "unknown"
		}
		return finishTransferUpload(u, state, map[string]any{"error": "commit failed: " + commitErr.Error(), "status": state}, http.StatusInternalServerError)
	}
	return finishTransferUpload(u, "succeeded", map[string]any{"path": u.path, "bytes": u.total, "sha256": u.sha256}, http.StatusOK)
}

func handleTransferUploadAbort(b reqBody) (map[string]any, int) {
	return handleTransferUploadAbortWithConfig(nil, b)
}

func handleTransferUploadAbortWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	cleanupExpiredTransfersWithConfig(cfg)
	if b.UploadId == nil {
		return map[string]any{"error": "uploadId is required"}, http.StatusBadRequest
	}
	u := cfg.runtimeState().uploads.Get(*b.UploadId)
	if u == nil {
		return map[string]any{"error": "unknown upload: " + *b.UploadId}, http.StatusNotFound
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.closed {
		if u.terminalResult != nil {
			return settleTransferUpload(u)
		}
		return map[string]any{"error": "upload is closed"}, http.StatusGone
	}
	return finishTransferUpload(u, "canceled", map[string]any{"aborted": true, "uploadId": *b.UploadId}, http.StatusOK)
}

// Keeping admission in one function makes the pre-allocation window obey the
// same command gate as reconciliation. Allocation is injected for fault tests.
func startJournaledTransferUpload(cfg *config, b reqBody, allocate func(reqBody) (map[string]any, int)) (map[string]any, int) {
	if cfg.journal != nil && b.CommandId != nil {
		unlock := cfg.journal.lockTransferCommand(strings.TrimSpace(*b.CommandId))
		defer unlock()
	}
	h, beginPayload, beginStatus := commandJournalBegin(cfg, b, "transfer-upload")
	if beginPayload != nil {
		// A resume means a lost /start response: re-attach to the live
		// transfer-upload session by commandId and return its existing
		// uploadId (plus the byte ranges already received) so the Gateway
		// resumes parts instead of creating a second tmp file. If the
		// in-memory session has vanished (restart), instruct the caller to
		// reconcile instead of starting a second upload.
		if beginPayload["resumed"] == true {
			if u := findTransferUploadByCommandWithConfig(cfg, strings.TrimSpace(*b.CommandId)); u != nil {
				return resumeTransferUploadPayload(u), http.StatusOK
			}
			return resumeUploadReconcile("transfer-upload"), http.StatusConflict
		}
		return beginPayload, beginStatus
	}
	res, status := allocate(b)
	if status == http.StatusOK && h != nil {
		id, _ := res["uploadId"].(string)
		u := cfg.runtimeState().uploads.Get(id)
		if u == nil {
			status = http.StatusInternalServerError
			res = map[string]any{"error": "transfer upload journal binding failed"}
		} else {
			u.mu.Lock()
			closed := u.closed
			if !closed {
				u.journal = h
				u.journalDB = cfg.journal
			}
			u.mu.Unlock()
			if !closed {
				cfg.runtimeState().uploads.BindCommand(id, h.commandID, u)
			}
		}
	}
	if status != http.StatusOK {
		if err := commandJournalFinish(cfg, h, "failed", res, nil, false, journalErrorText(res)); err != nil {
			return journalFinishFailure(err, res)
		}
	}
	return res, status
}
