//go:build linux || darwin

package main

import (
	"errors"
	"testing"

	"golang.org/x/sys/unix"
)

func TestShouldPreserveXattrByOS(t *testing.T) {
	if !shouldPreserveXattr("linux", "user.hecatos.tag") {
		t.Fatal("linux must preserve user.* xattrs")
	}
	for _, blocked := range []string{"", "security.selinux", "security.capability", "system.posix_acl_access", "trusted.overlay.opaque"} {
		if shouldPreserveXattr("linux", blocked) {
			t.Fatalf("linux must skip non-user xattr %q", blocked)
		}
	}
	for _, allowed := range []string{"com.example.nodeagent.test", "com.apple.quarantine", "user.tag"} {
		if !shouldPreserveXattr("darwin", allowed) {
			t.Fatalf("darwin must preserve xattr %q", allowed)
		}
	}
	for _, blocked := range []string{"", "com.apple.macl", "com.apple.rootless", "com.apple.provenance", "com.apple.decmpfs", "com.apple.system.Security"} {
		if shouldPreserveXattr("darwin", blocked) {
			t.Fatalf("darwin must skip protected system xattr %q", blocked)
		}
	}
}

const testExtendedMetaName = "user.hecatos.root.test"

func setTestExtendedMetadata(t *testing.T, path, val string) bool {
	t.Helper()
	if err := unix.Setxattr(path, testExtendedMetaName, []byte(val), 0); err != nil {
		if errors.Is(err, unix.ENOTSUP) || errors.Is(err, unix.EOPNOTSUPP) {
			return false
		}
		t.Fatalf("Setxattr(%s): %v", path, err)
	}
	return true
}

func readTestExtendedMetadata(path string) (string, bool) {
	sz, err := unix.Getxattr(path, testExtendedMetaName, nil)
	if err != nil || sz <= 0 {
		return "", false
	}
	buf := make([]byte, sz)
	n, err := unix.Getxattr(path, testExtendedMetaName, buf)
	if err != nil {
		return "", false
	}
	return string(buf[:n]), true
}
