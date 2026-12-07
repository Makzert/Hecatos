//go:build linux

package main

import (
	"errors"
	"fmt"
	"os"
	"runtime"

	"golang.org/x/sys/unix"
)

// Linux stores POSIX access/default ACLs in system.posix_acl_* xattrs. Copying
// the opaque values preserves entries, masks and inheritance without depending
// on getfacl/setfacl binaries.
type aclSnapshot struct {
	attrs map[string][]byte
}

func (s aclSnapshot) retainedBytes() int64 {
	var n int64
	for k, v := range s.attrs {
		n += int64(len(k) + len(v) + 64)
	}
	return n
}

func captureACL(path string) (aclSnapshot, error) {
	snapshot := aclSnapshot{attrs: make(map[string][]byte)}
	for _, name := range []string{"system.posix_acl_access", "system.posix_acl_default"} {
		size, err := unix.Getxattr(path, name, nil)
		if err != nil {
			// Missing path and a filesystem without an explicit ACL are both
			// normal for uploads to /tmp and minimal Linux containers. ENOENT
			// here means the xattr is absent, not that the target disappeared.
			if errors.Is(err, unix.ENOENT) || errors.Is(err, unix.ENODATA) || errors.Is(err, unix.ENOTSUP) || errors.Is(err, unix.EOPNOTSUPP) {
				continue
			}
			return aclSnapshot{}, fmt.Errorf("read ACL %s: %w", name, err)
		}
		if size == 0 {
			snapshot.attrs[name] = []byte{}
			continue
		}
		if size > 1<<20 {
			return aclSnapshot{}, fmt.Errorf("ACL xattr %s is too large", name)
		}
		data := make([]byte, size)
		n, err := unix.Getxattr(path, name, data)
		if err != nil {
			return aclSnapshot{}, fmt.Errorf("read ACL %s: %w", name, err)
		}
		snapshot.attrs[name] = data[:n]
	}
	return snapshot, nil
}

func applyACL(path string, snapshot aclSnapshot) error {
	for name, data := range snapshot.attrs {
		if err := unix.Setxattr(path, name, data, 0); err != nil {
			return fmt.Errorf("apply ACL %s: %w", name, err)
		}
	}
	return nil
}

func captureACLInRoot(root *os.Root, rel string) (aclSnapshot, error) {
	if root == nil {
		return aclSnapshot{}, os.ErrInvalid
	}
	f, err := root.Open(rel)
	if err != nil {
		return aclSnapshot{}, err
	}
	defer f.Close()
	return captureACLFDInRoot(f)
}

func captureACLFDInRoot(f *os.File) (aclSnapshot, error) {
	if f == nil {
		return aclSnapshot{}, os.ErrInvalid
	}
	defer runtime.KeepAlive(f)
	fd := int(f.Fd())
	snapshot := aclSnapshot{attrs: make(map[string][]byte)}
	for _, name := range []string{"system.posix_acl_access", "system.posix_acl_default"} {
		size, err := unix.Fgetxattr(fd, name, nil)
		if err != nil {
			if errors.Is(err, unix.ENOENT) || errors.Is(err, unix.ENODATA) || errors.Is(err, unix.ENOTSUP) || errors.Is(err, unix.EOPNOTSUPP) {
				continue
			}
			return aclSnapshot{}, fmt.Errorf("read ACL %s: %w", name, err)
		}
		if size == 0 {
			snapshot.attrs[name] = []byte{}
			continue
		}
		if size > 1<<20 {
			return aclSnapshot{}, fmt.Errorf("ACL xattr %s is too large", name)
		}
		data := make([]byte, size)
		n, err := unix.Fgetxattr(fd, name, data)
		if err != nil {
			return aclSnapshot{}, fmt.Errorf("read ACL %s: %w", name, err)
		}
		snapshot.attrs[name] = data[:n]
	}
	return snapshot, nil
}

func applyACLFDInRoot(f *os.File, snapshot aclSnapshot) error {
	if len(snapshot.attrs) == 0 {
		return nil
	}
	if f == nil {
		return os.ErrInvalid
	}
	defer runtime.KeepAlive(f)
	fd := int(f.Fd())
	for name, data := range snapshot.attrs {
		if err := unix.Fsetxattr(fd, name, data, 0); err != nil {
			return fmt.Errorf("apply ACL %s: %w", name, err)
		}
	}
	return nil
}
