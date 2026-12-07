//go:build !windows

package main

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
)

func replaceFile(src, dst string) error {
	return os.Rename(src, dst)
}

func syncParentDir(path string) error {
	dir, err := os.Open(filepath.Dir(path))
	if err != nil {
		return err
	}
	defer dir.Close()
	if err := dir.Sync(); err != nil {
		if errors.Is(err, os.ErrInvalid) ||
			errors.Is(err, syscall.EINVAL) ||
			errors.Is(err, syscall.ENOTSUP) ||
			errors.Is(err, syscall.EOPNOTSUPP) ||
			errors.Is(err, syscall.EROFS) ||
			errors.Is(err, syscall.EBADF) {
			return nil
		}
		return err
	}
	return nil
}
