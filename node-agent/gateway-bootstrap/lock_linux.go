//go:build linux

package main

import (
	"errors"
	"net"
	"sync"
	"syscall"
)

func tryAcquireOSLock(scope, canonicalTarget, _ string, _ *osLockProbeState) (func(), bool, error) {
	addr := linuxAbstractLockAddr(scope, canonicalTarget)
	ln, err := net.Listen("unix", addr)
	if err != nil {
		if errors.Is(err, syscall.EADDRINUSE) {
			return nil, true, nil
		}
		return nil, false, err
	}
	var once sync.Once
	return func() {
		once.Do(func() {
			_ = ln.Close()
		})
	}, false, nil
}
