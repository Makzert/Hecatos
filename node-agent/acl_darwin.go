//go:build darwin

package main

import (
	"encoding/binary"
	"fmt"
	"os"
	"runtime"
	"unsafe"

	"golang.org/x/sys/unix"
)

const (
	darwinAttrBitMapCount         = 5
	darwinAttrCmnExtendedSecurity = 0x00400000
	initialDarwinACLBufSize       = 4096
	maxDarwinACLBytes             = 1 << 20
)

// macOS exposes extended security descriptors (kauth_filesec_t / ACLs) directly
// on open file descriptors via fgetattrlist/fsetattrlist with
// ATTR_CMN_EXTENDED_SECURITY, avoiding both external commands and path TOCTOU.
type aclSnapshot struct {
	data []byte
}

func (s aclSnapshot) retainedBytes() int64 { return int64(len(s.data)) }

func captureACLFD(f *os.File) (aclSnapshot, error) {
	if f == nil {
		return aclSnapshot{}, os.ErrInvalid
	}
	al := unix.Attrlist{
		Bitmapcount: darwinAttrBitMapCount,
		Commonattr:  darwinAttrCmnExtendedSecurity,
	}
	buf := make([]byte, initialDarwinACLBufSize)
	for attempt := 0; attempt < 2; attempt++ {
		var errno unix.Errno
		for {
			_, _, errno = unix.Syscall6(
				unix.SYS_FGETATTRLIST,
				f.Fd(),
				uintptr(unsafe.Pointer(&al)),
				uintptr(unsafe.Pointer(&buf[0])),
				uintptr(len(buf)),
				0,
				0,
			)
			runtime.KeepAlive(&al)
			runtime.KeepAlive(buf)
			runtime.KeepAlive(f)
			if errno != unix.EINTR {
				break
			}
		}
		if errno != 0 {
			if errno == unix.ENOTSUP || errno == unix.EOPNOTSUPP || errno == unix.ENOATTR {
				return aclSnapshot{}, nil
			}
			return aclSnapshot{}, fmt.Errorf("read macOS ACL: %w", errno)
		}
		totalLen := binary.LittleEndian.Uint32(buf[0:4])
		if totalLen < 12 {
			return aclSnapshot{}, fmt.Errorf("read macOS ACL: short attribute buffer (%d bytes)", totalLen)
		}
		if totalLen > maxDarwinACLBytes {
			return aclSnapshot{}, fmt.Errorf("read macOS ACL: attribute size %d exceeds limit %d", totalLen, maxDarwinACLBytes)
		}
		if totalLen > uint32(len(buf)) {
			if attempt == 0 {
				buf = make([]byte, totalLen)
				continue
			}
			return aclSnapshot{}, fmt.Errorf("read macOS ACL: attribute size %d exceeded reallocated buffer %d", totalLen, len(buf))
		}
		refOff := int32(binary.LittleEndian.Uint32(buf[4:8]))
		refLen := binary.LittleEndian.Uint32(buf[8:12])
		if refLen == 0 {
			return aclSnapshot{}, nil
		}
		if refOff < 8 || int64(4)+int64(refOff)+int64(refLen) > int64(len(buf)) || int64(4)+int64(refOff)+int64(refLen) > int64(totalLen) {
			return aclSnapshot{}, fmt.Errorf("read macOS ACL: invalid attrreference (offset=%d length=%d total=%d)", refOff, refLen, totalLen)
		}
		start := int64(4) + int64(refOff)
		out := make([]byte, refLen)
		copy(out, buf[start:start+int64(refLen)])
		return aclSnapshot{data: out}, nil
	}
	return aclSnapshot{}, fmt.Errorf("read macOS ACL: exhausted retry attempts")
}

func applyACLFD(f *os.File, snapshot aclSnapshot) error {
	if len(snapshot.data) == 0 {
		return nil
	}
	if f == nil {
		return os.ErrInvalid
	}
	if len(snapshot.data) > maxDarwinACLBytes {
		return fmt.Errorf("apply macOS ACL: payload size %d exceeds limit %d", len(snapshot.data), maxDarwinACLBytes)
	}
	al := unix.Attrlist{
		Bitmapcount: darwinAttrBitMapCount,
		Commonattr:  darwinAttrCmnExtendedSecurity,
	}
	setBuf := make([]byte, 8+len(snapshot.data))
	binary.LittleEndian.PutUint32(setBuf[0:4], 8)
	binary.LittleEndian.PutUint32(setBuf[4:8], uint32(len(snapshot.data)))
	copy(setBuf[8:], snapshot.data)
	var errno unix.Errno
	for {
		_, _, errno = unix.Syscall6(
			unix.SYS_FSETATTRLIST,
			f.Fd(),
			uintptr(unsafe.Pointer(&al)),
			uintptr(unsafe.Pointer(&setBuf[0])),
			uintptr(len(setBuf)),
			0,
			0,
		)
		runtime.KeepAlive(&al)
		runtime.KeepAlive(setBuf)
		runtime.KeepAlive(f)
		if errno != unix.EINTR {
			break
		}
	}
	if errno != 0 {
		return fmt.Errorf("apply macOS ACL: %w", errno)
	}
	return nil
}

func openDarwinACLPath(path string) (*os.File, error) {
	var fd int
	var err error
	for {
		fd, err = unix.Open(path, unix.O_RDONLY|unix.O_SYMLINK|unix.O_CLOEXEC, 0)
		if err != unix.EINTR {
			break
		}
	}
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}
	return os.NewFile(uintptr(fd), path), nil
}

func captureACL(path string) (aclSnapshot, error) {
	f, err := openDarwinACLPath(path)
	if err != nil {
		return aclSnapshot{}, err
	}
	defer f.Close()
	return captureACLFD(f)
}

func applyACL(path string, snapshot aclSnapshot) error {
	if len(snapshot.data) == 0 {
		return nil
	}
	f, err := openDarwinACLPath(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return applyACLFD(f, snapshot)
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
	return captureACLFD(f)
}

func captureACLFDInRoot(f *os.File) (aclSnapshot, error) {
	return captureACLFD(f)
}

func applyACLFDInRoot(f *os.File, snapshot aclSnapshot) error {
	return applyACLFD(f, snapshot)
}
