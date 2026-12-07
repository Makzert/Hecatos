//go:build !windows

package main

import (
	"errors"
	"os"
	"syscall"
)

func replaceFile(src, dst string) error {
	return os.Rename(src, dst)
}

func renameInRootWithRetry(root *os.Root, tmpRel, targetRel string) error {
	return root.Rename(tmpRel, targetRel)
}

func isUnsupportedDirSyncError(err error) bool {
	return errors.Is(err, os.ErrInvalid) ||
		errors.Is(err, syscall.EINVAL) ||
		errors.Is(err, syscall.ENOTSUP) ||
		errors.Is(err, syscall.EOPNOTSUPP) ||
		errors.Is(err, syscall.EROFS)
}

func syncDirectory(path string) error {
	dir, err := os.Open(path)
	if err != nil {
		return err
	}
	defer dir.Close()
	if err := dir.Sync(); err != nil {
		if isUnsupportedDirSyncError(err) {
			return nil
		}
		return err
	}
	return nil
}
