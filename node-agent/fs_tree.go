package main

import (
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"syscall"
)

func handleFsRm(b reqBody) (map[string]any, int) {
	return handleFsRmWithConfig(nil, b)
}

func handleFsRmWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	if allowlistBlocksUnrootedWrite(cfg) {
		return map[string]any{"error": allowlistUnrootedWriteDeniedMsg}, http.StatusForbidden
	}
	if b.Path == nil {
		return map[string]any{"error": "path is required"}, http.StatusBadRequest
	}
	p, errmsg, status := resolveSafePath(cfg, *b.Path, false)
	if status != 0 {
		return map[string]any{"error": errmsg}, status
	}
	if clean := filepath.Clean(p); filepath.Dir(clean) == clean {
		return map[string]any{"error": "refusing to remove filesystem root: " + clean}, http.StatusBadRequest
	}
	if isConfiguredRootDir(cfg, p) {
		return map[string]any{"error": "refusing to remove configured --root directory"}, http.StatusForbidden
	}
	unlock := lockWritePathWithConfig(cfg, p)
	defer unlock()
	if hasSandboxRoots(cfg) {
		root, rel, rerr := cfg.openRootFor(p)
		if rerr != nil {
			return map[string]any{"error": rerr.Error()}, http.StatusForbidden
		}
		if rel == "." {
			return map[string]any{"error": "refusing to remove configured --root directory"}, http.StatusForbidden
		}
		st, err := root.Lstat(rel)
		if err != nil {
			return map[string]any{"error": fmt.Sprintf("not found: %s", p)}, http.StatusNotFound
		}
		if st.IsDir() && (b.Recursive == nil || !*b.Recursive) {
			return map[string]any{"error": "directory removal requires recursive: true"}, http.StatusBadRequest
		}
		var rmErr error
		if st.IsDir() {
			rmErr = root.RemoveAll(rel)
		} else {
			rmErr = root.Remove(rel)
		}
		if rmErr != nil {
			return map[string]any{"error": "remove failed: " + rmErr.Error()}, http.StatusInternalServerError
		}
		return map[string]any{"removed": true, "path": p}, http.StatusOK
	}
	st, err := os.Lstat(p)
	if err != nil {
		return map[string]any{"error": fmt.Sprintf("not found: %s", p)}, http.StatusNotFound
	}
	if st.IsDir() && (b.Recursive == nil || !*b.Recursive) {
		return map[string]any{"error": "directory removal requires recursive: true"}, http.StatusBadRequest
	}
	if err := os.RemoveAll(p); err != nil {
		return map[string]any{"error": "remove failed: " + err.Error()}, http.StatusInternalServerError
	}
	return map[string]any{"removed": true, "path": p}, http.StatusOK
}

func copyDirWithConfig(cfg *config, src, dst string) error {
	if hasSandboxRoots(cfg) {
		resolvedDst, errmsg, status := resolveSafePath(cfg, dst, true)
		if status != 0 {
			return fmt.Errorf("%w: %s", errPathForbidden, errmsg)
		}
		dst = resolvedDst
	}
	srcAbs, err := absPath(src)
	if err != nil {
		return err
	}
	dstAbs, err := absPath(dst)
	if err != nil {
		return err
	}
	src = srcAbs
	dst = dstAbs
	realSrc, err := evalPathAllowMissing(srcAbs)
	if err != nil {
		return err
	}
	realDst, err := evalPathAllowMissing(dstAbs)
	if err != nil {
		return err
	}
	if isDirInsideSelf(realSrc, realDst, false) {
		return errCopyIntoSelf
	}
	if hasSandboxRoots(cfg) {
		srcRoot, srcRel, rerr := cfg.openRootFor(src)
		if rerr != nil {
			return rerr
		}
		if err := rejectTreeSymlinksInRoot(srcRoot, srcRel, src); err != nil {
			return err
		}
		return copyDirRecursiveInRoot(cfg, src, dst)
	}
	return copyDirRecursiveHost(cfg, src, dst)
}

func copyDirRecursiveInRoot(cfg *config, src, dst string) error {
	resolvedDst, errmsg, status := resolveSafePath(cfg, dst, true)
	if status != 0 {
		return fmt.Errorf("%w: %s", errPathForbidden, errmsg)
	}
	dst = resolvedDst
	srcRoot, srcRel, rerr := cfg.openRootFor(src)
	if rerr != nil {
		return rerr
	}
	dstRoot, dstRel, rerr := cfg.openRootFor(dst)
	if rerr != nil {
		return rerr
	}
	if srcRel != "." {
		st, lerr := srcRoot.Lstat(srcRel)
		if lerr != nil {
			return lerr
		}
		if isLink, jerr := isRootLinkOrJunction(srcRoot, srcRel, st); jerr != nil || isLink {
			return fmt.Errorf("%w: symlinks are not permitted under --root (%s)", errPathForbidden, src)
		}
	}
	if dstRel != "." {
		if dstSt, derr := dstRoot.Lstat(dstRel); derr == nil {
			if isLink, jerr := isRootLinkOrJunction(dstRoot, dstRel, dstSt); jerr != nil || isLink {
				return fmt.Errorf("%w: symlinks are not permitted under --root (%s)", errPathForbidden, dst)
			}
		} else if !os.IsNotExist(derr) {
			return derr
		}
	}
	dirFile, err := srcRoot.Open(srcRel)
	if err != nil {
		return err
	}
	entries, err := dirFile.ReadDir(-1)
	if err != nil {
		_ = dirFile.Close()
		return err
	}
	acl, aclErr := captureACLFDInRoot(dirFile)
	var xattrs xattrSnapshot
	var xattrErr error
	if aclErr == nil {
		xattrs, xattrErr = captureXattrsFD(dirFile)
	}
	_ = dirFile.Close()
	if aclErr != nil {
		return fmt.Errorf("capture directory ACL: %w", aclErr)
	}
	if xattrErr != nil {
		return fmt.Errorf("capture directory extended attributes: %w", xattrErr)
	}
	if dstRel != "." {
		if err := dstRoot.MkdirAll(dstRel, 0o755); err != nil {
			return err
		}
	}
	dstDirFile, err := dstRoot.Open(dstRel)
	if err != nil {
		return err
	}
	applyXattrErr := applyXattrsFD(dstDirFile, xattrs)
	var applyACLErr error
	if applyXattrErr == nil {
		if runtime.GOOS == "windows" {
			applyACLErr = applyACL(dst, acl)
		} else {
			applyACLErr = applyACLFDInRoot(dstDirFile, acl)
		}
	}
	_ = dstDirFile.Close()
	if applyXattrErr != nil {
		return fmt.Errorf("apply directory extended attributes: %w", applyXattrErr)
	}
	if applyACLErr != nil {
		return fmt.Errorf("apply directory ACL: %w", applyACLErr)
	}
	for _, e := range entries {
		s := filepath.Join(src, e.Name())
		d := filepath.Join(dst, e.Name())
		childSrcRel := joinRootRel(srcRel, e.Name())
		info, ierr := srcRoot.Lstat(childSrcRel)
		if ierr != nil {
			return ierr
		}
		isLink, rerr := isRootLinkOrJunction(srcRoot, childSrcRel, info)
		if rerr != nil {
			return fmt.Errorf("%w: cannot inspect symlink %q: %v", errPathForbidden, s, rerr)
		}
		switch {
		case isLink:
			return fmt.Errorf("%w: symlinks are not permitted under --root (%s)", errPathForbidden, s)
		case info.IsDir():
			if err := copyDirRecursiveInRoot(cfg, s, d); err != nil {
				return err
			}
		case info.Mode().IsRegular():
			resolvedD, errmsg, status := resolveSafePath(cfg, d, true)
			if status != 0 {
				return fmt.Errorf("%w: %s", errPathForbidden, errmsg)
			}
			if err := copyFileInRoot(cfg, s, resolvedD); err != nil {
				return err
			}
		}
	}
	return nil
}

func copyDirRecursiveHost(cfg *config, src, dst string) error {
	entries, err := os.ReadDir(src)
	if err != nil {
		return err
	}
	acl, err := captureACL(src)
	if err != nil {
		return fmt.Errorf("capture directory ACL: %w", err)
	}
	xattrs, err := captureXattrs(src)
	if err != nil {
		return fmt.Errorf("capture directory extended attributes: %w", err)
	}
	if err := os.MkdirAll(dst, 0o755); err != nil {
		return err
	}
	if err := applyXattrs(dst, xattrs); err != nil {
		return fmt.Errorf("apply directory extended attributes: %w", err)
	}
	if err := applyACL(dst, acl); err != nil {
		return fmt.Errorf("apply directory ACL: %w", err)
	}
	for _, e := range entries {
		s := filepath.Join(src, e.Name())
		d := filepath.Join(dst, e.Name())
		info, ierr := os.Lstat(s)
		if ierr != nil {
			return ierr
		}
		isLink, rerr := isLinkOrJunction(s, info)
		if rerr != nil {
			return fmt.Errorf("%w: cannot inspect symlink %q: %v", errPathForbidden, s, rerr)
		}
		switch {
		case isLink:
			target, err := os.Readlink(s)
			if err != nil {
				return err
			}
			if err := os.Symlink(target, d); err != nil && !os.IsExist(err) {
				return err
			}
		case info.IsDir():
			if err := copyDirRecursiveHost(cfg, s, d); err != nil {
				return err
			}
		case info.Mode().IsRegular():
			if err := copyFileWithConfig(cfg, s, d); err != nil {
				return err
			}
		}
	}
	return nil
}

func handleFsMv(b reqBody) (map[string]any, int) {
	return handleFsMvWithConfig(nil, b)
}

func handleFsMvWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	return handleFsMvInternal(cfg, b, os.Rename, os.Remove, os.RemoveAll, true)
}

func handleFsMvWithOps(b reqBody, rename func(string, string) error, remove, removeAll func(string) error) (map[string]any, int) {
	return handleFsMvInternal(nil, b, rename, remove, removeAll, false)
}

func handleFsMvWithOpsAndConfig(cfg *config, b reqBody, rename func(string, string) error, remove, removeAll func(string) error) (map[string]any, int) {
	return handleFsMvInternal(cfg, b, rename, remove, removeAll, false)
}

func handleFsMvInternal(cfg *config, b reqBody, rename func(string, string) error, remove, removeAll func(string) error, useDefaultRootOps bool) (map[string]any, int) {
	if allowlistBlocksUnrootedWrite(cfg) {
		return map[string]any{"error": allowlistUnrootedWriteDeniedMsg}, http.StatusForbidden
	}
	if b.Src == nil || b.Dst == nil {
		return map[string]any{"error": "src and dst are required"}, http.StatusBadRequest
	}
	src, errmsg, status := resolveSafePath(cfg, *b.Src, false)
	if status != 0 {
		return map[string]any{"error": errmsg}, status
	}
	dst, errmsg, status := resolveSafePath(cfg, *b.Dst, false)
	if status != 0 {
		return map[string]any{"error": errmsg}, status
	}
	if clean := filepath.Clean(src); filepath.Dir(clean) == clean {
		return map[string]any{"error": "refusing to move filesystem root: " + clean}, http.StatusBadRequest
	}
	if isConfiguredRootDir(cfg, src) {
		return map[string]any{"error": "refusing to move configured --root directory"}, http.StatusForbidden
	}
	if isConfiguredRootDir(cfg, dst) {
		return map[string]any{"error": "refusing to overwrite configured --root directory"}, http.StatusForbidden
	}
	unlockBoth := lockTwoWritePathsWithConfig(cfg, src, dst)
	lockedBoth := true
	releaseBoth := func() {
		if lockedBoth {
			lockedBoth = false
			unlockBoth()
		}
	}
	defer releaseBoth()
	var srcRoot, dstRoot *os.Root
	var srcRel, dstRel string
	var srcInfo os.FileInfo
	var err error
	if hasSandboxRoots(cfg) {
		var rerr error
		srcRoot, srcRel, rerr = cfg.openRootFor(src)
		if rerr != nil {
			return map[string]any{"error": rerr.Error()}, http.StatusForbidden
		}
		dstRoot, dstRel, rerr = cfg.openRootFor(dst)
		if rerr != nil {
			return map[string]any{"error": rerr.Error()}, http.StatusForbidden
		}
		if srcRel == "." {
			return map[string]any{"error": "refusing to move configured --root directory"}, http.StatusForbidden
		}
		if dstRel == "." {
			return map[string]any{"error": "refusing to overwrite configured --root directory"}, http.StatusForbidden
		}
		srcInfo, err = srcRoot.Lstat(srcRel)
	} else {
		srcInfo, err = os.Lstat(src)
	}
	if err != nil {
		return map[string]any{"error": fmt.Sprintf("not found: %s", src)}, http.StatusNotFound
	}
	var srcIsLink bool
	var srcLinkErr error
	if srcRoot != nil {
		srcIsLink, srcLinkErr = isRootLinkOrJunction(srcRoot, srcRel, srcInfo)
	} else {
		srcIsLink, srcLinkErr = isLinkOrJunction(src, srcInfo)
	}
	if srcLinkErr != nil {
		if hasSandboxRoots(cfg) {
			return map[string]any{"error": fmt.Sprintf("cannot inspect source %q: %v", src, srcLinkErr)}, http.StatusForbidden
		}
		return map[string]any{"error": "move failed: " + srcLinkErr.Error()}, http.StatusInternalServerError
	}
	if !srcIsLink && srcInfo.IsDir() {
		realSrc, rErr1 := evalPathAllowMissing(src)
		realDst, rErr2 := evalPathAllowMissing(dst)
		if rErr1 == nil && rErr2 == nil && isDirInsideSelf(realSrc, realDst, true) {
			return map[string]any{"error": errCopyIntoSelf.Error()}, http.StatusBadRequest
		}
	}
	if hasSandboxRoots(cfg) {
		if dstInfo, derr := dstRoot.Lstat(dstRel); derr == nil {
			if dstIsLink, rerr := isRootLinkOrJunction(dstRoot, dstRel, dstInfo); rerr != nil || dstIsLink {
				return map[string]any{"error": "symlinks are not permitted under --root: " + dst}, http.StatusForbidden
			}
		}
		if verr := rejectTreeSymlinksInRoot(srcRoot, srcRel, src); verr != nil {
			if errors.Is(verr, errPathForbidden) {
				return map[string]any{"error": verr.Error()}, http.StatusForbidden
			}
			return map[string]any{"error": "move failed: " + verr.Error()}, http.StatusInternalServerError
		}
		dstDirRel := filepath.Dir(dstRel)
		if dstDirRel != "." && dstDirRel != "" {
			if err := dstRoot.MkdirAll(dstDirRel, 0o755); err != nil {
				return map[string]any{"error": "move failed: " + err.Error()}, http.StatusInternalServerError
			}
		}
	} else {
		if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
			return map[string]any{"error": "move failed: " + err.Error()}, http.StatusInternalServerError
		}
	}

	var renameErr error
	if hasSandboxRoots(cfg) && useDefaultRootOps {
		if srcRoot == dstRoot {
			renameErr = srcRoot.Rename(srcRel, dstRel)
		} else {
			renameErr = syscall.EXDEV
		}
	} else {
		renameErr = rename(src, dst)
	}
	if renameErr != nil {
		if !errors.Is(renameErr, syscall.EXDEV) {
			return map[string]any{"error": "move failed: " + renameErr.Error()}, http.StatusInternalServerError
		}
		// Release both path locks BEFORE cross-device fallback so copyFile /
		// copyFileInRoot / copyDirWithConfig never self-deadlock on lockWritePath(dst).
		releaseBoth()
		return mvCrossDeviceFallback(cfg, src, dst, srcRoot, srcRel, remove, removeAll, useDefaultRootOps)
	}
	return map[string]any{"moved": true, "src": src, "dst": dst}, http.StatusOK
}

// mvCrossDeviceFallback handles cross-device (or cross-root) moves via copy + delete.
func mvCrossDeviceFallback(
	cfg *config,
	src, dst string,
	srcRoot *os.Root,
	srcRel string,
	remove, removeAll func(string) error,
	useDefaultRootOps bool,
) (map[string]any, int) {
	var st os.FileInfo
	var stErr error
	if srcRoot != nil {
		st, stErr = srcRoot.Lstat(srcRel)
	} else {
		st, stErr = os.Lstat(src)
	}
	if stErr != nil {
		return map[string]any{"error": "move failed: " + stErr.Error()}, http.StatusInternalServerError
	}
	var isLink bool
	var rerr error
	if srcRoot != nil {
		isLink, rerr = isRootLinkOrJunction(srcRoot, srcRel, st)
	} else {
		isLink, rerr = isLinkOrJunction(src, st)
	}
	if rerr != nil {
		if hasSandboxRoots(cfg) {
			return map[string]any{"error": fmt.Sprintf("cross-device move forbidden: %v", rerr)}, http.StatusForbidden
		}
		return map[string]any{"error": "cross-device move failed: " + rerr.Error()}, http.StatusInternalServerError
	}
	doRemove := remove
	doRemoveAll := removeAll
	if srcRoot != nil && useDefaultRootOps {
		doRemove = func(_ string) error { return srcRoot.Remove(srcRel) }
		doRemoveAll = func(_ string) error { return srcRoot.RemoveAll(srcRel) }
	}
	switch {
	case isLink:
		if hasSandboxRoots(cfg) {
			return map[string]any{"error": "symlinks are not permitted under --root"}, http.StatusForbidden
		}
		target, rerr := os.Readlink(src)
		if rerr != nil {
			return map[string]any{"error": "cross-device move (readlink) failed: " + rerr.Error()}, http.StatusInternalServerError
		}
		unlockDst := lockWritePathWithConfig(cfg, dst)
		serr := os.Symlink(target, dst)
		unlockDst()
		if serr != nil {
			return writeError(fmt.Errorf("cross-device move (symlink) failed: %w", serr), dst)
		}
		unlockSrc := lockWritePathWithConfig(cfg, src)
		rerr = doRemove(src)
		unlockSrc()
		if rerr != nil {
			return moveDeleteError(rerr, src, dst)
		}
	case st.IsDir():
		if cerr := copyDirWithConfig(cfg, src, dst); cerr != nil {
			if errors.Is(cerr, errCopyIntoSelf) {
				return map[string]any{"error": cerr.Error()}, http.StatusBadRequest
			}
			if errors.Is(cerr, errPathForbidden) {
				return map[string]any{"error": cerr.Error()}, http.StatusForbidden
			}
			return writeError(fmt.Errorf("cross-device move (copy) failed: %w", cerr), dst)
		}
		unlockSrc := lockWritePathWithConfig(cfg, src)
		rerr := doRemoveAll(src)
		unlockSrc()
		if rerr != nil {
			return moveDeleteError(rerr, src, dst)
		}
	default:
		if hasSandboxRoots(cfg) {
			if _, errmsg, status := resolveSafePath(cfg, dst, true); status != 0 {
				return map[string]any{"error": errmsg}, status
			}
			if cerr := copyFileInRoot(cfg, src, dst); cerr != nil {
				return writeError(fmt.Errorf("cross-device move (copy) failed: %w", cerr), dst)
			}
		} else {
			if cerr := copyFileWithConfig(cfg, src, dst); cerr != nil {
				return writeError(fmt.Errorf("cross-device move (copy) failed: %w", cerr), dst)
			}
		}
		unlockSrc := lockWritePathWithConfig(cfg, src)
		rerr := doRemove(src)
		unlockSrc()
		if rerr != nil {
			return moveDeleteError(rerr, src, dst)
		}
	}
	return map[string]any{"moved": true, "src": src, "dst": dst}, http.StatusOK
}

func handleFsCpWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	if allowlistBlocksUnrootedWrite(cfg) {
		return map[string]any{"error": allowlistUnrootedWriteDeniedMsg}, http.StatusForbidden
	}
	if b.Src == nil || b.Dst == nil {
		return map[string]any{"error": "src and dst are required"}, http.StatusBadRequest
	}
	src, errmsg, status := resolveSafePath(cfg, *b.Src, true)
	if status != 0 {
		return map[string]any{"error": errmsg}, status
	}
	dst, errmsg, status := resolveSafePath(cfg, *b.Dst, true)
	if status != 0 {
		return map[string]any{"error": errmsg}, status
	}
	var st os.FileInfo
	var err error
	if hasSandboxRoots(cfg) {
		srcRoot, srcRel, rerr := cfg.openRootFor(src)
		if rerr != nil {
			return map[string]any{"error": rerr.Error()}, http.StatusForbidden
		}
		st, err = srcRoot.Lstat(srcRel)
		if err == nil {
			if isLink, jerr := isRootLinkOrJunction(srcRoot, srcRel, st); jerr != nil || isLink {
				return map[string]any{"error": "symlinks are not permitted under --root: " + src}, http.StatusForbidden
			}
		}
	} else {
		st, err = os.Lstat(src)
	}
	if err != nil {
		return map[string]any{"error": fmt.Sprintf("not found: %s", src)}, http.StatusNotFound
	}
	if st.IsDir() && (b.Recursive == nil || !*b.Recursive) {
		return map[string]any{"error": "directory copy requires recursive: true"}, http.StatusBadRequest
	}
	if st.IsDir() {
		if err := copyDirWithConfig(cfg, src, dst); err != nil {
			if errors.Is(err, errCopyIntoSelf) {
				return map[string]any{"error": err.Error()}, http.StatusBadRequest
			}
			if errors.Is(err, errPathForbidden) {
				return map[string]any{"error": err.Error()}, http.StatusForbidden
			}
			return writeError(fmt.Errorf("copy failed: %w", err), dst)
		}
	} else if hasSandboxRoots(cfg) {
		if err := copyFileInRoot(cfg, src, dst); err != nil {
			return writeError(fmt.Errorf("copy failed: %w", err), dst)
		}
	} else {
		if err := copyFileWithConfig(cfg, src, dst); err != nil {
			return writeError(fmt.Errorf("copy failed: %w", err), dst)
		}
	}
	return map[string]any{"copied": true, "src": src, "dst": dst}, http.StatusOK
}

// Destination is already copied; source cleanup may have partially completed.
func moveDeleteError(err error, src, dst string) (map[string]any, int) {
	return map[string]any{"error": "cross-device move source cleanup failed: " + err.Error(), "errorCode": "move_source_cleanup_failed", "moved": false, "copied": true, "sourceCleanupComplete": false, "src": src, "dst": dst}, http.StatusInternalServerError
}
