package main

import (
	"errors"
	"fmt"
	"io"
	"os"
)

const maxTextFileBytes = 8 << 20
const maxTextViewBytes = 16 << 20
const textFileCreditBytes = 64 << 20

var errTextFileTooLarge = errors.New("text file too large")
var errTextCapacity = errors.New("text operation capacity exhausted")
var errTextFileChanged = errors.New("file changed while reading")

func reserveTextFileBytes(size int64) (func(), error) {
	return reserveTextFileBytesWithConfig(nil, size)
}

func reserveTextFileBytesWithConfig(cfg *config, size int64) (func(), error) {
	if size < 0 || size > maxTextFileBytes {
		return nil, fmt.Errorf("%w: maximum %d bytes; use raw reads or file transfer", errTextFileTooLarge, maxTextFileBytes)
	}
	// Credit covers raw input, bounded decoded/edited text and encoding scratch.
	// It is a logical admission bound, not a claim about the Go process RSS.
	charge := size*7 + (64 << 10)
	return reserveTextFileCreditWithConfig(cfg, charge)
}

func reserveTextFileCredit(charge int64) (func(), error) {
	return reserveTextFileCreditWithConfig(nil, charge)
}

func reserveTextFileCreditWithConfig(cfg *config, charge int64) (func(), error) {
	release, ok := cfg.runtimeState().textCredits.Reserve(charge)
	if !ok {
		return nil, errTextCapacity
	}
	return release, nil
}

func readBoundedTextFromFile(f *os.File) ([]byte, func(), error) {
	return readBoundedTextFromFileWithConfig(nil, f)
}

func readBoundedTextFromFileWithConfig(cfg *config, f *os.File) ([]byte, func(), error) {
	info, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, nil, fmt.Errorf("text operation requires a regular file")
	}
	release, err := reserveTextFileBytesWithConfig(cfg, info.Size())
	if err != nil {
		return nil, nil, err
	}
	raw, err := io.ReadAll(io.LimitReader(f, info.Size()+1))
	if err != nil {
		release()
		return nil, nil, err
	}
	if int64(len(raw)) != info.Size() {
		release()
		return nil, nil, errTextFileChanged
	}
	return raw, release, nil
}

func readBoundedTextFile(path string) ([]byte, func(), error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	return readBoundedTextFromFile(f)
}

func readBoundedTextFileInRoot(root *os.Root, rel, fullAbs string) ([]byte, func(), error) {
	return readBoundedTextFileInRootWithConfig(nil, root, rel, fullAbs)
}

func readBoundedTextFileInRootWithConfig(cfg *config, root *os.Root, rel, fullAbs string) ([]byte, func(), error) {
	f, err := openRootFileNoSymlink(root, rel, fullAbs)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	return readBoundedTextFromFileWithConfig(cfg, f)
}

func readBoundedTextFileWithConfig(cfg *config, fullAbs string) ([]byte, func(), error) {
	f, err := openInRootNoSymlink(cfg, fullAbs)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	return readBoundedTextFromFileWithConfig(cfg, f)
}
