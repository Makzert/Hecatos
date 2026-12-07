package main

import (
	"path/filepath"
	"runtime"
	"strings"
	"sync"
)

type pathWriteLock struct {
	mu   sync.Mutex
	refs int
}

type writeLockRegistry struct {
	mu    sync.Mutex
	locks map[string]*pathWriteLock
}

func newWriteLockRegistry() *writeLockRegistry {
	return &writeLockRegistry{locks: make(map[string]*pathWriteLock)}
}

func (r *writeLockRegistry) LockKey(key string) func() {
	r.mu.Lock()
	lock := r.locks[key]
	if lock == nil {
		lock = &pathWriteLock{}
		r.locks[key] = lock
	}
	lock.refs++
	r.mu.Unlock()

	lock.mu.Lock()
	return func() {
		lock.mu.Unlock()
		r.mu.Lock()
		lock.refs--
		if lock.refs == 0 {
			delete(r.locks, key)
		}
		r.mu.Unlock()
	}
}

func (r *writeLockRegistry) HasLock(key string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	_, exists := r.locks[key]
	return exists
}

func writeLockKeyForOS(goos, path string) string {
	clean := filepath.Clean(path)
	if goos == "windows" || goos == "darwin" {
		return strings.ToLower(clean)
	}
	return clean
}

func lockWriteKeyWithConfig(cfg *config, key string) func() {
	return cfg.runtimeState().writeLocks.LockKey(key)
}

func lockWriteKey(key string) func() {
	return lockWriteKeyWithConfig(nil, key)
}

// lockWritePathWithConfig serializes writes to the same path within cfg's
// runtime state (or defaultRuntimeState when cfg is nil). Atomic rename
// protects readers, while this lock prevents two node-agent requests
// (especially concurrent read-modify-write edits) from clobbering each other.
func lockWritePathWithConfig(cfg *config, path string) func() {
	return lockWriteKeyWithConfig(cfg, writeLockKeyForOS(runtime.GOOS, path))
}

func lockWritePath(path string) func() {
	return lockWritePathWithConfig(nil, path)
}

// lockTwoWritePathsWithConfig acquires write locks for both paths in canonical
// key order to prevent ABBA deadlocks (and locks only once when both normalize
// to the same key on case-insensitive OSes).
func lockTwoWritePathsWithConfig(cfg *config, a, b string) func() {
	ka := writeLockKeyForOS(runtime.GOOS, a)
	kb := writeLockKeyForOS(runtime.GOOS, b)
	if ka == kb {
		return lockWriteKeyWithConfig(cfg, ka)
	}
	if ka > kb {
		ka, kb = kb, ka
	}
	unlockFirst := lockWriteKeyWithConfig(cfg, ka)
	unlockSecond := lockWriteKeyWithConfig(cfg, kb)
	return func() {
		unlockSecond()
		unlockFirst()
	}
}

func lockTwoWritePaths(a, b string) func() {
	return lockTwoWritePathsWithConfig(nil, a, b)
}
