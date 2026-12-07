//go:build windows

package main

import (
	"fmt"
	"os"
	"runtime"

	"golang.org/x/sys/windows"
)

var (
	aclKernel32 = windows.NewLazySystemDLL("kernel32.dll")
	reOpenFile  = aclKernel32.NewProc("ReOpenFile")
)

// Windows ACLs are represented by a security descriptor. Store its SDDL form
// while the replacement file is private, then apply the DACL to the temp file
// before the atomic replacement.
type aclSnapshot struct {
	sddl      string
	protected bool
}

func (s aclSnapshot) retainedBytes() int64 { return int64(len(s.sddl)) }

func aclSnapshotFromSD(sd *windows.SECURITY_DESCRIPTOR) (aclSnapshot, error) {
	if sd == nil {
		return aclSnapshot{}, nil
	}
	sddl := sd.String()
	if sddl == "" {
		return aclSnapshot{}, fmt.Errorf("read Windows ACL: empty security descriptor")
	}
	control, _, err := sd.Control()
	if err != nil {
		return aclSnapshot{}, fmt.Errorf("read Windows ACL control: %w", err)
	}
	return aclSnapshot{sddl: sddl, protected: control&windows.SE_DACL_PROTECTED != 0}, nil
}

func parseACLForApply(snapshot aclSnapshot) (*windows.ACL, windows.SECURITY_INFORMATION, error) {
	sd, err := windows.SecurityDescriptorFromString(snapshot.sddl)
	if err != nil {
		return nil, 0, fmt.Errorf("parse Windows ACL: %w", err)
	}
	dacl, _, err := sd.DACL()
	if err != nil {
		return nil, 0, fmt.Errorf("extract Windows ACL: %w", err)
	}
	securityInfo := windows.SECURITY_INFORMATION(windows.DACL_SECURITY_INFORMATION)
	if snapshot.protected {
		securityInfo |= windows.PROTECTED_DACL_SECURITY_INFORMATION
	} else {
		securityInfo |= windows.UNPROTECTED_DACL_SECURITY_INFORMATION
	}
	return dacl, securityInfo, nil
}

func captureACL(path string) (aclSnapshot, error) {
	if _, err := os.Lstat(path); err != nil {
		return aclSnapshot{}, err
	}
	securityInfo := windows.SECURITY_INFORMATION(windows.DACL_SECURITY_INFORMATION)
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, securityInfo)
	if err != nil {
		return aclSnapshot{}, fmt.Errorf("read Windows ACL: %w", err)
	}
	return aclSnapshotFromSD(sd)
}

func applyACL(path string, snapshot aclSnapshot) error {
	if snapshot.sddl == "" {
		return nil
	}
	dacl, securityInfo, err := parseACLForApply(snapshot)
	if err != nil {
		return err
	}
	if err := windows.SetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, securityInfo, nil, nil, dacl, nil); err != nil {
		return fmt.Errorf("apply Windows ACL: %w", err)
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
	securityInfo := windows.SECURITY_INFORMATION(windows.DACL_SECURITY_INFORMATION)
	sd, err := windows.GetSecurityInfo(windows.Handle(f.Fd()), windows.SE_FILE_OBJECT, securityInfo)
	if err != nil {
		return aclSnapshot{}, fmt.Errorf("read Windows ACL: %w", err)
	}
	return aclSnapshotFromSD(sd)
}

func applyACLFDInRoot(f *os.File, snapshot aclSnapshot) error {
	if snapshot.sddl == "" {
		return nil
	}
	if f == nil {
		return os.ErrInvalid
	}
	defer runtime.KeepAlive(f)
	dacl, securityInfo, err := parseACLForApply(snapshot)
	if err != nil {
		return err
	}
	// Go's (*os.Root).OpenFile does not request WRITE_DAC. Reopen the open
	// handle directly by handle (zero path lookup, zero reparse traversal).
	h, _, callErr := reOpenFile.Call(
		uintptr(windows.Handle(f.Fd())),
		uintptr(windows.READ_CONTROL|windows.WRITE_DAC),
		uintptr(windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE),
		uintptr(windows.FILE_FLAG_BACKUP_SEMANTICS|windows.FILE_FLAG_OPEN_REPARSE_POINT),
	)
	if windows.Handle(h) == windows.InvalidHandle || h == 0 {
		return fmt.Errorf("reopen handle for Windows ACL: %w", callErr)
	}
	dacHandle := windows.Handle(h)
	defer windows.CloseHandle(dacHandle)
	if err := windows.SetSecurityInfo(dacHandle, windows.SE_FILE_OBJECT, securityInfo, nil, nil, dacl, nil); err != nil {
		return fmt.Errorf("apply Windows ACL: %w", err)
	}
	return nil
}
