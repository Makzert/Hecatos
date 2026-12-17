package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

const (
	maxPagedReadBytes       = 24 << 10 // 24 KiB raw & JSON-escaped ceiling (leaves >8 KiB under 32 KiB modelResultBytes)
	maxPagedReadLines       = 2000
	maxStreamingLineBuf     = 64 << 10
	exactTotalLinesMaxBytes = 16 << 20
	maxBackwardTailScan     = 8 << 20
	streamingLineCredit     = 512 << 10
	streamingGrepCredit     = 1 << 20

	maxGrepPatternBytes   = 4096
	maxGrepContextLines   = 10
	maxGrepDepth          = 32
	maxGrepEntries        = 10_000
	maxGrepFiles          = 2_000
	maxGrepDirFileSize    = 16 << 20
	maxGrepSingleFileSize = 256 << 20
	maxGrepTotalScanBytes = 64 << 20
	maxGrepMatches        = 200
	maxGrepMatchOffset    = 100_000
)

// jsonEscapedBodyBytes computes the exact UTF-8 byte length that Go's
// encoding/json (and JS JSON.stringify + HTML-safe escaping) uses to encode s,
// excluding surrounding quotes, in O(N) with zero heap allocations.
func jsonEscapedBodyBytes(s string) int {
	n := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch c {
		case '"', '\\', '\b', '\f', '\n', '\r', '\t':
			n += 2
		case '<', '>', '&':
			n += 6
		default:
			if c < 0x20 {
				n += 6
			} else if c == 0xe2 && i+2 < len(s) && s[i+1] == 0x80 && (s[i+2] == 0xa8 || s[i+2] == 0xa9) {
				n += 6
				i += 2
			} else {
				n++
			}
		}
	}
	return n
}

func fitsPagedReadBudget(s string, maxOut int) bool {
	return len(s) <= maxOut && jsonEscapedBodyBytes(s) <= maxOut
}

// trimUTF8ToJsonBudget truncates valid UTF-8 string s on a clean rune boundary
// so both raw UTF-8 bytes and JSON-escaped body bytes are <= maxOut.
func trimUTF8ToJsonBudget(s string, maxOut int) (string, bool) {
	if maxOut <= 0 {
		return "", len(s) > 0
	}
	if fitsPagedReadBudget(s, maxOut) {
		return s, false
	}
	n := 0
	for i := 0; i < len(s); {
		r, size := utf8.DecodeRuneInString(s[i:])
		cost := size
		switch r {
		case '"', '\\', '\b', '\f', '\n', '\r', '\t':
			cost = 2
		case '<', '>', '&', '\u2028', '\u2029':
			cost = 6
		default:
			if r < 0x20 {
				cost = 6
			}
		}
		if i+size > maxOut || n+cost > maxOut {
			return s[:i], true
		}
		n += cost
		i += size
	}
	return s, false
}

// lstatTargetBeforeOpen inspects p via Lstat (through *os.Root when --root is
// configured) before calling open(2), rejecting symlinks, Windows NTFS
// junctions, FIFOs, sockets, and device nodes so open(2) never blocks on pipes.
func lstatTargetBeforeOpen(cfg *config, p string) (os.FileInfo, map[string]any, int) {
	if hasSandboxRoots(cfg) {
		root, rel, err := cfg.openRootFor(p)
		if err != nil {
			return nil, map[string]any{"error": err.Error(), "errorCode": "path_forbidden"}, http.StatusForbidden
		}
		st, err := root.Lstat(rel)
		if err != nil {
			if os.IsNotExist(err) {
				return nil, map[string]any{"error": fmt.Sprintf("cannot open %s: %v", p, err)}, http.StatusNotFound
			}
			return nil, map[string]any{"error": err.Error()}, http.StatusForbidden
		}
		if rel != "." {
			if isLink, lerr := isRootLinkOrJunction(root, rel, st); lerr != nil || isLink {
				return nil, map[string]any{"error": fmt.Sprintf("symlinks are not permitted under --root: %s", p), "errorCode": "path_forbidden"}, http.StatusForbidden
			}
		}
		return st, nil, 0
	}
	st, err := os.Lstat(p)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, map[string]any{"error": fmt.Sprintf("cannot open %s: %v", p, err)}, http.StatusNotFound
		}
		return nil, map[string]any{"error": err.Error()}, http.StatusInternalServerError
	}
	if isLink, lerr := isLinkOrJunction(p, st); lerr != nil || isLink {
		return nil, map[string]any{"error": fmt.Sprintf("target is a symlink or junction: %s", p), "errorCode": "symlink_unsupported"}, http.StatusBadRequest
	}
	return st, nil, 0
}

func openVerifiedRegularFile(cfg *config, p string) (*os.File, os.FileInfo, map[string]any, int) {
	st, errPayload, status := lstatTargetBeforeOpen(cfg, p)
	if status != 0 {
		return nil, nil, errPayload, status
	}
	if st.IsDir() {
		return nil, nil, map[string]any{"error": fmt.Sprintf("%s is a directory; use node_list or pass grep to search", p), "errorCode": "is_directory"}, http.StatusBadRequest
	}
	if !st.Mode().IsRegular() {
		return nil, nil, map[string]any{"error": fmt.Sprintf("%s is not a regular file", p), "errorCode": "not_regular_file"}, http.StatusBadRequest
	}
	f, err := openInRootNoSymlink(cfg, p)
	if err != nil {
		if errors.Is(err, errPathForbidden) {
			return nil, nil, map[string]any{"error": err.Error(), "errorCode": "path_forbidden"}, http.StatusForbidden
		}
		return nil, nil, map[string]any{"error": fmt.Sprintf("cannot open %s: %v", p, err)}, http.StatusNotFound
	}
	fst, err := f.Stat()
	if err != nil || !fst.Mode().IsRegular() {
		_ = f.Close()
		return nil, nil, map[string]any{"error": fmt.Sprintf("%s is not a regular file", p), "errorCode": "not_regular_file"}, http.StatusBadRequest
	}
	return f, fst, nil, 0
}

// verifiedUTF8LeadSkip checks whether offset > textStart lands inside a valid
// multi-byte UTF-8 rune by reading 1..3 preceding bytes from f; returns 1..3
// continuation bytes to skip only when a valid UTF-8 rune genuinely spans offset.
func verifiedUTF8LeadSkip(f *os.File, textStart, offset int64, fwdSlice []byte) int {
	if offset <= textStart || len(fwdSlice) == 0 || utf8.RuneStart(fwdSlice[0]) {
		return 0
	}
	backOff := max(textStart, offset-3)
	backWant := int(offset - backOff)
	var backBuf [3]byte
	if backN, berr := f.ReadAt(backBuf[:backWant], backOff); (berr == nil || errors.Is(berr, io.EOF)) && backN == backWant {
		var probe [7]byte
		copy(probe[:backN], backBuf[:backN])
		fwd := min(4, len(fwdSlice))
		copy(probe[backN:backN+fwd], fwdSlice[:fwd])
		pLen := backN + fwd
		for idx := 0; idx < backN; {
			r, sz := utf8.DecodeRune(probe[idx:pLen])
			if r == utf8.RuneError && sz == 1 {
				idx++
				continue
			}
			if idx+sz > backN {
				return (idx + sz) - backN
			}
			idx += sz
		}
	}
	return 0
}

func computeFileSHA256WithContext(ctx context.Context, f *os.File) (string, error) {
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	h := sha256.New()
	buf := make([]byte, 64<<10)
	for {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		n, err := f.Read(buf)
		if n > 0 {
			_, _ = h.Write(buf[:n])
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return "", err
		}
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// handleReadTextByteRange serves text:true (or sourceEncoding) + offset/limit
// without throwing 400 text_byte_range_unsupported or returning base64 on
// mid-character UTF-8 splits.
func handleReadTextByteRange(ctx context.Context, cfg *config, p string, b reqBody, source string) (map[string]any, int) {
	if b.Text != nil && !*b.Text {
		return map[string]any{"error": "conflicting text:false", "errorCode": "invalid_read_params"}, http.StatusBadRequest
	}
	maxOut := maxPagedReadBytes
	if b.MaxBytes != nil {
		if *b.MaxBytes < 1 || *b.MaxBytes > maxPagedReadBytes {
			return map[string]any{"error": fmt.Sprintf("maxBytes must be between 1 and %d", maxPagedReadBytes), "errorCode": "invalid_read_params"}, http.StatusBadRequest
		}
		maxOut = *b.MaxBytes
	}
	var reqOffset int64
	if b.Offset != nil {
		if *b.Offset < 0 {
			return map[string]any{"error": "offset must be >= 0", "errorCode": "invalid_read_params"}, http.StatusBadRequest
		}
		reqOffset = *b.Offset
	}
	limit := int64(maxPagedReadBytes)
	limitClamped := false
	if b.Limit != nil {
		if *b.Limit <= 0 {
			return map[string]any{"error": "limit must be >= 1", "errorCode": "invalid_read_params"}, http.StatusBadRequest
		}
		if *b.Limit > limit {
			limitClamped = true
		} else {
			limit = *b.Limit
		}
	}

	normalized, err := normalizeSourceEncoding(source)
	if err != nil {
		return map[string]any{"error": err.Error(), "errorCode": "invalid_source_encoding"}, http.StatusBadRequest
	}

	f, fst, errPayload, status := openVerifiedRegularFile(cfg, p)
	if status != 0 {
		return errPayload, status
	}
	defer f.Close()

	fileSize := fst.Size()
	var hdr [4]byte
	hdrN, _ := f.ReadAt(hdr[:], 0)
	detectedEnc, bomLen := resolveTextBOM(hdr[:hdrN], normalized)

	// Non-UTF-8 encodings (UTF-16LE/BE, GBK, GB18030) decode bounded text from the
	// already-verified *os.File handle, then slice decoded UTF-8 cleanly on rune boundaries.
	if detectedEnc != "utf8" {
		if _, serr := f.Seek(0, io.SeekStart); serr != nil {
			return map[string]any{"error": "cannot seek file: " + serr.Error()}, http.StatusInternalServerError
		}
		raw, release, rerr := readBoundedTextFromFileWithConfig(cfg, f)
		if rerr != nil {
			return textFileFailure(rerr, p)
		}
		defer release()
		doc, derr := decodeTextFile(raw, normalized)
		if derr != nil {
			errCode := "text_decode_failed"
			if strings.Contains(derr.Error(), "binary NUL") {
				errCode = "binary_file"
			}
			return map[string]any{"error": derr.Error(), "errorCode": errCode, "path": p}, http.StatusUnsupportedMediaType
		}
		text := doc.Text
		textLen := int64(len(text))
		if reqOffset >= textLen {
			out := map[string]any{
				"path": p, "offset": textLen, "bytes": 0, "textBytes": textLen,
				"nextOffset": textLen, "eof": true, "truncated": false,
				"encoding": "utf8", "sourceEncoding": doc.SourceEncoding, "bom": len(doc.BOM) > 0, "content": "",
			}
			if b.Hash != nil && *b.Hash {
				sum := sha256.Sum256(raw)
				out["sha256"] = hex.EncodeToString(sum[:])
			}
			return out, http.StatusOK
		}
		aligned := reqOffset
		for aligned < textLen && !utf8.RuneStart(text[aligned]) {
			aligned++
		}
		end := aligned + limit
		if end > textLen {
			end = textLen
		}
		for end > aligned && end < textLen && !utf8.RuneStart(text[end]) {
			end--
		}
		sliced, jsonTrimmed := trimUTF8ToJsonBudget(text[aligned:end], maxOut)
		if len(sliced) == 0 && aligned < textLen {
			return map[string]any{"error": "limit is smaller than the UTF-8 character at offset", "errorCode": "invalid_read_params"}, http.StatusBadRequest
		}
		nextOff := aligned + int64(len(sliced))
		eof := nextOff >= textLen
		out := map[string]any{
			"path": p, "offset": aligned, "bytes": len(sliced), "textBytes": textLen,
			"nextOffset": nextOff, "eof": eof, "truncated": jsonTrimmed || ((b.Limit == nil || limitClamped) && !eof),
			"encoding": "utf8", "sourceEncoding": doc.SourceEncoding, "bom": len(doc.BOM) > 0, "content": sliced,
		}
		if b.Hash != nil && *b.Hash {
			sum := sha256.Sum256(raw)
			out["sha256"] = hex.EncodeToString(sum[:])
		}
		return out, http.StatusOK
	}

	// Fast O(1)-memory UTF-8 path (supports multi-GB files).
	release, cerr := reserveTextFileCreditWithConfig(cfg, streamingLineCredit)
	if cerr != nil {
		return textFileFailure(cerr, p)
	}
	defer release()

	hasBOM := bomLen == 3
	alignedOffset := reqOffset
	if hasBOM && alignedOffset < 3 {
		alignedOffset = 3
	}
	if alignedOffset >= fileSize {
		out := map[string]any{
			"path": p, "offset": fileSize, "bytes": 0, "fileBytes": fileSize,
			"nextOffset": fileSize, "eof": true, "truncated": false,
			"encoding": "utf8", "sourceEncoding": "utf8", "bom": hasBOM, "content": "",
		}
		if b.Hash != nil && *b.Hash {
			sum, herr := computeFileSHA256WithContext(ctx, f)
			if herr != nil {
				return map[string]any{"error": "cannot hash file: " + herr.Error()}, http.StatusInternalServerError
			}
			out["sha256"] = sum
		}
		return out, http.StatusOK
	}

	readSize := limit + 6
	if rem := fileSize - alignedOffset; rem < readSize {
		readSize = rem
	}
	buf := make([]byte, readSize)
	n, rerr := f.ReadAt(buf, alignedOffset)
	if rerr != nil && !errors.Is(rerr, io.EOF) {
		return map[string]any{"error": fmt.Sprintf("cannot read %s: %v", p, rerr)}, http.StatusInternalServerError
	}
	fullSlice := buf[:n]

	// Only skip leading UTF-8 continuation bytes when caller seeked past start-of-text
	// AND the preceding 1..3 bytes in the file actually form a valid multi-byte UTF-8 rune
	// spanning alignedOffset (so corrupt bytes like GBK 0xB0 0xA1 at offset 0 or invalid
	// 0x80 across page boundaries fail closed with 415 text_decode_failed).
	leadSkip := verifiedUTF8LeadSkip(f, int64(bomLen), alignedOffset, fullSlice)
	alignedOffset += int64(leadSkip)
	afterSkip := fullSlice[leadSkip:]
	rawSlice := afterSkip
	if int64(len(rawSlice)) > limit {
		rawSlice = rawSlice[:limit]
	}
	if bytes.IndexByte(rawSlice, 0) >= 0 {
		return map[string]any{"error": "binary file contains NUL bytes; use text:false for raw byte reads", "errorCode": "binary_file", "path": p}, http.StatusUnsupportedMediaType
	}

	// Only trim trailing incomplete UTF-8 bytes when lookahead in afterSkip proves
	// they are the prefix of a valid multi-byte UTF-8 rune spanning past limit.
	if int64(len(afterSkip)) > limit && !utf8.Valid(rawSlice) {
		for trim := 1; trim <= 3 && trim <= len(rawSlice); trim++ {
			k := len(rawSlice) - trim
			if !utf8.Valid(rawSlice[:k]) {
				continue
			}
			r, sz := utf8.DecodeRune(afterSkip[k:])
			if !(r == utf8.RuneError && sz == 1) && k+sz > len(rawSlice) {
				rawSlice = rawSlice[:k]
				break
			}
		}
	}
	if !utf8.Valid(rawSlice) {
		return map[string]any{"error": "file slice is not valid UTF-8; specify sourceEncoding (e.g. gbk) or text:false", "errorCode": "text_decode_failed", "path": p}, http.StatusUnsupportedMediaType
	}

	slicedStr, jsonTrimmed := trimUTF8ToJsonBudget(string(rawSlice), maxOut)
	if len(slicedStr) == 0 && alignedOffset < fileSize {
		return map[string]any{"error": "limit is smaller than the UTF-8 character at offset", "errorCode": "invalid_read_params"}, http.StatusBadRequest
	}
	nextOffset := alignedOffset + int64(len(slicedStr))
	eof := nextOffset >= fileSize
	out := map[string]any{
		"path":           p,
		"offset":         alignedOffset,
		"bytes":          len(slicedStr),
		"fileBytes":      fileSize,
		"nextOffset":     nextOffset,
		"eof":            eof,
		"truncated":      jsonTrimmed || ((b.Limit == nil || limitClamped) && !eof),
		"encoding":       "utf8",
		"sourceEncoding": "utf8",
		"bom":            hasBOM,
		"content":        slicedStr,
	}
	if b.Hash != nil && *b.Hash {
		sum, herr := computeFileSHA256WithContext(ctx, f)
		if herr != nil {
			return map[string]any{"error": "cannot hash file: " + herr.Error()}, http.StatusInternalServerError
		}
		out["sha256"] = sum
	}
	return out, http.StatusOK
}

// countLogicalLines counts 1-based lines in s where a trailing '\n' terminates
// the final line without synthesizing an extra empty line.
func countLogicalLines(s string) int {
	if len(s) == 0 {
		return 0
	}
	nl := strings.Count(s, "\n")
	if s[len(s)-1] == '\n' {
		return nl
	}
	return nl + 1
}

type decodedLineEmitter struct {
	lineBuf              bytes.Buffer
	lineTrunc            bool
	lineNo               int
	seenNullByte         bool
	omitTruncationSuffix bool
	lastLineTruncated    bool
}

func (e *decodedLineEmitter) feedDecoded(chunk []byte, onLine func(lineNo int, text string) bool) bool {
	if bytes.IndexByte(chunk, 0) >= 0 {
		e.seenNullByte = true
		return false
	}
	for len(chunk) > 0 {
		idx := bytes.IndexByte(chunk, '\n')
		if idx < 0 {
			e.appendSegment(chunk)
			return true
		}
		e.appendSegment(chunk[:idx])
		chunk = chunk[idx+1:]
		if !e.flushLine(onLine) {
			return false
		}
	}
	return true
}

func (e *decodedLineEmitter) finish(onLine func(lineNo int, text string) bool) bool {
	if e.lineBuf.Len() == 0 && !e.lineTrunc {
		return true
	}
	return e.flushLine(onLine)
}

func (e *decodedLineEmitter) appendSegment(seg []byte) {
	if e.lineTrunc {
		return
	}
	rem := maxStreamingLineBuf - e.lineBuf.Len()
	if len(seg) <= rem {
		_, _ = e.lineBuf.Write(seg)
		return
	}
	if rem > 0 {
		_, _ = e.lineBuf.Write(seg[:rem])
	}
	e.lineTrunc = true
}

func (e *decodedLineEmitter) flushLine(onLine func(lineNo int, text string) bool) bool {
	e.lineNo++
	raw := e.lineBuf.Bytes()
	if len(raw) > 0 && raw[len(raw)-1] == '\r' {
		raw = raw[:len(raw)-1]
	}
	// Ensure clean UTF-8 boundary if maxStreamingLineBuf split a multi-byte rune.
	if e.lineTrunc && !utf8.Valid(raw) {
		for trim := 1; trim <= 3 && trim <= len(raw); trim++ {
			if utf8.Valid(raw[:len(raw)-trim]) {
				raw = raw[:len(raw)-trim]
				break
			}
		}
	}
	text := string(raw)
	if e.lineTrunc && !e.omitTruncationSuffix {
		text += " ... [line truncated]"
	}
	e.lastLineTruncated = e.lineTrunc
	e.lineBuf.Reset()
	e.lineTrunc = false
	return onLine(e.lineNo, text)
}

func handleReadStreamingLines(ctx context.Context, cfg *config, p string, b reqBody) (map[string]any, int) {
	if b.Offset != nil || b.Limit != nil {
		return map[string]any{"error": "line/tail parameters cannot be combined with byte offset/limit", "errorCode": "invalid_read_params"}, http.StatusBadRequest
	}
	if b.Text != nil && !*b.Text {
		return map[string]any{"error": "line/tail parameters cannot be combined with text:false", "errorCode": "invalid_read_params"}, http.StatusBadRequest
	}
	if b.TailLines != nil && (b.StartLine != nil || b.EndLine != nil) {
		return map[string]any{"error": "tailLines cannot be combined with startLine or endLine", "errorCode": "invalid_read_params"}, http.StatusBadRequest
	}

	maxOut := maxPagedReadBytes
	if b.MaxBytes != nil {
		if *b.MaxBytes < 1 || *b.MaxBytes > maxPagedReadBytes {
			return map[string]any{"error": fmt.Sprintf("maxBytes must be between 1 and %d", maxPagedReadBytes), "errorCode": "invalid_read_params"}, http.StatusBadRequest
		}
		maxOut = *b.MaxBytes
	}

	source := "auto"
	if b.SourceEncoding != nil {
		source = *b.SourceEncoding
	}
	normalized, err := normalizeSourceEncoding(source)
	if err != nil {
		return map[string]any{"error": err.Error(), "errorCode": "invalid_source_encoding"}, http.StatusBadRequest
	}

	if b.TailLines != nil {
		if *b.TailLines < 1 || *b.TailLines > maxPagedReadLines {
			return map[string]any{"error": fmt.Sprintf("tailLines must be between 1 and %d", maxPagedReadLines), "errorCode": "invalid_read_params"}, http.StatusBadRequest
		}
		return handleReadTailLines(ctx, cfg, p, b, normalized, *b.TailLines, maxOut)
	}

	// MaxBytes-only default head page (un-numbered exact decoded text for node_edit compatibility).
	if b.StartLine == nil && b.EndLine == nil {
		return handleReadExactHeadPage(ctx, cfg, p, b, normalized, maxOut)
	}

	startLine := 1
	if b.StartLine != nil {
		if *b.StartLine < 1 {
			return map[string]any{"error": "startLine must be >= 1", "errorCode": "invalid_read_params"}, http.StatusBadRequest
		}
		startLine = *b.StartLine
	}
	endLine := startLine + maxPagedReadLines - 1
	if b.EndLine != nil {
		if *b.EndLine < startLine {
			return map[string]any{"error": "endLine must be >= startLine", "errorCode": "invalid_read_params"}, http.StatusBadRequest
		}
		if *b.EndLine < endLine {
			endLine = *b.EndLine
		}
	}

	f, fst, errPayload, status := openVerifiedRegularFile(cfg, p)
	if status != 0 {
		return errPayload, status
	}
	defer f.Close()

	release, cerr := reserveTextFileCreditWithConfig(cfg, streamingLineCredit)
	if cerr != nil {
		return textFileFailure(cerr, p)
	}
	defer release()

	fileSize := fst.Size()
	var hdr [4]byte
	hdrN, _ := f.ReadAt(hdr[:], 0)
	_, bomLen := resolveTextBOM(hdr[:hdrN], normalized)
	if _, serr := f.Seek(0, io.SeekStart); serr != nil {
		return map[string]any{"error": "cannot seek file: " + serr.Error()}, http.StatusInternalServerError
	}

	decoder, err := newTextStreamDecoder(normalized)
	if err != nil {
		return map[string]any{"error": err.Error(), "errorCode": "invalid_source_encoding"}, http.StatusBadRequest
	}

	var outBuilder strings.Builder
	usedJsonBytes := 0
	collectedCount := 0
	lastCollectedLine := startLine - 1
	budgetStopped := false
	lineClipped := false
	countAllLines := fileSize <= exactTotalLinesMaxBytes

	emitter := &decodedLineEmitter{}
	onLine := func(lineNo int, text string) bool {
		if lineNo < startLine {
			return true
		}
		if lineNo > endLine || budgetStopped {
			return countAllLines
		}
		formatted := strconv.Itoa(lineNo) + ": " + text
		sepCost := 0
		if collectedCount > 0 {
			sepCost = 2 // "\n" in JSON
		}
		fJson := jsonEscapedBodyBytes(formatted)
		if usedJsonBytes+sepCost+fJson > maxOut || outBuilder.Len()+(sepCost/2)+len(formatted) > maxOut {
			if collectedCount == 0 {
				// First requested line alone exceeds maxOut: return a bounded prefix of it!
				prefix := strconv.Itoa(lineNo) + ": "
				avail := maxOut - jsonEscapedBodyBytes(prefix) - 32
				trimmed, _ := trimUTF8ToJsonBudget(text, max(64, avail))
				formatted = prefix + trimmed + " ... [line truncated]"
				formatted, _ = trimUTF8ToJsonBudget(formatted, maxOut)
				outBuilder.WriteString(formatted)
				usedJsonBytes = jsonEscapedBodyBytes(formatted)
				collectedCount = 1
				lastCollectedLine = lineNo
				lineClipped = true
			}
			budgetStopped = true
			return countAllLines
		}
		if emitter.lastLineTruncated {
			lineClipped = true
		}
		if collectedCount > 0 {
			outBuilder.WriteByte('\n')
		}
		outBuilder.WriteString(formatted)
		usedJsonBytes += sepCost + fJson
		collectedCount++
		lastCollectedLine = lineNo
		if lineNo == endLine {
			return countAllLines
		}
		return true
	}

	readBuf := make([]byte, 32<<10)
	keepReading := true
	for keepReading {
		if err := ctx.Err(); err != nil {
			return map[string]any{"error": "read canceled: " + err.Error()}, 499
		}
		n, rerr := f.Read(readBuf)
		if n > 0 {
			decoded := decoder.Write(readBuf[:n])
			if len(decoded) > 0 && !emitter.feedDecoded(decoded, onLine) {
				keepReading = false
			}
			if decoder.Warning() {
				break
			}
		}
		if errors.Is(rerr, io.EOF) {
			flushed := decoder.Flush()
			if keepReading && len(flushed) > 0 {
				keepReading = emitter.feedDecoded(flushed, onLine)
			}
			if keepReading && !decoder.Warning() {
				emitter.finish(onLine)
			}
			break
		}
		if rerr != nil {
			return map[string]any{"error": fmt.Sprintf("cannot read %s: %v", p, rerr)}, http.StatusInternalServerError
		}
	}

	if emitter.seenNullByte {
		return map[string]any{"error": "binary file contains NUL bytes; use text:false for raw byte reads", "errorCode": "binary_file", "path": p}, http.StatusUnsupportedMediaType
	}
	if decoder.Warning() {
		return map[string]any{
			"error":     fmt.Sprintf("file is not valid %s; specify sourceEncoding (e.g. gbk) or text:false", decoder.SourceEncoding()),
			"errorCode": "text_decode_failed",
			"path":      p,
		}, http.StatusUnsupportedMediaType
	}

	hasMore := false
	var totalLines *int
	if countAllLines && keepReading {
		tl := emitter.lineNo
		totalLines = &tl
		hasMore = collectedCount > 0 && lastCollectedLine < tl
	} else if !keepReading || budgetStopped || emitter.lineNo > lastCollectedLine {
		hasMore = true
	}

	requestedTruncated := budgetStopped || lineClipped ||
		(b.EndLine != nil && collectedCount > 0 && lastCollectedLine < *b.EndLine && hasMore) ||
		(b.EndLine == nil && hasMore)

	res := map[string]any{
		"path":           p,
		"bytes":          fileSize,
		"encoding":       "utf8",
		"sourceEncoding": decoder.SourceEncoding(),
		"bom":            bomLen > 0,
		"startLine":      startLine,
		"endLine":        lastCollectedLine,
		"hasMore":        hasMore,
		"truncated":      requestedTruncated,
		"lineNumbered":   true,
		"content":        outBuilder.String(),
	}
	if totalLines != nil {
		res["totalLines"] = *totalLines
	}
	if hasMore && collectedCount > 0 {
		res["nextLine"] = lastCollectedLine + 1
	}
	if b.Hash != nil && *b.Hash {
		sum, herr := computeFileSHA256WithContext(ctx, f)
		if herr != nil {
			return map[string]any{"error": "cannot hash file: " + herr.Error()}, http.StatusInternalServerError
		}
		res["sha256"] = sum
	}
	return res, http.StatusOK
}

// handleReadExactHeadPage streams up to maxOut bytes of exact decoded UTF-8
// text (preserving \r\n and trailing \n verbatim for node_edit compatibility).
func handleReadExactHeadPage(ctx context.Context, cfg *config, p string, b reqBody, normalized string, maxOut int) (map[string]any, int) {
	f, fst, errPayload, status := openVerifiedRegularFile(cfg, p)
	if status != 0 {
		return errPayload, status
	}
	defer f.Close()

	release, cerr := reserveTextFileCreditWithConfig(cfg, streamingLineCredit)
	if cerr != nil {
		return textFileFailure(cerr, p)
	}
	defer release()

	fileSize := fst.Size()
	var hdr [4]byte
	hdrN, _ := f.ReadAt(hdr[:], 0)
	_, bomLen := resolveTextBOM(hdr[:hdrN], normalized)
	if _, serr := f.Seek(0, io.SeekStart); serr != nil {
		return map[string]any{"error": "cannot seek file: " + serr.Error()}, http.StatusInternalServerError
	}

	decoder, err := newTextStreamDecoder(normalized)
	if err != nil {
		return map[string]any{"error": err.Error(), "errorCode": "invalid_source_encoding"}, http.StatusBadRequest
	}

	var headBuf bytes.Buffer
	headCapped := false
	totalNewlines := 0
	var lastByte byte
	hasAnyDecoded := false
	countAllLines := fileSize <= exactTotalLinesMaxBytes

	readBuf := make([]byte, 32<<10)
	for {
		if err := ctx.Err(); err != nil {
			return map[string]any{"error": "read canceled: " + err.Error()}, 499
		}
		n, rerr := f.Read(readBuf)
		var decoded []byte
		if n > 0 {
			decoded = decoder.Write(readBuf[:n])
		}
		if errors.Is(rerr, io.EOF) {
			decoded = append(decoded, decoder.Flush()...)
		}
		if len(decoded) > 0 {
			if bytes.IndexByte(decoded, 0) >= 0 {
				return map[string]any{"error": "binary file contains NUL bytes; use text:false for raw byte reads", "errorCode": "binary_file", "path": p}, http.StatusUnsupportedMediaType
			}
			if decoder.Warning() {
				return map[string]any{
					"error":     fmt.Sprintf("file is not valid %s; specify sourceEncoding (e.g. gbk) or text:false", decoder.SourceEncoding()),
					"errorCode": "text_decode_failed",
					"path":      p,
				}, http.StatusUnsupportedMediaType
			}
			hasAnyDecoded = true
			lastByte = decoded[len(decoded)-1]
			totalNewlines += bytes.Count(decoded, []byte{'\n'})
			if !headCapped {
				need := maxOut + 64 - headBuf.Len()
				if len(decoded) <= need {
					_, _ = headBuf.Write(decoded)
				} else {
					if need > 0 {
						_, _ = headBuf.Write(decoded[:need])
					}
					headCapped = true
				}
			}
		}
		if errors.Is(rerr, io.EOF) {
			if decoder.Warning() {
				return map[string]any{
					"error":     fmt.Sprintf("file is not valid %s; specify sourceEncoding (e.g. gbk) or text:false", decoder.SourceEncoding()),
					"errorCode": "text_decode_failed",
					"path":      p,
				}, http.StatusUnsupportedMediaType
			}
			break
		}
		if rerr != nil {
			return map[string]any{"error": fmt.Sprintf("cannot read %s: %v", p, rerr)}, http.StatusInternalServerError
		}
		if headCapped && !countAllLines {
			break
		}
	}

	rawHead := headBuf.String()
	content, wasTrimmed := trimUTF8ToJsonBudget(rawHead, maxOut)
	hasMore := headCapped || wasTrimmed
	if hasMore {
		// Cut cleanly right after the last complete '\n' when at least one line fits!
		if lastNL := strings.LastIndexByte(content, '\n'); lastNL >= 0 {
			content = content[:lastNL+1]
		}
	}

	shownLines := countLogicalLines(content)
	res := map[string]any{
		"path":           p,
		"offset":         0,
		"bytes":          fileSize,
		"textBytes":      len(content),
		"encoding":       "utf8",
		"sourceEncoding": decoder.SourceEncoding(),
		"bom":            bomLen > 0,
		"startLine":      1,
		"endLine":        shownLines,
		"hasMore":        hasMore,
		"truncated":      hasMore,
		"lineNumbered":   false,
		"content":        content,
	}
	if countAllLines {
		tl := 0
		if hasAnyDecoded {
			tl = totalNewlines
			if lastByte != '\n' {
				tl++
			}
		}
		res["totalLines"] = tl
	}
	if hasMore {
		if strings.HasSuffix(content, "\n") {
			res["nextLine"] = shownLines + 1
		} else {
			res["nextLine"] = max(1, shownLines)
		}
	}
	if b.Hash != nil && *b.Hash {
		sum, herr := computeFileSHA256WithContext(ctx, f)
		if herr != nil {
			return map[string]any{"error": "cannot hash file: " + herr.Error()}, http.StatusInternalServerError
		}
		res["sha256"] = sum
	}
	return res, http.StatusOK
}

type numberedTailItem struct {
	lineNo  int
	text    string
	clipped bool
}

func handleReadTailLines(ctx context.Context, cfg *config, p string, b reqBody, normalized string, tailLines, maxOut int) (map[string]any, int) {
	f, fst, errPayload, status := openVerifiedRegularFile(cfg, p)
	if status != 0 {
		return errPayload, status
	}
	defer f.Close()

	release, cerr := reserveTextFileCreditWithConfig(cfg, streamingLineCredit)
	if cerr != nil {
		return textFileFailure(cerr, p)
	}
	defer release()

	fileSize := fst.Size()
	var hdr [4]byte
	hdrN, _ := f.ReadAt(hdr[:], 0)
	detectedEnc, bomLen := resolveTextBOM(hdr[:hdrN], normalized)

	if fileSize > exactTotalLinesMaxBytes && detectedEnc != "utf8" {
		return map[string]any{
			"error":     fmt.Sprintf("non-UTF-8 tailLines exceeds %d bytes limit; use UTF-8 or raw byte offset/limit", exactTotalLinesMaxBytes),
			"errorCode": "text_file_too_large",
			"path":      p,
		}, http.StatusRequestEntityTooLarge
	}

	var windowStart int64 = 0
	knowExactLineNumbers := true
	windowCapped := false

	// For > 16 MiB UTF-8 files, locate tail window backward using a single 64 KiB scratch buffer.
	if fileSize > exactTotalLinesMaxBytes && detectedEnc == "utf8" {
		var lastB [1]byte
		needNL := tailLines
		if n, _ := f.ReadAt(lastB[:], fileSize-1); n == 1 && lastB[0] == '\n' {
			needNL = tailLines + 1
		}
		scratch := make([]byte, 64<<10)
		pos := fileSize
		minPos := max(int64(0), fileSize-maxBackwardTailScan)
		foundOffset := int64(-1)
		nlSeen := 0
		for pos > minPos && foundOffset < 0 {
			if err := ctx.Err(); err != nil {
				return map[string]any{"error": "read canceled: " + err.Error()}, 499
			}
			chunkLen := min(int64(len(scratch)), pos-minPos)
			readOff := pos - chunkLen
			n, rerr := f.ReadAt(scratch[:chunkLen], readOff)
			if rerr != nil && !errors.Is(rerr, io.EOF) {
				return map[string]any{"error": fmt.Sprintf("cannot read %s: %v", p, rerr)}, http.StatusInternalServerError
			}
			for i := n - 1; i >= 0; i-- {
				if scratch[i] == 0 {
					return map[string]any{"error": "binary file contains NUL bytes; use text:false for raw byte reads", "errorCode": "binary_file", "path": p}, http.StatusUnsupportedMediaType
				}
				if scratch[i] == '\n' {
					nlSeen++
					if nlSeen >= needNL {
						foundOffset = readOff + int64(i) + 1
						break
					}
				}
			}
			pos = readOff
		}
		if foundOffset > 0 {
			windowStart = foundOffset
			knowExactLineNumbers = false
		} else if minPos > 0 {
			windowStart = minPos
			knowExactLineNumbers = false
			windowCapped = true
			// Align forward to first verified UTF-8 rune start (and skip split \n after \r).
			var align [8]byte
			an, _ := f.ReadAt(align[:], windowStart)
			skip := 0
			if an > 0 && align[0] == '\n' {
				skip = 1
			} else if an > 0 {
				skip = verifiedUTF8LeadSkip(f, int64(bomLen), windowStart, align[:an])
			}
			windowStart += int64(skip)
		}
	}

	if _, err := f.Seek(windowStart, io.SeekStart); err != nil {
		return map[string]any{"error": "cannot seek file: " + err.Error()}, http.StatusInternalServerError
	}

	decEnc := normalized
	if windowStart > 0 {
		decEnc = "utf8"
	}
	decoder, err := newTextStreamDecoder(decEnc)
	if err != nil {
		return map[string]any{"error": err.Error(), "errorCode": "invalid_source_encoding"}, http.StatusBadRequest
	}

	// FIFO tail window bounded by both tailLines count AND maxOut raw bytes so
	// heap stays <= ~160 KiB (well within 512 KiB streamingLineCredit) even when
	// tailLines=2000 on 64 KiB mega-lines. Because jsonEscapedBodyBytes(s) >= len(s),
	// any older line preceding >= maxOut newer raw bytes could never fit in selected.
	ring := make([]numberedTailItem, 0, min(tailLines, 256))
	headIdx := 0
	ringRawBytes := 0
	emitter := &decodedLineEmitter{}
	onLine := func(lineNo int, text string) bool {
		ring = append(ring, numberedTailItem{lineNo: lineNo, text: text, clipped: emitter.lastLineTruncated})
		ringRawBytes += len(text)
		for (len(ring)-headIdx) > tailLines || ((len(ring)-headIdx) > 1 && ringRawBytes-len(ring[headIdx].text) >= maxOut) {
			ringRawBytes -= len(ring[headIdx].text)
			ring[headIdx] = numberedTailItem{}
			headIdx++
		}
		if headIdx >= 256 && headIdx*2 >= len(ring) {
			rem := len(ring) - headIdx
			copy(ring[:rem], ring[headIdx:])
			clear(ring[rem:])
			ring = ring[:rem]
			headIdx = 0
		}
		return true
	}

	readBuf := make([]byte, 32<<10)
	for {
		if err := ctx.Err(); err != nil {
			return map[string]any{"error": "read canceled: " + err.Error()}, 499
		}
		n, rerr := f.Read(readBuf)
		if n > 0 {
			decoded := decoder.Write(readBuf[:n])
			if len(decoded) > 0 && !emitter.feedDecoded(decoded, onLine) {
				break
			}
			if decoder.Warning() {
				break
			}
		}
		if errors.Is(rerr, io.EOF) {
			flushed := decoder.Flush()
			if !emitter.seenNullByte && len(flushed) > 0 {
				emitter.feedDecoded(flushed, onLine)
			}
			if !emitter.seenNullByte && !decoder.Warning() {
				emitter.finish(onLine)
			}
			break
		}
		if rerr != nil {
			return map[string]any{"error": fmt.Sprintf("cannot read %s: %v", p, rerr)}, http.StatusInternalServerError
		}
	}

	if emitter.seenNullByte {
		return map[string]any{"error": "binary file contains NUL bytes; use text:false for raw byte reads", "errorCode": "binary_file", "path": p}, http.StatusUnsupportedMediaType
	}
	if decoder.Warning() {
		return map[string]any{
			"error":     fmt.Sprintf("file is not valid %s; specify sourceEncoding (e.g. gbk) or text:false", decoder.SourceEncoding()),
			"errorCode": "text_decode_failed",
			"path":      p,
		}, http.StatusUnsupportedMediaType
	}

	ordered := ring[headIdx:]

	// Build from the newest EOF line backwards so budget truncation always keeps the newest lines!
	selected := make([]string, 0, len(ordered))
	usedJson := 0
	budgetDropped := false
	lineClipped := false
	firstKeptIdx := len(ordered)
	for i := len(ordered) - 1; i >= 0; i-- {
		item := ordered[i]
		lineStr := item.text
		if knowExactLineNumbers {
			lineStr = strconv.Itoa(item.lineNo) + ": " + item.text
		}
		sepCost := 0
		if len(selected) > 0 {
			sepCost = 2
		}
		cJson := jsonEscapedBodyBytes(lineStr)
		if usedJson+sepCost+cJson > maxOut {
			if len(selected) == 0 {
				prefix := ""
				if knowExactLineNumbers {
					prefix = strconv.Itoa(item.lineNo) + ": "
				}
				avail := maxOut - jsonEscapedBodyBytes(prefix) - 32
				trimmed, _ := trimUTF8ToJsonBudget(item.text, max(64, avail))
				lineStr = prefix + trimmed + " ... [line truncated]"
				lineStr, _ = trimUTF8ToJsonBudget(lineStr, maxOut)
				selected = append(selected, lineStr)
				firstKeptIdx = i
				lineClipped = true
			}
			budgetDropped = true
			break
		}
		if item.clipped {
			lineClipped = true
		}
		selected = append(selected, lineStr)
		usedJson += sepCost + cJson
		firstKeptIdx = i
	}
	for l, r := 0, len(selected)-1; l < r; l, r = l+1, r-1 {
		selected[l], selected[r] = selected[r], selected[l]
	}

	content := strings.Join(selected, "\n")
	tailTruncated := len(selected) < min(tailLines, emitter.lineNo) || budgetDropped || lineClipped || windowCapped
	res := map[string]any{
		"path":           p,
		"bytes":          fileSize,
		"encoding":       "utf8",
		"sourceEncoding": decoder.SourceEncoding(),
		"bom":            bomLen > 0,
		"lineNumbered":   knowExactLineNumbers,
		"truncated":      tailTruncated,
		"content":        content,
	}
	if knowExactLineNumbers {
		tl := emitter.lineNo
		res["totalLines"] = tl
		if len(selected) > 0 && firstKeptIdx < len(ordered) {
			sLine := ordered[firstKeptIdx].lineNo
			eLine := ordered[len(ordered)-1].lineNo
			res["startLine"] = sLine
			res["endLine"] = eLine
		} else {
			res["startLine"] = 1
			res["endLine"] = 0
		}
	} else {
		res["tailWindowOffset"] = windowStart
	}
	if b.Hash != nil && *b.Hash {
		sum, herr := computeFileSHA256WithContext(ctx, f)
		if herr != nil {
			return map[string]any{"error": "cannot hash file: " + herr.Error()}, http.StatusInternalServerError
		}
		res["sha256"] = sum
	}
	return res, http.StatusOK
}

// ------------------------------------------------------------------ streaming grep

type grepState struct {
	ctx              context.Context
	sourceEncoding   string
	findMatchFn      func(string) (int, int, bool)
	isRegex          bool
	contextLines     int
	matchOffset      int
	seenMatches      int
	hasMore          bool
	nextMatchOffset  int
	resultSearch     bool
	maxOut           int
	outBuilder       bytes.Buffer
	usedJsonBytes    int
	matches          int
	filesScanned     int
	entriesVisited   int
	bytesScanned     int64
	truncated        bool
	stopWalk         bool
	truncationReason string
	partialReasons   []string
}

func (g *grepState) triggerHardStop(reason string) {
	g.markSoftTruncated(reason)
	g.stopWalk = true
	g.truncationReason = reason
}

func (g *grepState) markSoftTruncated(reason string) {
	g.truncated = true
	for _, seen := range g.partialReasons {
		if seen == reason {
			return
		}
	}
	g.partialReasons = append(g.partialReasons, reason)
	if g.truncationReason == "" {
		g.truncationReason = reason
	}
}

func (g *grepState) appendOutputLine(line string) bool {
	sepCost := 0
	if g.outBuilder.Len() > 0 {
		sepCost = 2
	}
	lJson := jsonEscapedBodyBytes(line)
	if g.usedJsonBytes+sepCost+lJson > g.maxOut || g.outBuilder.Len()+(sepCost/2)+len(line) > g.maxOut {
		g.triggerHardStop("output_budget")
		return false
	}
	if g.outBuilder.Len() > 0 {
		g.outBuilder.WriteByte('\n')
	}
	g.outBuilder.WriteString(line)
	g.usedJsonBytes += sepCost + lJson
	return true
}

func formatGrepEntryLine(relPrefix string, lineNo int, sep string, text string, matchStart int) string {
	// Bound individual displayed match/context line length to 512 bytes so mega-lines
	// never eat the entire 24 KiB page; center snippet around matchStart when match falls past byte 0..512.
	var display string
	if !fitsPagedReadBudget(text, 512) && matchStart > 0 && matchStart < len(text) {
		winStart := max(0, matchStart-160)
		for winStart < matchStart && !utf8.RuneStart(text[winStart]) {
			winStart++
		}
		if winStart > 0 {
			trimmed, wasTrimmed := trimUTF8ToJsonBudget(text[winStart:], 504)
			display = "... " + trimmed
			if wasTrimmed {
				display += " ..."
			}
		} else {
			trimmed, wasTrimmed := trimUTF8ToJsonBudget(text, 512)
			display = trimmed
			if wasTrimmed {
				display += " ..."
			}
		}
	} else {
		trimmed, wasTrimmed := trimUTF8ToJsonBudget(text, 512)
		display = trimmed
		if wasTrimmed {
			display += " ..."
		}
	}
	num := strconv.Itoa(lineNo)
	if relPrefix != "" {
		return relPrefix + ":" + num + sep + display
	}
	return num + sep + display
}

var errGrepBinary = errors.New("binary input contains NUL bytes")
var errGrepDecode = errors.New("input cannot be decoded losslessly")

func (g *grepState) scan(r io.Reader, relDisplay string, scanLimit int64, completeEOF func() bool) (sourceEncoding string, scanErr error) {
	decoder, err := newTextStreamDecoder(g.sourceEncoding)
	if err != nil {
		return "", err
	}
	savedLen := g.outBuilder.Len()
	savedJson := g.usedJsonBytes
	savedMatches := g.matches
	savedSeenMatches := g.seenMatches
	savedHasMore := g.hasMore
	savedNextMatchOffset := g.nextMatchOffset
	savedTrunc := g.truncated
	savedReason := g.truncationReason
	savedStop := g.stopWalk
	savedReasons := len(g.partialReasons)
	defer func() {
		if scanErr == nil {
			return
		}
		g.outBuilder.Truncate(savedLen)
		g.usedJsonBytes = savedJson
		g.matches = savedMatches
		g.seenMatches = savedSeenMatches
		g.hasMore = savedHasMore
		g.nextMatchOffset = savedNextMatchOffset
		g.truncated = savedTrunc
		g.truncationReason = savedReason
		g.stopWalk = savedStop
		g.partialReasons = g.partialReasons[:savedReasons]
	}()

	type ctxLine struct {
		lineNo int
		text   string
	}
	var beforeRing []ctxLine
	if g.contextLines > 0 {
		beforeRing = make([]ctxLine, 0, g.contextLines)
	}
	afterRemaining := 0
	lastEmittedLine := 0
	fileMatched := false

	emitter := &decodedLineEmitter{omitTruncationSuffix: true}
	onLine := func(lineNo int, text string) bool {
		if emitter.lastLineTruncated {
			g.markSoftTruncated("max_line_bytes")
		}
		mStart, matched := -1, false
		// Regex anchors and end-of-word assertions can match an artificial end
		// of line. Only literals can safely match a retained prefix.
		if !emitter.lastLineTruncated || !g.isRegex {
			mStart, _, matched = g.findMatchFn(text)
		}
		if matched {
			if g.seenMatches < g.matchOffset {
				g.seenMatches++
				if g.contextLines > 0 {
					if len(beforeRing) < g.contextLines {
						beforeRing = append(beforeRing, ctxLine{lineNo: lineNo, text: text})
					} else {
						copy(beforeRing, beforeRing[1:])
						beforeRing[len(beforeRing)-1] = ctxLine{lineNo: lineNo, text: text}
					}
				}
				return true
			}
			if g.matches >= maxGrepMatches {
				g.hasMore = true
				g.nextMatchOffset = g.matchOffset + g.matches
				g.triggerHardStop("max_matches")
				return false
			}
			// Snapshot per-match state AFTER max_line_bytes check so an output_budget
			// failure never leaves orphaned before-context lines or wipes prior soft reasons.
			mOutLen := g.outBuilder.Len()
			mJson := g.usedJsonBytes
			mLastEmitted := lastEmittedLine
			mFileMatched := fileMatched
			mTrunc := g.truncated
			mReason := g.truncationReason
			mStop := g.stopWalk
			mReasonsLen := len(g.partialReasons)

			emitOK := true
			if fileMatched && g.contextLines > 0 && lastEmittedLine > 0 && lineNo-len(beforeRing) > lastEmittedLine+1 {
				if !g.appendOutputLine("--") {
					emitOK = false
				}
			}
			if emitOK {
				for _, prev := range beforeRing {
					if prev.lineNo > lastEmittedLine {
						if !g.appendOutputLine(formatGrepEntryLine(relDisplay, prev.lineNo, "- ", prev.text, -1)) {
							emitOK = false
							break
						}
						lastEmittedLine = prev.lineNo
					}
				}
			}
			matchLine := formatGrepEntryLine(relDisplay, lineNo, ": ", text, mStart)
			if emitOK {
				if !g.appendOutputLine(matchLine) {
					emitOK = false
				}
			}
			if !emitOK {
				g.outBuilder.Truncate(mOutLen)
				g.usedJsonBytes = mJson
				lastEmittedLine = mLastEmitted
				fileMatched = mFileMatched
				if g.matches == 0 && len(beforeRing) > 0 {
					// Retry emitting only the match line without before-context so
					// pages with contextLines still make forward progress when possible.
					g.truncated = mTrunc
					g.truncationReason = mReason
					g.stopWalk = mStop
					g.partialReasons = g.partialReasons[:mReasonsLen]
					if g.appendOutputLine(matchLine) {
						g.markSoftTruncated("output_budget")
						beforeRing = beforeRing[:0]
						lastEmittedLine = lineNo
						fileMatched = true
						g.matches++
						g.seenMatches++
						afterRemaining = g.contextLines
						return true
					}
				}
				g.hasMore = true
				if g.matches > 0 {
					g.nextMatchOffset = g.matchOffset + g.matches
				}
				return false
			}
			beforeRing = beforeRing[:0]
			lastEmittedLine = lineNo
			fileMatched = true
			g.matches++
			g.seenMatches++
			afterRemaining = g.contextLines
			return true
		}
		if afterRemaining > 0 {
			if !g.appendOutputLine(formatGrepEntryLine(relDisplay, lineNo, "- ", text, -1)) {
				g.hasMore = true
				if g.matches > 0 {
					g.nextMatchOffset = g.matchOffset + g.matches
				}
				return false
			}
			lastEmittedLine = lineNo
			afterRemaining--
			return true
		}
		if g.contextLines > 0 {
			if len(beforeRing) < g.contextLines {
				beforeRing = append(beforeRing, ctxLine{lineNo: lineNo, text: text})
			} else {
				copy(beforeRing, beforeRing[1:])
				beforeRing[len(beforeRing)-1] = ctxLine{lineNo: lineNo, text: text}
			}
		}
		return true
	}

	var bytesRead int64
	readBuf := make([]byte, 32<<10)
	for !g.stopWalk {
		if err := g.ctx.Err(); err != nil {
			return "", err
		}
		remaining := scanLimit - bytesRead
		// At the exact byte limit, probe for natural EOF without decoding the
		// extra byte. A cut in a multibyte character must never be flushed.
		n, err := r.Read(readBuf[:min(int64(len(readBuf)), max(1, remaining))])
		if err != nil && !errors.Is(err, io.EOF) {
			return "", err
		}
		if remaining == 0 && n > 0 {
			if (relDisplay != "" || g.resultSearch) && g.bytesScanned >= maxGrepTotalScanBytes {
				g.triggerHardStop("max_scan_bytes")
			} else {
				g.markSoftTruncated("max_file_bytes")
			}
			break
		}
		if n > 0 {
			bytesRead += int64(n)
			g.bytesScanned += int64(n)
			decoded := decoder.Write(readBuf[:n])
			if decoder.Warning() {
				return decoder.SourceEncoding(), errGrepDecode
			}
			if !emitter.feedDecoded(decoded, onLine) {
				break
			}
		}
		if errors.Is(err, io.EOF) {
			if completeEOF == nil || completeEOF() {
				flushed := decoder.Flush()
				if decoder.Warning() {
					return decoder.SourceEncoding(), errGrepDecode
				}
				if emitter.feedDecoded(flushed, onLine) {
					emitter.finish(onLine)
				}
			}
			break
		}
	}
	if emitter.seenNullByte {
		return "", errGrepBinary
	}
	return decoder.SourceEncoding(), nil
}

func shouldSkipGrepSubdir(name string) bool {
	return name == ".git" || name == "node_modules"
}

// Both walk modes use a bounded directory read. A rooted walk keeps all
// lstat/open operations on the original root handle, including descendants.
func (g *grepState) walkDir(root *os.Root, dir, dirAbs, displayPrefix string, depth int) error {
	if depth > maxGrepDepth {
		g.markSoftTruncated("max_depth")
		return nil
	}
	if err := g.ctx.Err(); err != nil {
		return err
	}
	if g.stopWalk {
		return nil
	}
	limit := maxGrepEntries - g.entriesVisited
	if limit == 0 {
		g.markSoftTruncated("max_entries")
		return nil
	}
	var dirFile *os.File
	var err error
	if root != nil {
		dirFile, err = openRootFileNoSymlink(root, dir, dirAbs)
	} else {
		dirFile, err = os.Open(dirAbs)
	}
	if err != nil {
		if !errors.Is(err, errPathForbidden) {
			g.markSoftTruncated("directory_open_failed")
		}
		return nil
	}
	entries, readErr := dirFile.ReadDir(limit + 1)
	_ = dirFile.Close()
	if readErr != nil && !errors.Is(readErr, io.EOF) {
		g.markSoftTruncated("directory_read_failed")
	}
	if len(entries) > limit {
		g.markSoftTruncated("max_entries")
		entries = entries[:limit]
	}
	g.entriesVisited += len(entries)
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })

	for _, e := range entries {
		if err := g.ctx.Err(); err != nil {
			return err
		}
		if g.stopWalk {
			return nil
		}
		name := e.Name()
		child := filepath.Join(dir, name)
		childAbs := filepath.Join(dirAbs, name)
		childDisplay := name
		if displayPrefix != "" {
			childDisplay = displayPrefix + "/" + name
		}

		var st os.FileInfo
		if root != nil {
			st, err = root.Lstat(child)
		} else {
			st, err = os.Lstat(childAbs)
		}
		if err != nil {
			g.markSoftTruncated("entry_stat_failed")
			continue
		}
		if st.IsDir() && shouldSkipGrepSubdir(name) {
			continue
		}
		var isLink bool
		if root != nil {
			isLink, err = isRootLinkOrJunction(root, child, st)
		} else {
			isLink, err = isLinkOrJunction(childAbs, st)
		}
		if err != nil {
			g.markSoftTruncated("entry_stat_failed")
			continue
		}
		if isLink {
			continue
		}
		if st.IsDir() {
			if err := g.walkDir(root, child, childAbs, childDisplay, depth+1); err != nil {
				return err
			}
			continue
		}
		if !st.Mode().IsRegular() {
			continue
		}
		if st.Size() > maxGrepDirFileSize {
			g.markSoftTruncated("skipped_oversized_file")
			continue
		}
		if g.filesScanned >= maxGrepFiles {
			g.triggerHardStop("max_files")
			return nil
		}
		if g.bytesScanned >= maxGrepTotalScanBytes {
			g.triggerHardStop("max_scan_bytes")
			return nil
		}
		var f *os.File
		if root != nil {
			f, err = openRootFileNoSymlink(root, child, childAbs)
		} else {
			f, err = os.Open(childAbs)
		}
		if err != nil {
			if !errors.Is(err, errPathForbidden) {
				g.markSoftTruncated("file_open_failed")
			}
			continue
		}
		fst, statErr := f.Stat()
		if statErr != nil || !fst.Mode().IsRegular() {
			_ = f.Close()
			g.markSoftTruncated("entry_stat_failed")
			continue
		}
		g.filesScanned++
		_, scanErr := g.scan(f, filepath.ToSlash(childDisplay), min(maxGrepDirFileSize, maxGrepTotalScanBytes-g.bytesScanned), nil)
		_ = f.Close()
		switch {
		case scanErr == nil, errors.Is(scanErr, errGrepBinary):
		case errors.Is(scanErr, context.Canceled), errors.Is(scanErr, context.DeadlineExceeded):
			return scanErr
		case errors.Is(scanErr, errGrepDecode):
			g.markSoftTruncated("file_decode_failed")
		default:
			g.markSoftTruncated("file_read_failed")
		}
	}
	return nil
}

func prepareGrep(ctx context.Context, b reqBody) (*grepState, map[string]any, int) {
	pattern := *b.Grep
	if len(pattern) == 0 {
		return nil, map[string]any{"error": "grep pattern must not be empty", "errorCode": "invalid_read_params"}, http.StatusBadRequest
	}
	if len(pattern) > maxGrepPatternBytes {
		return nil, map[string]any{"error": fmt.Sprintf("grep pattern exceeds %d bytes", maxGrepPatternBytes), "errorCode": "invalid_read_params"}, http.StatusBadRequest
	}
	contextLines := 0
	if b.ContextLines != nil {
		if *b.ContextLines < 0 || *b.ContextLines > maxGrepContextLines {
			return nil, map[string]any{"error": fmt.Sprintf("contextLines must be between 0 and %d", maxGrepContextLines), "errorCode": "invalid_read_params"}, http.StatusBadRequest
		}
		contextLines = *b.ContextLines
	}
	matchOffset := 0
	if b.MatchOffset != nil {
		if *b.MatchOffset < 0 || *b.MatchOffset > maxGrepMatchOffset {
			return nil, map[string]any{"error": fmt.Sprintf("matchOffset must be between 0 and %d", maxGrepMatchOffset), "errorCode": "invalid_read_params"}, http.StatusBadRequest
		}
		matchOffset = *b.MatchOffset
	}
	maxOut := maxPagedReadBytes
	if b.MaxBytes != nil {
		if *b.MaxBytes < 1 || *b.MaxBytes > maxPagedReadBytes {
			return nil, map[string]any{"error": fmt.Sprintf("maxBytes must be between 1 and %d", maxPagedReadBytes), "errorCode": "invalid_read_params"}, http.StatusBadRequest
		}
		maxOut = *b.MaxBytes
	}
	source := "auto"
	if b.SourceEncoding != nil {
		source = *b.SourceEncoding
	}
	normalized, err := normalizeSourceEncoding(source)
	if err != nil {
		return nil, map[string]any{"error": err.Error(), "errorCode": "invalid_source_encoding"}, http.StatusBadRequest
	}

	isRegex := b.IsRegex != nil && *b.IsRegex
	caseSensitive := b.CaseSensitive == nil || *b.CaseSensitive

	var findMatchFn func(string) (int, int, bool)
	if isRegex {
		expr := pattern
		if !caseSensitive {
			expr = "(?i)" + expr
		}
		re, rerr := regexp.Compile(expr)
		if rerr != nil {
			return nil, map[string]any{"error": "invalid grep regex: " + rerr.Error(), "errorCode": "invalid_regex"}, http.StatusBadRequest
		}
		findMatchFn = func(line string) (int, int, bool) {
			loc := re.FindStringIndex(line)
			if loc == nil {
				return -1, -1, false
			}
			return loc[0], loc[1], true
		}
	} else if caseSensitive {
		findMatchFn = func(line string) (int, int, bool) {
			idx := strings.Index(line, pattern)
			if idx < 0 {
				return -1, -1, false
			}
			return idx, idx + len(pattern), true
		}
	} else {
		re, rerr := regexp.Compile("(?i)" + regexp.QuoteMeta(pattern))
		if rerr != nil {
			return nil, map[string]any{"error": "invalid grep pattern: " + rerr.Error(), "errorCode": "invalid_regex"}, http.StatusBadRequest
		}
		findMatchFn = func(line string) (int, int, bool) {
			loc := re.FindStringIndex(line)
			if loc == nil {
				return -1, -1, false
			}
			return loc[0], loc[1], true
		}
	}

	return &grepState{
		ctx: ctx, sourceEncoding: normalized, findMatchFn: findMatchFn,
		isRegex: isRegex, contextLines: contextLines, matchOffset: matchOffset, maxOut: maxOut,
	}, nil, 0
}

func (g *grepState) result() map[string]any {
	emitNextOffset := false
	if g.hasMore && g.matches > 0 {
		if g.nextMatchOffset <= maxGrepMatchOffset {
			emitNextOffset = true
		} else {
			g.markSoftTruncated("max_match_offset")
		}
	}
	res := map[string]any{
		"matches": g.matches, "filesScanned": g.filesScanned, "truncated": g.truncated,
		"complete": !g.truncated, "hasMore": g.hasMore, "encoding": "utf8", "content": g.outBuilder.String(),
	}
	if g.matchOffset > 0 {
		res["matchOffset"] = g.matchOffset
	}
	if emitNextOffset {
		res["nextMatchOffset"] = g.nextMatchOffset
	}
	if g.truncationReason != "" {
		res["truncationReason"] = g.truncationReason
		res["partialReasons"] = g.partialReasons
	}
	return res
}

func handleReadGrep(ctx context.Context, cfg *config, p string, b reqBody) (map[string]any, int) {
	if b.Offset != nil || b.Limit != nil || b.StartLine != nil || b.EndLine != nil || b.TailLines != nil || b.Hash != nil {
		return map[string]any{"error": "grep cannot be combined with offset, limit, startLine, endLine, tailLines, or hash", "errorCode": "invalid_read_params"}, http.StatusBadRequest
	}
	if b.Text != nil && !*b.Text {
		return map[string]any{"error": "grep cannot be combined with text:false", "errorCode": "invalid_read_params"}, http.StatusBadRequest
	}
	state, errPayload, status := prepareGrep(ctx, b)
	if status != 0 {
		return errPayload, status
	}

	st, errPayload, status := lstatTargetBeforeOpen(cfg, p)
	if status != 0 {
		return errPayload, status
	}
	if !st.IsDir() && !st.Mode().IsRegular() {
		return map[string]any{"error": fmt.Sprintf("%s is not a regular file or directory", p), "errorCode": "not_regular_file"}, http.StatusBadRequest
	}

	release, cerr := reserveTextFileCreditWithConfig(cfg, streamingGrepCredit)
	if cerr != nil {
		return textFileFailure(cerr, p)
	}
	defer release()

	if st.Mode().IsRegular() {
		f, oerr := openInRootNoSymlink(cfg, p)
		if oerr != nil {
			if errors.Is(oerr, errPathForbidden) {
				return map[string]any{"error": oerr.Error(), "errorCode": "path_forbidden"}, http.StatusForbidden
			}
			return map[string]any{"error": fmt.Sprintf("cannot open %s: %v", p, oerr)}, http.StatusNotFound
		}
		defer f.Close()
		fst, serr := f.Stat()
		if serr != nil || !fst.Mode().IsRegular() {
			return map[string]any{"error": fmt.Sprintf("%s is not a regular file", p), "errorCode": "not_regular_file"}, http.StatusBadRequest
		}
		state.filesScanned = 1
		sourceEncoding, scanErr := state.scan(f, "", maxGrepSingleFileSize, nil)
		if errors.Is(scanErr, context.Canceled) || errors.Is(scanErr, context.DeadlineExceeded) {
			return map[string]any{"error": "grep canceled: " + scanErr.Error()}, 499
		}
		if errors.Is(scanErr, errGrepBinary) {
			return map[string]any{"error": "binary file contains NUL bytes; cannot grep binary file", "errorCode": "binary_file", "path": p}, http.StatusUnsupportedMediaType
		}
		if errors.Is(scanErr, errGrepDecode) {
			return map[string]any{"error": fmt.Sprintf("file is not valid %s; specify sourceEncoding (e.g. gbk) or use a raw read", sourceEncoding), "errorCode": "text_decode_failed", "path": p}, http.StatusUnsupportedMediaType
		}
		if scanErr != nil {
			return map[string]any{"error": fmt.Sprintf("cannot read %s: %v", p, scanErr)}, http.StatusInternalServerError
		}
	} else {
		var walkErr error
		if hasSandboxRoots(cfg) {
			root, rel, rerr := cfg.openRootFor(p)
			if rerr != nil {
				return map[string]any{"error": rerr.Error(), "errorCode": "path_forbidden"}, http.StatusForbidden
			}
			walkErr = state.walkDir(root, rel, p, "", 0)
		} else {
			walkErr = state.walkDir(nil, p, p, "", 0)
		}
		if errors.Is(walkErr, context.Canceled) || errors.Is(walkErr, context.DeadlineExceeded) {
			return map[string]any{"error": "grep canceled: " + walkErr.Error()}, 499
		}
	}

	res := state.result()
	res["path"] = p
	res["grep"] = *b.Grep
	return res, http.StatusOK
}
