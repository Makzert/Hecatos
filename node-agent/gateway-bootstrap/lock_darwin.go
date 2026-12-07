//go:build darwin

package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	darwinMaxProbeSockBytes = 100
	darwinMaxReapDepth      = 8
	darwinProbeTimeout      = 500 * time.Millisecond
)

type darwinLockRecord struct {
	ID   string `json:"id"`
	PID  int    `json:"pid"`
	Sock string `json:"sock"`
}

type darwinLockStatus int

const (
	darwinLockMissing darwinLockStatus = iota
	darwinLockAlive
	darwinLockDead
	darwinLockInvalid
)

func randomHex(nBytes int) (string, error) {
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

func isValidLockID(id string) bool {
	if len(id) < 8 || len(id) > 64 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		isHex := (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F') || c == '-'
		if !isHex {
			return false
		}
	}
	return true
}

func isProbeSockBasename(base string) bool {
	// ".ul-" (4) + 8 lowercase hex chars + ".sock" (5) = 17 bytes.
	if len(base) != 17 || !strings.HasPrefix(base, ".ul-") || !strings.HasSuffix(base, ".sock") {
		return false
	}
	mid := base[4:12]
	for i := 0; i < len(mid); i++ {
		c := mid[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func asciiLowerDarwinPath(p string) string {
	cleaned := filepath.Clean(p)
	var b strings.Builder
	b.Grow(len(cleaned))
	for i := 0; i < len(cleaned); i++ {
		c := cleaned[i]
		if c >= 'A' && c <= 'Z' {
			c += 'a' - 'A'
		}
		b.WriteByte(c)
	}
	return b.String()
}

func isAllowedProbeSock(sockPath, canonicalTargetDir string) bool {
	if sockPath == "" || !strings.HasPrefix(sockPath, "/") || strings.ContainsRune(sockPath, 0) {
		return false
	}
	dir := filepath.Dir(sockPath)
	base := filepath.Base(sockPath)
	if !isProbeSockBasename(base) {
		return false
	}
	if filepath.Clean(sockPath) != sockPath || filepath.Join(dir, base) != sockPath {
		return false
	}
	lowerDir := asciiLowerDarwinPath(dir)
	return lowerDir == asciiLowerDarwinPath(canonicalTargetDir) || lowerDir == "/tmp" || lowerDir == "/private/tmp"
}

func selectProbeSockPath(canonicalTargetDir, hex8 string) string {
	candidate := filepath.Join(canonicalTargetDir, ".ul-"+hex8+".sock")
	if len(candidate) <= darwinMaxProbeSockBytes {
		return candidate
	}
	return "/tmp/.ul-" + hex8 + ".sock"
}

func startDarwinProbeListener(canonicalTargetDir string) (net.Listener, string, error) {
	var lastErr error
	for attempt := 0; attempt < 5; attempt++ {
		hex8, err := randomHex(4)
		if err != nil {
			return nil, "", err
		}
		sockPath := selectProbeSockPath(canonicalTargetDir, hex8)
		ln, err := net.Listen("unix", sockPath)
		if err == nil {
			_ = os.Chmod(sockPath, 0o600)
			// Keep the Unix socket backlog at 0 while holding the lock.
			go func() {
				for {
					conn, acceptErr := ln.Accept()
					if acceptErr != nil {
						return
					}
					_ = conn.Close()
				}
			}()
			return ln, sockPath, nil
		}
		lastErr = err
		if !errors.Is(err, syscall.EADDRINUSE) {
			return nil, "", err
		}
	}
	return nil, "", lastErr
}

func tryAcquireDarwinFileLock(destPath, canonicalTargetDir string) (func(), bool, error) {
	id, err := randomHex(16)
	if err != nil {
		return nil, false, err
	}
	ln, sockPath, err := startDarwinProbeListener(canonicalTargetDir)
	if err != nil {
		return nil, false, err
	}
	cleanupSock := func() {
		_ = ln.Close()
		_ = os.Remove(sockPath)
	}

	payload, err := json.Marshal(darwinLockRecord{
		ID:   id,
		PID:  os.Getpid(),
		Sock: sockPath,
	})
	if err != nil {
		cleanupSock()
		return nil, false, err
	}
	payload = append(payload, '\n')

	tmpPath := filepath.Join(canonicalTargetDir, ".ul-tmp-"+id)
	f, err := os.OpenFile(tmpPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		cleanupSock()
		return nil, false, err
	}
	if _, err := f.Write(payload); err != nil {
		_ = f.Close()
		_ = os.Remove(tmpPath)
		cleanupSock()
		return nil, false, err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmpPath)
		cleanupSock()
		return nil, false, err
	}

	linkErr := os.Link(tmpPath, destPath)
	_ = os.Remove(tmpPath)
	if linkErr != nil {
		cleanupSock()
		if errors.Is(linkErr, os.ErrExist) || errors.Is(linkErr, syscall.EEXIST) {
			return nil, true, nil
		}
		return nil, false, linkErr
	}

	var once sync.Once
	unlock := func() {
		once.Do(func() {
			// Always unlink the lock file BEFORE closing/removing the probe socket.
			_ = os.Remove(destPath)
			_ = ln.Close()
			_ = os.Remove(sockPath)
		})
	}
	return unlock, false, nil
}

func readDarwinLockRecord(path string) (darwinLockRecord, bool, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return darwinLockRecord{}, false, nil
		}
		return darwinLockRecord{}, false, err
	}
	var rec darwinLockRecord
	if err := json.Unmarshal(data, &rec); err != nil {
		return darwinLockRecord{}, true, fmt.Errorf("invalid lock metadata in %s: %w", path, err)
	}
	if !isValidLockID(rec.ID) || rec.PID <= 0 || rec.Sock == "" {
		return darwinLockRecord{}, true, fmt.Errorf("invalid lock record fields in %s", path)
	}
	return rec, true, nil
}

func inspectDarwinLock(lockPath, canonicalTargetDir string, state *osLockProbeState) (darwinLockStatus, darwinLockRecord, error) {
	rec, exists, err := readDarwinLockRecord(lockPath)
	if !exists {
		if state != nil {
			delete(state.verifiedAlive, lockPath)
		}
		return darwinLockMissing, darwinLockRecord{}, nil
	}
	if err != nil {
		return darwinLockInvalid, darwinLockRecord{}, err
	}

	// Step 1: check process liveness via kill(pid, 0) first.
	killErr := syscall.Kill(rec.PID, 0)
	if errors.Is(killErr, syscall.ESRCH) {
		if state != nil {
			delete(state.verifiedAlive, lockPath)
		}
		return darwinLockDead, rec, nil
	}
	if killErr != nil && !errors.Is(killErr, syscall.EPERM) {
		return darwinLockAlive, rec, nil
	}

	// Step 2: if already verified alive for this lock id, never re-probe socket.
	if state != nil && state.verifiedAlive[lockPath] == rec.ID {
		return darwinLockAlive, rec, nil
	}

	// Step 3: validate probe socket path before dialing.
	if !isAllowedProbeSock(rec.Sock, canonicalTargetDir) {
		return darwinLockInvalid, rec, fmt.Errorf("refusing untrusted probe socket path %q in %s", rec.Sock, lockPath)
	}

	// Step 4: probe connect(sock) at most once per observed lock id.
	conn, dialErr := net.DialTimeout("unix", rec.Sock, darwinProbeTimeout)
	if dialErr == nil {
		_ = conn.Close()
		if state != nil {
			state.verifiedAlive[lockPath] = rec.ID
		}
		return darwinLockAlive, rec, nil
	}
	if errors.Is(dialErr, syscall.ECONNREFUSED) || errors.Is(dialErr, syscall.ENOENT) || os.IsNotExist(dialErr) {
		if state != nil {
			delete(state.verifiedAlive, lockPath)
		}
		return darwinLockDead, rec, nil
	}

	// Never reap on connect timeout or transient/permission errors.
	return darwinLockAlive, rec, nil
}

func removeValidatedProbeSock(sockPath, canonicalTargetDir string) {
	if !isAllowedProbeSock(sockPath, canonicalTargetDir) {
		return
	}
	info, err := os.Lstat(sockPath)
	if err != nil {
		return
	}
	if info.Mode()&os.ModeSocket == 0 {
		return
	}
	_ = os.Remove(sockPath)
}

func reapDarwinDeadLock(targetLockPath string, deadRec darwinLockRecord, lockBase, canonicalTargetDir string, state *osLockProbeState, depth int) (bool, error) {
	if depth >= darwinMaxReapDepth || !isValidLockID(deadRec.ID) {
		return false, nil
	}
	reapPath := lockBase + ".reap." + deadRec.ID
	for attempt := 0; attempt < 2; attempt++ {
		releaseReap, existed, err := tryAcquireDarwinFileLock(reapPath, canonicalTargetDir)
		if err != nil {
			return false, err
		}
		if !existed {
			defer releaseReap()
			curRec, stillExists, readErr := readDarwinLockRecord(targetLockPath)
			if readErr != nil {
				return false, readErr
			}
			if !stillExists || curRec.ID != deadRec.ID {
				return true, nil
			}
			_ = os.Remove(targetLockPath)
			removeValidatedProbeSock(curRec.Sock, canonicalTargetDir)
			return true, nil
		}

		status, reaperRec, inspErr := inspectDarwinLock(reapPath, canonicalTargetDir, state)
		if inspErr != nil {
			return false, inspErr
		}
		switch status {
		case darwinLockMissing:
			continue
		case darwinLockAlive:
			return false, nil
		case darwinLockDead:
			reaped, recErr := reapDarwinDeadLock(reapPath, reaperRec, lockBase, canonicalTargetDir, state, depth+1)
			if recErr != nil {
				return false, recErr
			}
			if reaped {
				continue
			}
			return false, nil
		default:
			return false, nil
		}
	}
	return false, nil
}

func tryAcquireOSLock(_ string, canonicalTarget, lockBase string, state *osLockProbeState) (func(), bool, error) {
	if lockBase == "" {
		lockBase = canonicalTarget
	}
	canonicalTargetDir, err := filepath.EvalSymlinks(filepath.Dir(lockBase))
	if err != nil {
		return nil, false, err
	}
	lockBase = filepath.Join(canonicalTargetDir, filepath.Base(lockBase))
	lockFile := darwinLockFilePath(lockBase)

	// Fast path when uncontended: only bind a probe socket + create a temp file
	// if the lock file does not already exist. Contended waiters inspect the
	// existing lock first, eliminating socket/temp-file churn and waiter orphan leaks.
	if _, statErr := os.Lstat(lockFile); os.IsNotExist(statErr) {
		unlock, existed, err := tryAcquireDarwinFileLock(lockFile, canonicalTargetDir)
		if err != nil {
			return nil, false, err
		}
		if !existed {
			return unlock, false, nil
		}
	}

	status, rec, err := inspectDarwinLock(lockFile, canonicalTargetDir, state)
	if err != nil {
		return nil, false, err
	}
	switch status {
	case darwinLockMissing:
		unlock, existed, err := tryAcquireDarwinFileLock(lockFile, canonicalTargetDir)
		if err != nil {
			return nil, false, err
		}
		if !existed {
			return unlock, false, nil
		}
		return nil, true, nil
	case darwinLockDead:
		reaped, err := reapDarwinDeadLock(lockFile, rec, lockBase, canonicalTargetDir, state, 0)
		if err != nil {
			return nil, false, err
		}
		if reaped {
			unlock, existed, err := tryAcquireDarwinFileLock(lockFile, canonicalTargetDir)
			if err != nil {
				return nil, false, err
			}
			if !existed {
				return unlock, false, nil
			}
		}
		return nil, true, nil
	default:
		return nil, true, nil
	}
}
