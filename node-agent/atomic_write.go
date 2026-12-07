package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const (
	staleAtomicTempAge        = 24 * time.Hour
	staleAtomicCleanupMaxDirs = 1024
)

var (
	staleAtomicCleanupInterval = 10 * time.Minute
	staleAtomicCleanupMu       sync.Mutex
	staleAtomicCleanupSeen     = map[string]time.Time{}
)

// shouldCleanupStaleAtomicTemps throttles O(N) directory scans on hot write paths
// so repeated writes to the same directory scan at most once per interval.
func shouldCleanupStaleAtomicTemps(dir string, now time.Time) bool {
	clean := filepath.Clean(dir)
	staleAtomicCleanupMu.Lock()
	defer staleAtomicCleanupMu.Unlock()
	if staleAtomicCleanupInterval <= 0 {
		return true
	}
	if last, ok := staleAtomicCleanupSeen[clean]; ok && now.Sub(last) < staleAtomicCleanupInterval {
		return false
	}
	if len(staleAtomicCleanupSeen) >= staleAtomicCleanupMaxDirs {
		clear(staleAtomicCleanupSeen)
	}
	staleAtomicCleanupSeen[clean] = now
	return true
}

// cleanupStaleTemps removes only old, regular files matching prefix created in
// dir. A crash can leave one behind; cleanup is best-effort and never affects
// the destination file or makes an operation fail.
func cleanupStaleTemps(dir, prefix string, maxAge time.Duration, throttle bool) {
	if throttle && !shouldCleanupStaleAtomicTemps(dir, time.Now()) {
		return
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-maxAge)
	for _, entry := range entries {
		if !strings.HasPrefix(entry.Name(), prefix) {
			continue
		}
		info, err := entry.Info()
		if err != nil || !info.Mode().IsRegular() || info.ModTime().After(cutoff) {
			continue
		}
		_ = os.Remove(filepath.Join(dir, entry.Name()))
	}
}

// atomicWriteFile writes data to a temporary file in the target directory,
// flushes it, and replaces path with a single rename operation. Readers see
// either the old file or the complete new file, never a partially written one.
// The existing regular file's permission bits are preserved.
func atomicWriteFile(path string, data []byte, defaultPerm os.FileMode, expectedSha256 string) error {
	perm := defaultPerm
	if info, err := os.Stat(path); err == nil {
		if info.Mode().IsRegular() {
			perm = info.Mode().Perm()
		}
	} else if !os.IsNotExist(err) {
		return fmt.Errorf("stat target: %w", err)
	}
	acl, err := captureACL(path)
	if err != nil {
		if os.IsNotExist(err) {
			acl = aclSnapshot{}
		} else {
			return fmt.Errorf("capture target ACL: %w", err)
		}
	}
	xattrs, err := captureXattrs(path)
	if err != nil {
		if os.IsNotExist(err) {
			xattrs = xattrSnapshot{}
		} else {
			return fmt.Errorf("capture target extended attributes: %w", err)
		}
	}

	dir := filepath.Dir(path)
	cleanupStaleTemps(dir, ".node-agent-tmp-", staleAtomicTempAge, true)
	tmp, err := os.CreateTemp(dir, ".node-agent-tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer func() {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
	}()
	if n, err := tmp.Write(data); err != nil {
		return err
	} else if n != len(data) {
		return io.ErrShortWrite
	}
	// Keep the temporary file private while it contains incomplete content;
	// apply the destination mode only immediately before the commit.
	if err := tmp.Chmod(perm); err != nil {
		return err
	}
	if err := checkExpectedSha256(path, expectedSha256); err != nil {
		return err
	}
	if err := applyXattrs(tmpPath, xattrs); err != nil {
		return fmt.Errorf("apply target extended attributes: %w", err)
	}
	if err := applyACL(tmpPath, acl); err != nil {
		return fmt.Errorf("apply target ACL: %w", err)
	}
	if err := commitTempFile(tmp, tmpPath, path); err != nil {
		return err
	}
	tmpPath = ""
	return nil
}

// commitTempFile makes a fully written temporary file visible at target. The
// file is synced before rename, and the parent directory is synced afterward
// where the platform supports it, so the rename survives a crash as well as
// being atomic for concurrent readers.
type atomicCommitError struct {
	err       error
	Published bool
	Path      string // actual replaced file, including a child of a recursive copy
}

func (e *atomicCommitError) Error() string { return e.err.Error() }
func (e *atomicCommitError) Unwrap() error { return e.err }

func commitTempFile(file *os.File, tmpPath, targetPath string) error {
	return commitTempFileWithDirectorySync(file, tmpPath, targetPath, syncDirectory)
}

func commitTempFileWithDirectorySync(file *os.File, tmpPath, targetPath string, syncDir func(string) error) error {
	if err := file.Sync(); err != nil {
		return fmt.Errorf("sync temp file: %w", err)
	}
	if err := file.Close(); err != nil {
		return fmt.Errorf("close temp file: %w", err)
	}
	if err := replaceFile(tmpPath, targetPath); err != nil {
		return fmt.Errorf("replace target: %w", err)
	}
	if err := syncDir(filepath.Dir(targetPath)); err != nil {
		return &atomicCommitError{err: fmt.Errorf("sync parent directory: %w", err), Published: true, Path: targetPath}
	}
	return nil
}

// copyFile copies through the same atomic commit path used by /write. This
// keeps /fs/cp and self-update staging from exposing a truncated destination.
func copyFile(src, dst string) error {
	return copyFileWithConfig(nil, src, dst)
}

func copyFileWithConfig(cfg *config, src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()

	st, err := in.Stat()
	if err != nil {
		return err
	}
	if !st.Mode().IsRegular() {
		return fmt.Errorf("source is not a regular file: %s", src)
	}
	unlock := lockWritePathWithConfig(cfg, dst)
	defer unlock()
	acl, err := captureACL(src)
	if err != nil {
		return fmt.Errorf("capture source ACL: %w", err)
	}
	xattrs, err := captureXattrs(src)
	if err != nil {
		return fmt.Errorf("capture source extended attributes: %w", err)
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return err
	}

	cleanupStaleTemps(filepath.Dir(dst), ".node-agent-tmp-", staleAtomicTempAge, true)
	tmp, err := os.CreateTemp(filepath.Dir(dst), ".node-agent-tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer func() {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
	}()
	if _, err := io.Copy(tmp, in); err != nil {
		return err
	}
	if err := tmp.Chmod(st.Mode().Perm()); err != nil {
		return err
	}
	if err := applyXattrs(tmpPath, xattrs); err != nil {
		return fmt.Errorf("apply source extended attributes: %w", err)
	}
	if err := applyACL(tmpPath, acl); err != nil {
		return fmt.Errorf("apply source ACL: %w", err)
	}
	if err := commitTempFile(tmp, tmpPath, dst); err != nil {
		return err
	}
	tmpPath = ""
	return nil
}

func cleanupStaleTempsInRoot(root *os.Root, dirRel, dirAbs, prefix string, maxAge time.Duration, throttle bool) {
	if throttle && !shouldCleanupStaleAtomicTemps(dirAbs, time.Now()) {
		return
	}
	if dirRel == "" {
		dirRel = "."
	}
	dirFile, err := root.Open(dirRel)
	if err != nil {
		return
	}
	entries, err := dirFile.ReadDir(-1)
	_ = dirFile.Close()
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-maxAge)
	for _, entry := range entries {
		if !strings.HasPrefix(entry.Name(), prefix) {
			continue
		}
		entryRel := joinRootRel(dirRel, entry.Name())
		info, err := root.Lstat(entryRel)
		if err != nil || !info.Mode().IsRegular() || info.ModTime().After(cutoff) {
			continue
		}
		_ = root.Remove(entryRel)
	}
}

func createTempInRoot(root *os.Root, dirRel, prefix string, perm os.FileMode) (*os.File, string, error) {
	for i := 0; i < 16; i++ {
		name := prefix + randHex(8)
		tmpRel := joinRootRel(dirRel, name)
		f, err := root.OpenFile(tmpRel, os.O_CREATE|os.O_EXCL|os.O_RDWR, perm)
		if err == nil {
			return f, tmpRel, nil
		}
		if !os.IsExist(err) {
			return nil, "", err
		}
	}
	return nil, "", fmt.Errorf("create temp file in root: too many collisions")
}

func syncDirectoryInRoot(root *os.Root, dirRel string) error {
	if runtime.GOOS == "windows" {
		return nil
	}
	if dirRel == "" {
		dirRel = "."
	}
	dir, err := root.Open(dirRel)
	if err != nil {
		return err
	}
	defer dir.Close()
	if err := dir.Sync(); err != nil {
		// Some filesystems do not support fsync on directories; mirror syncDirectory semantics.
		if isUnsupportedDirSyncError(err) {
			return nil
		}
		return err
	}
	return nil
}

func commitTempFileInRoot(root *os.Root, file *os.File, tmpRel, targetRel, fullAbs string) error {
	dirRel := filepath.Dir(targetRel)
	if dirRel == "" {
		dirRel = "."
	}
	return commitTempFileInRootWithDirectorySync(root, file, tmpRel, targetRel, fullAbs, func(string) error {
		return syncDirectoryInRoot(root, dirRel)
	})
}

func commitTempFileInRootWithDirectorySync(root *os.Root, file *os.File, tmpRel, targetRel, fullAbs string, syncDir func(string) error) error {
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return fmt.Errorf("sync temp file: %w", err)
	}
	if err := file.Close(); err != nil {
		return fmt.Errorf("close temp file: %w", err)
	}
	if err := renameInRootWithRetry(root, tmpRel, targetRel); err != nil {
		return fmt.Errorf("replace target: %w", err)
	}
	if err := syncDir(filepath.Dir(fullAbs)); err != nil {
		return &atomicCommitError{err: fmt.Errorf("sync parent directory: %w", err), Published: true, Path: fullAbs}
	}
	return nil
}

// atomicWriteFileInRoot mirrors atomicWriteFile while confining every file
// creation, hash check, directory creation, and atomic rename to root.
func atomicWriteFileInRoot(root *os.Root, rel, fullAbs string, data []byte, defaultPerm os.FileMode, expectedSha256 string) error {
	perm := defaultPerm
	if info, err := root.Lstat(rel); err == nil {
		if isLink, lerr := isRootLinkOrJunction(root, rel, info); lerr != nil || isLink {
			return fmt.Errorf("%w: symlinks are not permitted under --root (%s)", errPathForbidden, fullAbs)
		}
		if info.Mode().IsRegular() {
			perm = info.Mode().Perm()
		}
	} else if !os.IsNotExist(err) {
		return fmt.Errorf("stat target: %w", err)
	}
	acl, err := captureACLInRoot(root, rel)
	if err != nil {
		if os.IsNotExist(err) {
			acl = aclSnapshot{}
		} else {
			return fmt.Errorf("capture target ACL: %w", err)
		}
	}
	xattrs, err := captureXattrsInRoot(root, rel)
	if err != nil {
		if os.IsNotExist(err) {
			xattrs = xattrSnapshot{}
		} else {
			return fmt.Errorf("capture target extended attributes: %w", err)
		}
	}

	dirRel := filepath.Dir(rel)
	if dirRel == "" {
		dirRel = "."
	}
	if dirRel != "." {
		if err := root.MkdirAll(dirRel, 0o755); err != nil {
			return fmt.Errorf("mkdir failed: %w", err)
		}
	}
	cleanupStaleTempsInRoot(root, dirRel, filepath.Dir(fullAbs), ".node-agent-tmp-", staleAtomicTempAge, true)
	tmp, tmpRel, err := createTempInRoot(root, dirRel, ".node-agent-tmp-", 0o600)
	if err != nil {
		return err
	}
	defer func() {
		if tmp != nil {
			_ = tmp.Close()
		}
		if tmpRel != "" {
			_ = root.Remove(tmpRel)
		}
	}()
	if n, err := tmp.Write(data); err != nil {
		return err
	} else if n != len(data) {
		return io.ErrShortWrite
	}
	if err := tmp.Chmod(perm); err != nil {
		return err
	}
	if err := checkExpectedSha256InRoot(root, rel, fullAbs, expectedSha256); err != nil {
		return err
	}
	if err := applyXattrsFD(tmp, xattrs); err != nil {
		return fmt.Errorf("apply target extended attributes: %w", err)
	}
	if err := applyACLFDInRoot(tmp, acl); err != nil {
		return fmt.Errorf("apply target ACL: %w", err)
	}
	commitErr := commitTempFileInRoot(root, tmp, tmpRel, rel, fullAbs)
	tmp = nil
	if commitErr != nil {
		var pubErr *atomicCommitError
		if errors.As(commitErr, &pubErr) && pubErr.Published {
			tmpRel = ""
		}
		return commitErr
	}
	tmpRel = ""
	return nil
}

// copyFileInRoot copies a regular file from srcAbs to dstAbs confining all I/O
// to the corresponding kernel-pinned *os.Root instances.
func copyFileInRoot(cfg *config, srcAbs, dstAbs string) error {
	dstRoot, dstRel, err := cfg.openRootFor(dstAbs)
	if err != nil {
		return err
	}
	in, err := openInRootNoSymlink(cfg, srcAbs)
	if err != nil {
		return err
	}
	defer in.Close()

	st, err := in.Stat()
	if err != nil {
		return err
	}
	if !st.Mode().IsRegular() {
		return fmt.Errorf("source is not a regular file: %s", srcAbs)
	}
	if dstInfo, derr := dstRoot.Lstat(dstRel); derr == nil {
		if isLink, lerr := isRootLinkOrJunction(dstRoot, dstRel, dstInfo); lerr != nil || isLink {
			return fmt.Errorf("%w: symlinks are not permitted under --root (%s)", errPathForbidden, dstAbs)
		}
	} else if !os.IsNotExist(derr) {
		return fmt.Errorf("stat destination: %w", derr)
	}
	unlock := lockWritePathWithConfig(cfg, dstAbs)
	defer unlock()
	acl, err := captureACLFDInRoot(in)
	if err != nil {
		return fmt.Errorf("capture source ACL: %w", err)
	}
	xattrs, err := captureXattrsFD(in)
	if err != nil {
		return fmt.Errorf("capture source extended attributes: %w", err)
	}
	dstDirRel := filepath.Dir(dstRel)
	if dstDirRel == "" {
		dstDirRel = "."
	}
	if dstDirRel != "." {
		if err := dstRoot.MkdirAll(dstDirRel, 0o755); err != nil {
			return err
		}
	}
	cleanupStaleTempsInRoot(dstRoot, dstDirRel, filepath.Dir(dstAbs), ".node-agent-tmp-", staleAtomicTempAge, true)
	tmp, tmpRel, err := createTempInRoot(dstRoot, dstDirRel, ".node-agent-tmp-", 0o600)
	if err != nil {
		return err
	}
	defer func() {
		if tmp != nil {
			_ = tmp.Close()
		}
		if tmpRel != "" {
			_ = dstRoot.Remove(tmpRel)
		}
	}()
	if _, err := io.Copy(tmp, in); err != nil {
		return err
	}
	if err := tmp.Chmod(st.Mode().Perm()); err != nil {
		return err
	}
	if err := applyXattrsFD(tmp, xattrs); err != nil {
		return fmt.Errorf("apply source extended attributes: %w", err)
	}
	if err := applyACLFDInRoot(tmp, acl); err != nil {
		return fmt.Errorf("apply source ACL: %w", err)
	}
	commitErr := commitTempFileInRoot(dstRoot, tmp, tmpRel, dstRel, dstAbs)
	tmp = nil
	if commitErr != nil {
		var pubErr *atomicCommitError
		if errors.As(commitErr, &pubErr) && pubErr.Published {
			tmpRel = ""
		}
		return commitErr
	}
	tmpRel = ""
	return nil
}
