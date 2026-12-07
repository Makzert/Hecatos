//go:build windows

package main

import (
	"errors"
	"os"
	"syscall"
	"time"
	"unsafe"
)

const (
	moveFileReplaceExisting = 0x1
	moveFileWriteThrough    = 0x8
	replaceFileWriteThrough = 0x1
	errorFileNotFound       = syscall.Errno(2)
	errorPathNotFound       = syscall.Errno(3)
	errorAccessDenied       = syscall.Errno(5)
	errorSharingViolation   = syscall.Errno(32)
	errorLockViolation      = syscall.Errno(33)
)

var kernel32 = syscall.NewLazyDLL("kernel32.dll")
var moveFileEx = kernel32.NewProc("MoveFileExW")
var replaceFileProc = kernel32.NewProc("ReplaceFileW")

// os.Rename cannot replace an existing file on Windows. ReplaceFileW is the
// native replacement primitive when the target exists; MoveFileEx handles the
// first write to a new target.
func replaceFile(src, dst string) error {
	from, err := syscall.UTF16PtrFromString(src)
	if err != nil {
		return err
	}
	to, err := syscall.UTF16PtrFromString(dst)
	if err != nil {
		return err
	}

	var ret uintptr
	var callErr error
	for attempt := 0; attempt < 4; attempt++ {
		ret, _, callErr = replaceFileProc.Call(
			uintptr(unsafe.Pointer(to)),
			uintptr(unsafe.Pointer(from)),
			0,
			replaceFileWriteThrough,
			0,
			0,
		)
		if ret != 0 {
			return nil
		}
		if errno, ok := callErr.(syscall.Errno); ok && errno == errorSharingViolation && attempt < 3 {
			time.Sleep(time.Duration(20<<attempt) * time.Millisecond)
			continue
		}
		break
	}
	if errno, ok := callErr.(syscall.Errno); !ok || (errno != errorFileNotFound && errno != errorPathNotFound) {
		return callErr
	}

	for attempt := 0; attempt < 4; attempt++ {
		ret, _, callErr = moveFileEx.Call(
			uintptr(unsafe.Pointer(from)),
			uintptr(unsafe.Pointer(to)),
			moveFileReplaceExisting|moveFileWriteThrough,
		)
		if ret != 0 {
			return nil
		}
		if errno, ok := callErr.(syscall.Errno); ok && errno == errorSharingViolation && attempt < 3 {
			time.Sleep(time.Duration(20<<attempt) * time.Millisecond)
			continue
		}
		return callErr
	}
	return callErr
}

func isWindowsSharingRetryable(err error) bool {
	return errors.Is(err, errorSharingViolation) ||
		errors.Is(err, errorAccessDenied) ||
		errors.Is(err, errorLockViolation)
}

func renameInRootWithRetry(root *os.Root, tmpRel, targetRel string) error {
	var err error
	for attempt := 0; attempt < 5; attempt++ {
		err = root.Rename(tmpRel, targetRel)
		if err == nil || !isWindowsSharingRetryable(err) || attempt == 4 {
			return err
		}
		time.Sleep(time.Duration(attempt+1) * 15 * time.Millisecond)
	}
	return err
}

func isUnsupportedDirSyncError(_ error) bool { return false }

// Windows NTFS requires FILE_FLAG_BACKUP_SEMANTICS plus write/flush privileges
// to open and FlushFileBuffers on a directory handle, which unprivileged
// service/user accounts frequently lack (resulting in ERROR_ACCESS_DENIED).
// Gracefully degrade here while relying on ReplaceFileW(REPLACEFILE_WRITE_THROUGH)
// and MoveFileExW(MOVEFILE_WRITE_THROUGH) above for write-through commit durability.
func syncDirectory(_ string) error { return nil }
