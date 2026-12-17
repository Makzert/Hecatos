package main

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode/utf8"
)

func absPath(p string) (string, error) {
	if strings.ContainsRune(p, '\x00') {
		return "", fmt.Errorf("path contains NUL byte")
	}
	abs, err := filepath.Abs(p)
	if err != nil {
		return "", err
	}
	return filepath.Clean(abs), nil
}

func sha256File(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func sha256FileInRoot(root *os.Root, rel string) (string, error) {
	f, err := root.Open(rel)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func parseExpectedSha256(value *string) (string, error) {
	if value == nil {
		return "", nil
	}
	expected := strings.ToLower(strings.TrimSpace(*value))
	if !isHex64(expected) {
		return "", fmt.Errorf("expectedSha256 must be a 64-character hex string")
	}
	return expected, nil
}

type writeConflictError struct {
	Path     string
	Expected string
	Actual   string
}

func (e *writeConflictError) Error() string {
	if e.Actual == "" {
		return fmt.Sprintf("write conflict: %s was removed or is no longer readable", e.Path)
	}
	return fmt.Sprintf("write conflict: %s changed since expectedSha256", e.Path)
}

func checkExpectedSha256(path, expected string) error {
	if expected == "" {
		return nil
	}
	actual, err := sha256File(path)
	if err != nil {
		if os.IsNotExist(err) {
			return &writeConflictError{Path: path, Expected: expected}
		}
		return err
	}
	if subtle.ConstantTimeCompare([]byte(actual), []byte(expected)) != 1 {
		return &writeConflictError{Path: path, Expected: expected, Actual: actual}
	}
	return nil
}

func checkExpectedSha256InRoot(root *os.Root, rel, fullAbs, expected string) error {
	if expected == "" {
		return nil
	}
	actual, err := sha256FileInRoot(root, rel)
	if err != nil {
		if os.IsNotExist(err) {
			return &writeConflictError{Path: fullAbs, Expected: expected}
		}
		return err
	}
	if subtle.ConstantTimeCompare([]byte(actual), []byte(expected)) != 1 {
		return &writeConflictError{Path: fullAbs, Expected: expected, Actual: actual}
	}
	return nil
}

func writeError(err error, path string) (map[string]any, int) {
	if errors.Is(err, errPathForbidden) {
		return map[string]any{"error": err.Error()}, http.StatusForbidden
	}
	var conflict *writeConflictError
	if errors.As(err, &conflict) {
		result := map[string]any{
			"error":          err.Error(),
			"conflict":       true,
			"path":           path,
			"expectedSha256": conflict.Expected,
		}
		if conflict.Actual != "" {
			result["actualSha256"] = conflict.Actual
		}
		return result, http.StatusConflict
	}
	var commitErr *atomicCommitError
	if errors.As(err, &commitErr) && commitErr.Published {
		if commitErr.Path != "" {
			path = commitErr.Path
		}
		return map[string]any{"error": err.Error(), "errorCode": "file_publication_unknown", "status": "unknown", "published": true, "path": path}, http.StatusInternalServerError
	}
	return map[string]any{"error": err.Error()}, http.StatusInternalServerError
}

func handleRead(b reqBody) (map[string]any, int) {
	return handleReadWithConfig(nil, b)
}

func handleReadWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	res, status, _ := handleReadWithContext(context.Background(), cfg, b)
	return res, status
}

func handleReadWithContext(ctx context.Context, cfg *config, b reqBody) (map[string]any, int, bool) {
	if b.Path == nil {
		return nil, http.StatusBadRequest, false
	}
	if b.Grep == nil && (b.IsRegex != nil || b.CaseSensitive != nil || b.ContextLines != nil || b.MatchOffset != nil) {
		return map[string]any{"error": "isRegex, caseSensitive, contextLines, and matchOffset require grep", "errorCode": "invalid_read_params"}, http.StatusBadRequest, false
	}
	p, errmsg, status := resolveSafePath(cfg, *b.Path, true)
	if status != 0 {
		return map[string]any{"error": errmsg}, status, false
	}
	if b.Grep != nil {
		res, st := handleReadGrep(ctx, cfg, p, b)
		return res, st, true
	}
	textMode := b.Text != nil && *b.Text || b.Text == nil && b.SourceEncoding != nil
	textBytePage := textMode && (b.Offset != nil || b.Limit != nil)
	if b.StartLine != nil || b.EndLine != nil || b.TailLines != nil || (b.MaxBytes != nil && !textBytePage) {
		res, st := handleReadStreamingLines(ctx, cfg, p, b)
		return res, st, true
	}
	if textMode {
		source := "auto"
		if b.SourceEncoding != nil {
			source = *b.SourceEncoding
		}
		if _, err := normalizeSourceEncoding(source); err != nil {
			return map[string]any{"error": err.Error(), "errorCode": "invalid_source_encoding"}, http.StatusBadRequest, false
		}
		if b.Offset != nil || b.Limit != nil {
			res, st := handleReadTextByteRange(ctx, cfg, p, b, source)
			return res, st, true
		}
		raw, release, err := readBoundedTextFileWithConfig(cfg, p)
		if err != nil {
			res, st := textFileFailure(err, p)
			return res, st, false
		}
		defer release()
		doc, err := decodeTextFile(raw, source)
		if err != nil {
			return map[string]any{"error": err.Error(), "errorCode": "text_decode_failed", "path": p}, http.StatusUnsupportedMediaType, false
		}
		hash := sha256.Sum256(raw)
		return map[string]any{"path": p, "offset": 0, "bytes": len(raw), "textBytes": len(doc.Text), "truncated": false, "encoding": "utf8", "sourceEncoding": doc.SourceEncoding, "bom": len(doc.BOM) > 0, "content": doc.Text, "sha256": hex.EncodeToString(hash[:])}, http.StatusOK, false
	}
	var offset int64
	if b.Offset != nil && *b.Offset > 0 {
		offset = *b.Offset
	}
	limit := int64(65_536)
	if b.Limit != nil && *b.Limit > 0 {
		limit = *b.Limit
	}
	if limit > maxRead {
		limit = maxRead
	}

	f, err := openInRootNoSymlink(cfg, p)
	if err != nil {
		if errors.Is(err, errPathForbidden) {
			return map[string]any{"error": err.Error()}, http.StatusForbidden, false
		}
		return map[string]any{"error": fmt.Sprintf("cannot open %s: %v", p, err)}, http.StatusNotFound, false
	}
	defer f.Close()

	buf := make([]byte, limit)
	n, err := f.ReadAt(buf, offset)
	if err != nil && !errors.Is(err, io.EOF) {
		return map[string]any{"error": fmt.Sprintf("cannot read %s: %v", p, err)}, http.StatusInternalServerError, false
	}
	data := buf[:n]

	binary := strings.IndexByte(string(data), 0) >= 0 || !utf8.Valid(data)
	content := string(data)
	encoding := "utf8"
	if binary {
		encoding = "base64"
		content = base64.StdEncoding.EncodeToString(data)
	}
	result := map[string]any{
		"path":      p,
		"offset":    offset,
		"bytes":     n,
		"truncated": int64(n) == limit,
		"encoding":  encoding,
		"content":   content,
	}
	if b.Hash != nil && *b.Hash {
		if _, err := f.Seek(0, 0); err != nil {
			return map[string]any{"error": "cannot seek for hash: " + err.Error()}, http.StatusInternalServerError, false
		}
		h := sha256.New()
		if _, err := io.Copy(h, f); err != nil {
			return map[string]any{"error": "cannot hash file: " + err.Error()}, http.StatusInternalServerError, false
		}
		result["sha256"] = hex.EncodeToString(h.Sum(nil))
	}
	return result, http.StatusOK, false
}

func handleWrite(b reqBody) (map[string]any, int) {
	return handleWriteWithConfig(nil, b)
}

func handleWriteWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	if allowlistBlocksUnrootedWrite(cfg) {
		return map[string]any{"error": allowlistUnrootedWriteDeniedMsg}, http.StatusForbidden
	}
	if b.Path == nil {
		return nil, http.StatusBadRequest
	}
	p, errmsg, status := resolveSafePath(cfg, *b.Path, true)
	if status != 0 {
		return map[string]any{"error": errmsg}, status
	}
	var err error
	encoding := "utf8"
	if b.Encoding != nil {
		encoding = *b.Encoding
		if encoding != "base64" && encoding != "utf8" {
			return map[string]any{"error": "encoding must be utf8 or base64; sourceEncoding selects a text character set"}, 400
		}
	}
	content := ""
	if b.Content != nil {
		content = *b.Content
	}
	var data []byte
	if encoding == "base64" {
		data, err = base64.StdEncoding.DecodeString(content)
		if err != nil {
			return nil, http.StatusBadRequest
		}
	} else {
		if len(content) > maxTextViewBytes {
			return textFileFailure(errTextFileTooLarge, p)
		}
		source := "utf8"
		if b.SourceEncoding != nil {
			source = *b.SourceEncoding
		}
		release, e := reserveTextFileBytesWithConfig(cfg, min(int64(len(content)), int64(maxTextFileBytes)))
		if e != nil {
			return textFileFailure(e, p)
		}
		defer release()
		data, err = encodeTextInput(content, source)
		if err != nil {
			return map[string]any{"error": err.Error(), "errorCode": "text_encode_failed"}, 400
		}
		if len(data) > maxTextFileBytes {
			return textFileFailure(errTextFileTooLarge, p)
		}
	}
	expected, err := parseExpectedSha256(b.ExpectedSha256)
	if err != nil {
		return map[string]any{"error": err.Error()}, http.StatusBadRequest
	}

	unlock := lockWritePathWithConfig(cfg, p)
	defer unlock()
	if hasSandboxRoots(cfg) {
		root, rel, rerr := cfg.openRootFor(p)
		if rerr != nil {
			return map[string]any{"error": rerr.Error()}, http.StatusForbidden
		}
		if err := atomicWriteFileInRoot(root, rel, p, data, 0o644, expected); err != nil {
			return writeError(err, p)
		}
	} else {
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			return map[string]any{"error": "mkdir failed: " + err.Error()}, http.StatusInternalServerError
		}
		if err := atomicWriteFile(p, data, 0o644, expected); err != nil {
			return writeError(err, p)
		}
	}
	sum := sha256.Sum256(data)
	return map[string]any{"path": p, "bytes": len(data), "sha256": hex.EncodeToString(sum[:])}, http.StatusOK
}

func handleEdit(b reqBody) (map[string]any, int) {
	return handleEditWithConfig(nil, b)
}

func handleEditWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	if allowlistBlocksUnrootedWrite(cfg) {
		return map[string]any{"error": allowlistUnrootedWriteDeniedMsg}, http.StatusForbidden
	}
	if b.Path == nil || b.Edits == nil || len(*b.Edits) == 0 {
		return map[string]any{"error": "path and edits are required"}, http.StatusBadRequest
	}
	p, errmsg, status := resolveSafePath(cfg, *b.Path, true)
	if status != 0 {
		return map[string]any{"error": errmsg}, status
	}
	expected, err := parseExpectedSha256(b.ExpectedSha256)
	if err != nil {
		return map[string]any{"error": err.Error()}, http.StatusBadRequest
	}
	unlock := lockWritePathWithConfig(cfg, p)
	defer unlock()
	var root *os.Root
	var rel string
	var data []byte
	var release func()
	if hasSandboxRoots(cfg) {
		var rerr error
		root, rel, rerr = cfg.openRootFor(p)
		if rerr != nil {
			return map[string]any{"error": rerr.Error()}, http.StatusForbidden
		}
		data, release, err = readBoundedTextFileInRootWithConfig(cfg, root, rel, p)
	} else {
		data, release, err = readBoundedTextFileWithConfig(cfg, p)
	}
	if err != nil {
		return textFileFailure(err, p)
	}
	defer release()
	sumBefore := sha256.Sum256(data)
	actualBefore := hex.EncodeToString(sumBefore[:])
	if expected != "" && expected != actualBefore {
		return writeError(&writeConflictError{Path: p, Expected: expected, Actual: actualBefore}, p)
	}
	if expected == "" {
		expected = actualBefore
	}
	source := "auto"
	if b.SourceEncoding != nil {
		source = *b.SourceEncoding
	}
	doc, err := decodeTextFile(data, source)
	if err != nil {
		return map[string]any{"error": err.Error(), "errorCode": "text_decode_failed", "path": p}, http.StatusUnsupportedMediaType
	}
	content := doc.Text
	if strings.ContainsRune(content, '\x00') {
		return map[string]any{"error": "cannot edit binary file: " + p}, http.StatusBadRequest
	}

	type op struct {
		start   int
		end     int
		newText string
	}
	ops := make([]op, 0, len(*b.Edits))
	finalBytes := int64(len(content))
	for i, e := range *b.Edits {
		if e.OldText == "" {
			return map[string]any{"error": fmt.Sprintf("edit #%d: oldText must not be empty", i)}, http.StatusBadRequest
		}
		n := strings.Count(content, e.OldText)
		if n == 0 {
			return map[string]any{"error": fmt.Sprintf("edit #%d: oldText not found in %s", i, p)}, http.StatusBadRequest
		}
		if n > 1 {
			return map[string]any{"error": fmt.Sprintf("edit #%d: oldText matches %d times (must be unique)", i, n)}, http.StatusBadRequest
		}
		idx := strings.Index(content, e.OldText)
		ops = append(ops, op{start: idx, end: idx + len(e.OldText), newText: e.NewText})
		finalBytes += int64(len(e.NewText)) - int64(len(e.OldText))
	}
	if finalBytes < 0 || finalBytes > maxTextViewBytes {
		return textFileFailure(errTextFileTooLarge, p)
	}
	if growth := finalBytes - int64(len(content)); growth > 0 {
		finish, e := reserveTextFileCreditWithConfig(cfg, growth*3)
		if e != nil {
			return textFileFailure(e, p)
		}
		defer finish()
	}

	sort.Slice(ops, func(i, j int) bool { return ops[i].start < ops[j].start })
	for i := 1; i < len(ops); i++ {
		if ops[i].start < ops[i-1].end {
			return map[string]any{"error": fmt.Sprintf("edits #%d and #%d overlap", i-1, i)}, http.StatusBadRequest
		}
	}

	var edited strings.Builder
	edited.Grow(int(finalBytes))
	at := 0
	for _, o := range ops {
		edited.WriteString(content[at:o.start])
		edited.WriteString(o.newText)
		at = o.end
	}
	edited.WriteString(content[at:])
	updated, err := doc.Encode(edited.String())
	if err != nil {
		return map[string]any{"error": err.Error(), "errorCode": "text_encode_failed", "path": p}, http.StatusBadRequest
	}
	if root != nil {
		if err := atomicWriteFileInRoot(root, rel, p, updated, 0o644, expected); err != nil {
			return writeError(err, p)
		}
	} else {
		if err := atomicWriteFile(p, updated, 0o644, expected); err != nil {
			return writeError(err, p)
		}
	}
	sum := sha256.Sum256(updated)
	return map[string]any{"path": p, "applied": len(ops), "sourceEncoding": doc.SourceEncoding, "bom": len(doc.BOM) > 0, "sha256": hex.EncodeToString(sum[:])}, http.StatusOK
}

func textFileFailure(err error, path string) (map[string]any, int) {
	if errors.Is(err, errPathForbidden) {
		return map[string]any{"path": path, "error": err.Error(), "errorCode": "path_forbidden"}, http.StatusForbidden
	}
	code, status := "text_file_unavailable", http.StatusInternalServerError
	switch {
	case errors.Is(err, errTextCapacity):
		code, status = "text_capacity_exhausted", 429
	case errors.Is(err, errTextFileTooLarge):
		code, status = "text_file_too_large", 413
	case errors.Is(err, errTextFileChanged):
		code, status = "text_file_changed", 409
	case os.IsNotExist(err):
		status = 404
	}
	return map[string]any{"path": path, "error": err.Error(), "errorCode": code}, status
}

func handleListWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	p := "."
	if b.Path != nil && *b.Path != "" {
		var errmsg string
		var status int
		p, errmsg, status = resolveSafePath(cfg, *b.Path, true)
		if status != 0 {
			return map[string]any{"error": errmsg}, status
		}
	} else if hasSandboxRoots(cfg) {
		var errmsg string
		var status int
		p, errmsg, status = resolveSafePath(cfg, ".", true)
		if status != 0 {
			return map[string]any{"error": errmsg}, status
		}
	}
	var entries []os.DirEntry
	var err error
	if hasSandboxRoots(cfg) {
		dirFile, oerr := openInRootNoSymlink(cfg, p)
		if oerr != nil {
			if errors.Is(oerr, errPathForbidden) {
				return map[string]any{"error": oerr.Error()}, http.StatusForbidden
			}
			return map[string]any{"error": fmt.Sprintf("cannot list %s: %v", p, oerr)}, http.StatusNotFound
		}
		entries, err = dirFile.ReadDir(-1)
		_ = dirFile.Close()
	} else {
		entries, err = os.ReadDir(p)
	}
	if err != nil {
		return map[string]any{"error": fmt.Sprintf("cannot list %s: %v", p, err)}, http.StatusNotFound
	}
	type item struct {
		Name string `json:"name"`
		Type string `json:"type"`
		Size *int64 `json:"size"`
	}
	items := make([]item, 0, len(entries))
	for _, e := range entries {
		it := item{Name: e.Name()}
		if e.IsDir() {
			it.Type = "dir"
		} else if e.Type().IsRegular() {
			it.Type = "file"
			if info, err := e.Info(); err == nil {
				sz := info.Size()
				it.Size = &sz
			}
		} else {
			it.Type = "other"
		}
		items = append(items, it)
	}
	sort.SliceStable(items, func(i, j int) bool {
		if items[i].Type != items[j].Type {
			return items[i].Type == "dir"
		}
		return items[i].Name < items[j].Name
	})
	return map[string]any{"path": p, "entries": items}, http.StatusOK
}

func handleFsStat(b reqBody) (map[string]any, int) {
	return handleFsStatWithConfig(nil, b)
}

func handleFsStatWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	if b.Path == nil {
		return map[string]any{"error": "path is required"}, http.StatusBadRequest
	}
	p, errmsg, status := resolveSafePath(cfg, *b.Path, false)
	if status != 0 {
		return map[string]any{"error": errmsg}, status
	}
	var root *os.Root
	var rel string
	var st os.FileInfo
	var err error
	if hasSandboxRoots(cfg) {
		var rerr error
		root, rel, rerr = cfg.openRootFor(p)
		if rerr != nil {
			return map[string]any{"error": rerr.Error()}, http.StatusForbidden
		}
		st, err = root.Lstat(rel)
	} else {
		st, err = os.Lstat(p)
	}
	if err != nil {
		return map[string]any{"path": p, "exists": false, "type": "missing"}, http.StatusOK
	}
	mode := st.Mode()
	typ := "other"
	switch {
	case mode.IsDir():
		typ = "dir"
	case mode.IsRegular():
		typ = "file"
	case mode&os.ModeSymlink != 0:
		typ = "symlink"
	}
	result := map[string]any{
		"path":       p,
		"exists":     true,
		"type":       typ,
		"size":       st.Size(),
		"mode":       mode.String(),
		"modifiedAt": st.ModTime(),
		"isDir":      mode.IsDir(),
	}
	if b.Hash != nil && *b.Hash && mode.IsRegular() {
		var sum string
		var hashErr error
		if root != nil {
			sum, hashErr = sha256FileInRoot(root, rel)
		} else {
			sum, hashErr = sha256File(p)
		}
		if hashErr != nil {
			return map[string]any{"error": "hash failed: " + hashErr.Error()}, http.StatusInternalServerError
		}
		result["sha256"] = sum
	}
	return result, http.StatusOK
}
