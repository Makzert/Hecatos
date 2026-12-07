//go:build windows

package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"runtime"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const (
	maxADSValueBytes        = 4 << 20
	maxADSTotalBytes        = 16 << 20
	streamInfoLevelStandard = 0
)

// WIN32_FIND_STREAM_DATA as defined by fileapi.h. The stream name buffer is
// MAX_PATH + 36 WCHARs per the Windows SDK.
type win32FindStreamData struct {
	StreamSize int64
	StreamName [windows.MAX_PATH + 36]uint16
}

type xattrSnapshot struct {
	streams map[string][]byte
}

func (s xattrSnapshot) retainedBytes() int64 {
	var n int64
	for k, v := range s.streams {
		n += int64(len(k) + len(v) + 64)
	}
	return n
}

var (
	adsKernel32      = windows.NewLazySystemDLL("kernel32.dll")
	findFirstStreamW = adsKernel32.NewProc("FindFirstStreamW")
	findNextStreamW  = adsKernel32.NewProc("FindNextStreamW")
)

func xattrsSupported() bool   { return true }
func xattrCapability() string { return "ads-preserve-v1" }

func streamNotFound(err error) bool {
	return errors.Is(err, windows.ERROR_HANDLE_EOF) ||
		errors.Is(err, windows.ERROR_FILE_NOT_FOUND) ||
		errors.Is(err, windows.ERROR_INVALID_FUNCTION) ||
		errors.Is(err, windows.ERROR_NOT_SUPPORTED)
}

func validNamedStream(name string) bool {
	return strings.HasPrefix(name, ":") &&
		strings.HasSuffix(name, ":$DATA") &&
		name != "::$DATA" &&
		!strings.ContainsAny(name, "\\/\x00")
}

func captureXattrs(path string) (xattrSnapshot, error) {
	snapshot := xattrSnapshot{streams: make(map[string][]byte)}
	if _, err := os.Lstat(path); err != nil {
		return xattrSnapshot{}, err
	}
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return xattrSnapshot{}, err
	}
	var data win32FindStreamData
	handle, _, callErr := findFirstStreamW.Call(
		uintptr(unsafe.Pointer(name)),
		streamInfoLevelStandard,
		uintptr(unsafe.Pointer(&data)),
		0,
	)
	if handle == uintptr(windows.InvalidHandle) {
		if streamNotFound(callErr) {
			return snapshot, nil
		}
		return xattrSnapshot{}, fmt.Errorf("enumerate alternate data streams: %w", callErr)
	}
	defer windows.FindClose(windows.Handle(handle))

	total := 0
	for {
		streamName := windows.UTF16ToString(data.StreamName[:])
		if validNamedStream(streamName) {
			if data.StreamSize < 0 || data.StreamSize > maxADSValueBytes {
				return xattrSnapshot{}, fmt.Errorf("alternate data stream %s exceeds %d bytes", streamName, maxADSValueBytes)
			}
			streamPath := path + streamName
			stream, err := os.Open(streamPath)
			if err != nil {
				return xattrSnapshot{}, fmt.Errorf("open alternate data stream %s: %w", streamName, err)
			}
			value, readErr := io.ReadAll(io.LimitReader(stream, maxADSValueBytes+1))
			closeErr := stream.Close()
			if readErr != nil {
				return xattrSnapshot{}, fmt.Errorf("read alternate data stream %s: %w", streamName, readErr)
			}
			if closeErr != nil {
				return xattrSnapshot{}, fmt.Errorf("close alternate data stream %s: %w", streamName, closeErr)
			}
			if len(value) > maxADSValueBytes || total+len(value) > maxADSTotalBytes {
				return xattrSnapshot{}, fmt.Errorf("alternate data streams exceed preservation limit")
			}
			snapshot.streams[streamName] = value
			total += len(value)
		}

		var next win32FindStreamData
		ret, _, nextErr := findNextStreamW.Call(handle, uintptr(unsafe.Pointer(&next)))
		if ret == 0 {
			if streamNotFound(nextErr) {
				break
			}
			return xattrSnapshot{}, fmt.Errorf("enumerate alternate data streams: %w", nextErr)
		}
		data = next
	}
	return snapshot, nil
}

func applyXattrs(path string, snapshot xattrSnapshot) error {
	for streamName, value := range snapshot.streams {
		if !validNamedStream(streamName) {
			return fmt.Errorf("invalid alternate data stream name %q", streamName)
		}
		stream, err := os.OpenFile(path+streamName, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
		if err != nil {
			return fmt.Errorf("create alternate data stream %s: %w", streamName, err)
		}
		if _, err := stream.Write(value); err != nil {
			_ = stream.Close()
			return fmt.Errorf("write alternate data stream %s: %w", streamName, err)
		}
		if err := stream.Sync(); err != nil {
			_ = stream.Close()
			return fmt.Errorf("sync alternate data stream %s: %w", streamName, err)
		}
		if err := stream.Close(); err != nil {
			return fmt.Errorf("close alternate data stream %s: %w", streamName, err)
		}
	}
	return nil
}

func openStreamByHandle(baseHandle windows.Handle, streamName string, write bool) (*os.File, error) {
	ntName, err := windows.NewNTUnicodeString(streamName)
	if err != nil {
		return nil, err
	}
	var oa windows.OBJECT_ATTRIBUTES
	oa.Length = uint32(unsafe.Sizeof(oa))
	oa.RootDirectory = baseHandle
	oa.ObjectName = ntName
	oa.Attributes = windows.OBJ_CASE_INSENSITIVE

	var access uint32 = windows.FILE_GENERIC_READ | windows.SYNCHRONIZE
	var disposition uint32 = windows.FILE_OPEN
	if write {
		access = windows.FILE_GENERIC_WRITE | windows.SYNCHRONIZE
		disposition = windows.FILE_OVERWRITE_IF
	}
	const share = windows.FILE_SHARE_READ | windows.FILE_SHARE_WRITE | windows.FILE_SHARE_DELETE
	const options = windows.FILE_OPEN_REPARSE_POINT | windows.FILE_SYNCHRONOUS_IO_NONALERT

	var streamHandle windows.Handle
	var iosb windows.IO_STATUS_BLOCK
	if err := windows.NtCreateFile(
		&streamHandle,
		access,
		&oa,
		&iosb,
		nil,
		windows.FILE_ATTRIBUTE_NORMAL,
		share,
		disposition,
		options,
		0,
		0,
	); err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(streamHandle), streamName), nil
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
	handle := windows.Handle(f.Fd())
	snapshot := xattrSnapshot{streams: make(map[string][]byte)}

	const (
		initialStreamInfoBuf     = 4 << 10
		maxStreamInfoBuf         = 1 << 20
		fileStreamInfoHeaderSize = 24
	)
	bufSize := initialStreamInfoBuf
	var buf []byte
	for {
		buf = make([]byte, bufSize)
		err := windows.GetFileInformationByHandleEx(handle, windows.FileStreamInfo, &buf[0], uint32(len(buf)))
		if err == nil {
			break
		}
		if errors.Is(err, windows.ERROR_MORE_DATA) || errors.Is(err, windows.ERROR_INSUFFICIENT_BUFFER) {
			if bufSize >= maxStreamInfoBuf {
				return xattrSnapshot{}, fmt.Errorf("alternate data stream list exceeds %d bytes", maxStreamInfoBuf)
			}
			bufSize *= 2
			if bufSize > maxStreamInfoBuf {
				bufSize = maxStreamInfoBuf
			}
			continue
		}
		if streamNotFound(err) {
			return snapshot, nil
		}
		return xattrSnapshot{}, fmt.Errorf("enumerate alternate data streams: %w", err)
	}

	total := 0
	offset := 0
	for offset+fileStreamInfoHeaderSize <= len(buf) {
		nextOffset := binary.LittleEndian.Uint32(buf[offset : offset+4])
		nameBytes := int(binary.LittleEndian.Uint32(buf[offset+4 : offset+8]))
		streamSize := int64(binary.LittleEndian.Uint64(buf[offset+8 : offset+16]))
		if nameBytes < 0 || nameBytes%2 != 0 || offset+fileStreamInfoHeaderSize+nameBytes > len(buf) {
			break
		}
		if nameBytes > 0 {
			u16 := make([]uint16, nameBytes/2)
			nameStart := offset + fileStreamInfoHeaderSize
			for i := range u16 {
				u16[i] = binary.LittleEndian.Uint16(buf[nameStart+i*2 : nameStart+i*2+2])
			}
			streamName := windows.UTF16ToString(u16)
			if validNamedStream(streamName) {
				if streamSize < 0 || streamSize > maxADSValueBytes {
					return xattrSnapshot{}, fmt.Errorf("alternate data stream %s exceeds %d bytes", streamName, maxADSValueBytes)
				}
				stream, err := openStreamByHandle(handle, streamName, false)
				if err != nil {
					return xattrSnapshot{}, fmt.Errorf("open alternate data stream %s: %w", streamName, err)
				}
				value, readErr := io.ReadAll(io.LimitReader(stream, maxADSValueBytes+1))
				closeErr := stream.Close()
				if readErr != nil {
					return xattrSnapshot{}, fmt.Errorf("read alternate data stream %s: %w", streamName, readErr)
				}
				if closeErr != nil {
					return xattrSnapshot{}, fmt.Errorf("close alternate data stream %s: %w", streamName, closeErr)
				}
				if len(value) > maxADSValueBytes || total+len(value) > maxADSTotalBytes {
					return xattrSnapshot{}, fmt.Errorf("alternate data streams exceed preservation limit")
				}
				snapshot.streams[streamName] = value
				total += len(value)
			}
		}
		if nextOffset == 0 {
			break
		}
		if int(nextOffset) <= 0 || offset+int(nextOffset) > len(buf) {
			break
		}
		offset += int(nextOffset)
	}
	return snapshot, nil
}

func applyXattrsFD(f *os.File, snapshot xattrSnapshot) error {
	if len(snapshot.streams) == 0 {
		return nil
	}
	if f == nil {
		return os.ErrInvalid
	}
	defer runtime.KeepAlive(f)
	handle := windows.Handle(f.Fd())
	for streamName, value := range snapshot.streams {
		if !validNamedStream(streamName) {
			return fmt.Errorf("invalid alternate data stream name %q", streamName)
		}
		stream, err := openStreamByHandle(handle, streamName, true)
		if err != nil {
			return fmt.Errorf("create alternate data stream %s: %w", streamName, err)
		}
		if _, err := stream.Write(value); err != nil {
			_ = stream.Close()
			return fmt.Errorf("write alternate data stream %s: %w", streamName, err)
		}
		if err := stream.Sync(); err != nil {
			_ = stream.Close()
			return fmt.Errorf("sync alternate data stream %s: %w", streamName, err)
		}
		if err := stream.Close(); err != nil {
			return fmt.Errorf("close alternate data stream %s: %w", streamName, err)
		}
	}
	return nil
}
