package main

import (
	"crypto/sha256"
	"encoding/hex"
	"runtime"
	"strings"
)

const nodesConfigLockScope = "hecatos.nodes-config-lock.v3"

type osLockProbeState struct {
	verifiedAlive map[string]string
}

func newOSLockProbeState() *osLockProbeState {
	return &osLockProbeState{verifiedAlive: map[string]string{}}
}

func normalizeLockPath(canonicalPath, goos string) string {
	normalized := strings.ReplaceAll(canonicalPath, "\\", "/")
	for strings.Contains(normalized, "//") {
		normalized = strings.ReplaceAll(normalized, "//", "/")
	}
	if len(normalized) > 1 && strings.HasSuffix(normalized, "/") && !(len(normalized) == 3 && normalized[1] == ':') {
		normalized = strings.TrimSuffix(normalized, "/")
	}
	if goos == "darwin" || goos == "windows" || goos == "win32" {
		normalized = strings.Map(func(c rune) rune {
			if c >= 'A' && c <= 'Z' {
				return c + ('a' - 'A')
			}
			return c
		}, normalized)
	}
	return normalized
}

func osLockDigestHex(scope, canonicalPath, goos string) string {
	normalized := normalizeLockPath(canonicalPath, goos)
	sum := sha256.Sum256([]byte(scope + "\x00" + normalized))
	return hex.EncodeToString(sum[:])[:32]
}

func linuxAbstractLockAddr(scope, canonicalPath string) string {
	return "\x00hecatos-lock-v3-" + osLockDigestHex(scope, canonicalPath, "linux")
}

func windowsPipeLockName(scope, canonicalPath string) string {
	return `\\.\pipe\hecatos-lock-v3-` + osLockDigestHex(scope, canonicalPath, "windows")
}

func darwinLockFilePath(lockBase string) string {
	return lockBase + ".lock.v3"
}

func osLockDescriptor(scope, canonicalPath, goos string) string {
	switch goos {
	case "linux":
		return "@hecatos-lock-v3-" + osLockDigestHex(scope, canonicalPath, "linux")
	case "windows", "win32":
		return windowsPipeLockName(scope, canonicalPath)
	default:
		return darwinLockFilePath(canonicalPath)
	}
}

func nodesConfigLockDescriptor(canonicalFile string) string {
	return osLockDescriptor(nodesConfigLockScope, canonicalFile, runtime.GOOS)
}
