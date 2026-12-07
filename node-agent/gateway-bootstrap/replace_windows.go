//go:build windows

package main

import (
	"errors"
	"time"

	"golang.org/x/sys/windows"
)

// replaceFile atomically replaces dst with src on Windows using MoveFileEx
// with MOVEFILE_REPLACE_EXISTING|MOVEFILE_WRITE_THROUGH, retrying briefly on
// transient sharing/access contention.
func replaceFile(src, dst string) error {
	from, err := windows.UTF16PtrFromString(src)
	if err != nil {
		return err
	}
	to, err := windows.UTF16PtrFromString(dst)
	if err != nil {
		return err
	}
	const flags = windows.MOVEFILE_REPLACE_EXISTING | windows.MOVEFILE_WRITE_THROUGH
	var lastErr error
	for attempt := 0; attempt < 4; attempt++ {
		lastErr = windows.MoveFileEx(from, to, flags)
		if lastErr == nil {
			return nil
		}
		if (errors.Is(lastErr, windows.ERROR_SHARING_VIOLATION) || errors.Is(lastErr, windows.ERROR_ACCESS_DENIED)) && attempt < 3 {
			time.Sleep(time.Duration(20<<attempt) * time.Millisecond)
			continue
		}
		return lastErr
	}
	return lastErr
}

// syncParentDir is a no-op on Windows where replaceFile uses
// MOVEFILE_WRITE_THROUGH and directory FlushFileBuffers requires elevated
// backup/write privileges.
func syncParentDir(_ string) error { return nil }
