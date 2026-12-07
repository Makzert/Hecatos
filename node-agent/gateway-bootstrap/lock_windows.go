//go:build windows

package main

import (
	"errors"
	"sync"

	"golang.org/x/sys/windows"
)

func tryAcquireOSLock(scope, canonicalTarget, _ string, _ *osLockProbeState) (func(), bool, error) {
	pipeName := windowsPipeLockName(scope, canonicalTarget)
	namePtr, err := windows.UTF16PtrFromString(pipeName)
	if err != nil {
		return nil, false, err
	}
	handle, err := windows.CreateNamedPipe(
		namePtr,
		windows.PIPE_ACCESS_DUPLEX|windows.FILE_FLAG_FIRST_PIPE_INSTANCE,
		windows.PIPE_TYPE_BYTE|windows.PIPE_WAIT,
		1,
		0,
		0,
		0,
		nil,
	)
	if err != nil {
		if errors.Is(err, windows.ERROR_ACCESS_DENIED) || errors.Is(err, windows.ERROR_PIPE_BUSY) {
			return nil, true, nil
		}
		return nil, false, err
	}
	var once sync.Once
	return func() {
		once.Do(func() {
			_ = windows.CloseHandle(handle)
		})
	}, false, nil
}
