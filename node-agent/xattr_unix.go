//go:build linux || darwin

package main

import (
	"errors"
	"fmt"
	"os"
	"runtime"
	"strings"

	"golang.org/x/sys/unix"
)

func shouldPreserveXattr(goos, name string) bool {
	if name == "" {
		return false
	}
	if goos == "linux" {
		return strings.HasPrefix(name, "user.")
	}
	if goos == "darwin" {
		switch name {
		case "com.apple.macl", "com.apple.rootless", "com.apple.provenance", "com.apple.decmpfs":
			return false
		}
		if strings.HasPrefix(name, "com.apple.system.") {
			return false
		}
	}
	return true
}

func darwinSystemXattrPermErr(goos, name string, err error) bool {
	if goos != "darwin" || !strings.HasPrefix(name, "com.apple.") {
		return false
	}
	return errors.Is(err, unix.EPERM) || errors.Is(err, unix.EACCES)
}

const (
	maxXattrValueBytes = 4 << 20
	maxXattrTotalBytes = 16 << 20
)

type xattrSnapshot struct {
	attrs map[string][]byte
}

func (s xattrSnapshot) retainedBytes() int64 {
	var n int64
	for k, v := range s.attrs {
		n += int64(len(k) + len(v) + 64)
	}
	return n
}

func xattrsSupported() bool   { return true }
func xattrCapability() string { return "xattr-preserve-v1" }

func xattrUnavailable(err error) bool {
	return errors.Is(err, unix.ENOTSUP) || errors.Is(err, unix.EOPNOTSUPP)
}

func captureXattrs(path string) (xattrSnapshot, error) {
	snapshot := xattrSnapshot{attrs: make(map[string][]byte)}
	size, err := unix.Listxattr(path, nil)
	if err != nil {
		if errors.Is(err, unix.ENOENT) {
			return xattrSnapshot{}, os.ErrNotExist
		}
		if xattrUnavailable(err) {
			return snapshot, nil
		}
		return xattrSnapshot{}, fmt.Errorf("list extended attributes: %w", err)
	}
	if size == 0 {
		return snapshot, nil
	}
	if size > maxXattrTotalBytes {
		return xattrSnapshot{}, fmt.Errorf("extended attribute name list is too large")
	}
	namesBuf := make([]byte, size)
	n, err := unix.Listxattr(path, namesBuf)
	if err != nil {
		return xattrSnapshot{}, fmt.Errorf("list extended attributes: %w", err)
	}
	var total int
	for _, rawName := range strings.Split(string(namesBuf[:n]), "\x00") {
		if !shouldPreserveXattr(runtime.GOOS, rawName) {
			continue
		}
		size, err := unix.Getxattr(path, rawName, nil)
		if err != nil {
			if darwinSystemXattrPermErr(runtime.GOOS, rawName, err) {
				fmt.Fprintf(os.Stderr, "[node-agent] skipping unreadable macOS xattr %s on %s: %v\n", rawName, path, err)
				continue
			}
			return xattrSnapshot{}, fmt.Errorf("read extended attribute %s: %w", rawName, err)
		}
		if size > maxXattrValueBytes || total+size > maxXattrTotalBytes {
			return xattrSnapshot{}, fmt.Errorf("extended attributes exceed preservation limit")
		}
		value := make([]byte, size)
		read, err := unix.Getxattr(path, rawName, value)
		if err != nil {
			if darwinSystemXattrPermErr(runtime.GOOS, rawName, err) {
				fmt.Fprintf(os.Stderr, "[node-agent] skipping unreadable macOS xattr %s on %s: %v\n", rawName, path, err)
				continue
			}
			return xattrSnapshot{}, fmt.Errorf("read extended attribute %s: %w", rawName, err)
		}
		snapshot.attrs[rawName] = value[:read]
		total += read
	}
	return snapshot, nil
}

func applyXattrs(path string, snapshot xattrSnapshot) error {
	for name, value := range snapshot.attrs {
		if err := unix.Setxattr(path, name, value, 0); err != nil {
			if darwinSystemXattrPermErr(runtime.GOOS, name, err) {
				fmt.Fprintf(os.Stderr, "[node-agent] skipping protected macOS xattr %s on %s: %v\n", name, path, err)
				continue
			}
			return fmt.Errorf("apply extended attribute %s: %w", name, err)
		}
	}
	return nil
}

func captureXattrsInRoot(root *os.Root, rel string) (xattrSnapshot, error) {
	if root == nil {
		return xattrSnapshot{}, os.ErrInvalid
	}
	f, err := root.Open(rel)
	if err != nil {
		return xattrSnapshot{}, err
	}
	defer f.Close()
	return captureXattrsFD(f)
}

func captureXattrsFD(f *os.File) (xattrSnapshot, error) {
	if f == nil {
		return xattrSnapshot{}, os.ErrInvalid
	}
	defer runtime.KeepAlive(f)
	fd := int(f.Fd())
	snapshot := xattrSnapshot{attrs: make(map[string][]byte)}
	size, err := unix.Flistxattr(fd, nil)
	if err != nil {
		if xattrUnavailable(err) {
			return snapshot, nil
		}
		return xattrSnapshot{}, fmt.Errorf("list extended attributes: %w", err)
	}
	if size == 0 {
		return snapshot, nil
	}
	if size > maxXattrTotalBytes {
		return xattrSnapshot{}, fmt.Errorf("extended attribute name list is too large")
	}
	namesBuf := make([]byte, size)
	n, err := unix.Flistxattr(fd, namesBuf)
	if err != nil {
		return xattrSnapshot{}, fmt.Errorf("list extended attributes: %w", err)
	}
	var total int
	for _, rawName := range strings.Split(string(namesBuf[:n]), "\x00") {
		if !shouldPreserveXattr(runtime.GOOS, rawName) {
			continue
		}
		size, err := unix.Fgetxattr(fd, rawName, nil)
		if err != nil {
			if darwinSystemXattrPermErr(runtime.GOOS, rawName, err) {
				fmt.Fprintf(os.Stderr, "[node-agent] skipping unreadable macOS xattr %s on %s: %v\n", rawName, f.Name(), err)
				continue
			}
			return xattrSnapshot{}, fmt.Errorf("read extended attribute %s: %w", rawName, err)
		}
		if size > maxXattrValueBytes || total+size > maxXattrTotalBytes {
			return xattrSnapshot{}, fmt.Errorf("extended attributes exceed preservation limit")
		}
		value := make([]byte, size)
		read, err := unix.Fgetxattr(fd, rawName, value)
		if err != nil {
			if darwinSystemXattrPermErr(runtime.GOOS, rawName, err) {
				fmt.Fprintf(os.Stderr, "[node-agent] skipping unreadable macOS xattr %s on %s: %v\n", rawName, f.Name(), err)
				continue
			}
			return xattrSnapshot{}, fmt.Errorf("read extended attribute %s: %w", rawName, err)
		}
		snapshot.attrs[rawName] = value[:read]
		total += read
	}
	return snapshot, nil
}

func applyXattrsFD(f *os.File, snapshot xattrSnapshot) error {
	if len(snapshot.attrs) == 0 {
		return nil
	}
	if f == nil {
		return os.ErrInvalid
	}
	defer runtime.KeepAlive(f)
	fd := int(f.Fd())
	for name, value := range snapshot.attrs {
		if err := unix.Fsetxattr(fd, name, value, 0); err != nil {
			if darwinSystemXattrPermErr(runtime.GOOS, name, err) {
				fmt.Fprintf(os.Stderr, "[node-agent] skipping protected macOS xattr %s on %s: %v\n", name, f.Name(), err)
				continue
			}
			return fmt.Errorf("apply extended attribute %s: %w", name, err)
		}
	}
	return nil
}
