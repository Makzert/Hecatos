package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
	"unicode/utf16"
)

func encodeUTF16LEWithBOM(s string) []byte {
	u16 := utf16.Encode([]rune(s))
	out := make([]byte, 2+len(u16)*2)
	out[0] = 0xFF
	out[1] = 0xFE
	for i, v := range u16 {
		binary.LittleEndian.PutUint16(out[2+i*2:], v)
	}
	return out
}

func TestStreamingReadLinesAndHeadPage(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()

	dir := t.TempDir()
	cfg := &config{token: "tok", journal: j}
	srv := handler(cfg, time.Now())

	// 1. MaxBytes-only head page preserves exact \r\n and trailing \n (byte-for-byte node_edit compatible)
	// and writes ZERO rows to result_objects (skipObservation=true, not leaked in JSON).
	crlfPath := filepath.Join(dir, "crlf.txt")
	crlfText := "alpha\r\nbeta\r\ngamma\r\n"
	if err := os.WriteFile(crlfPath, []byte(crlfText), 0o600); err != nil {
		t.Fatal(err)
	}
	code, res := postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path":     crlfPath,
		"maxBytes": 24576,
	})
	if code != http.StatusOK {
		t.Fatalf("maxBytes head read failed: %d %+v", code, res)
	}
	if _, leaked := res["skipObservation"]; leaked {
		t.Fatalf("internal skipObservation flag leaked into JSON payload: %+v", res)
	}
	if res["content"] != crlfText {
		t.Fatalf("expected exact CRLF + trailing LF preservation %q, got %q", crlfText, res["content"])
	}
	if res["totalLines"] != float64(3) || res["endLine"] != float64(3) || res["hasMore"] != false {
		t.Fatalf("unexpected line metadata on trailing-LF file: %+v", res)
	}
	var obsCount int
	if err := j.db.QueryRow(`SELECT COUNT(*) FROM result_objects`).Scan(&obsCount); err != nil {
		t.Fatal(err)
	}
	if obsCount != 0 {
		t.Fatalf("expected 0 SQLite result_objects rows for paged /read, got %d", obsCount)
	}

	// 2. Numbered startLine/endLine (including endLine without startLine, hash:true Seek(0,0), and UTF-16LE BOM).
	u16Path := filepath.Join(dir, "utf16.log")
	u16Bytes := encodeUTF16LEWithBOM("line-one\r\nline-two\r\nline-three\r\nline-four\r\n")
	if err := os.WriteFile(u16Path, u16Bytes, 0o600); err != nil {
		t.Fatal(err)
	}
	wantSum := sha256.Sum256(u16Bytes)
	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path":    u16Path,
		"endLine": 2,
		"hash":    true,
	})
	if code != http.StatusOK {
		t.Fatalf("UTF-16LE endLine read failed: %d %+v", code, res)
	}
	if res["content"] != "1: line-one\n2: line-two" {
		t.Fatalf("unexpected numbered UTF-16LE content: %q", res["content"])
	}
	if res["startLine"] != float64(1) || res["endLine"] != float64(2) || res["totalLines"] != float64(4) || res["hasMore"] != true || res["nextLine"] != float64(3) {
		t.Fatalf("unexpected pagination metadata: %+v", res)
	}
	if res["sha256"] != hex.EncodeToString(wantSum[:]) {
		t.Fatalf("sha256 mismatch after streaming read: got %v, want %x", res["sha256"], wantSum)
	}

	// 3. ANSI escape-heavy output must stay <= 24,576 serialized JSON string body bytes, and >64 KiB mega-lines truncate cleanly.
	ansiPath := filepath.Join(dir, "ansi.log")
	var ansiBuf strings.Builder
	for i := 0; i < 400; i++ {
		ansiBuf.WriteString(strings.Repeat("\x1b[31mERR\x1b[0m ", 8))
		ansiBuf.WriteByte('\n')
	}
	if err := os.WriteFile(ansiPath, []byte(ansiBuf.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path":      ansiPath,
		"startLine": 1,
		"endLine":   400,
	})
	if code != http.StatusOK {
		t.Fatalf("ANSI read failed: %d %+v", code, res)
	}
	marshaledContent, err := json.Marshal(res["content"].(string))
	if err != nil {
		t.Fatal(err)
	}
	// marshaledContent includes surrounding quotes (2 bytes)
	if len(marshaledContent)-2 > maxPagedReadBytes {
		t.Fatalf("JSON-escaped content exceeded %d budget: got %d bytes", maxPagedReadBytes, len(marshaledContent)-2)
	}
	if res["hasMore"] != true {
		t.Fatalf("expected hasMore=true when JSON-escaped ANSI output hits budget: %+v", res)
	}

	megaPath := filepath.Join(dir, "mega.txt")
	if err := os.WriteFile(megaPath, []byte(strings.Repeat("M", 90<<10)+"\nsecond\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path":      megaPath,
		"startLine": 1,
		"endLine":   1,
	})
	if code != http.StatusOK {
		t.Fatalf("mega-line read failed: %d %+v", code, res)
	}
	if !strings.Contains(res["content"].(string), "[line truncated]") {
		t.Fatalf("expected mega-line truncation marker, got len=%d", len(res["content"].(string)))
	}

	// 4. True binary file with NUL returns 415 binary_file.
	binPath := filepath.Join(dir, "bin.dat")
	if err := os.WriteFile(binPath, []byte("header\n\x00\x01\x02\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path":      binPath,
		"startLine": 1,
		"endLine":   5,
	})
	if code != http.StatusUnsupportedMediaType || res["errorCode"] != "binary_file" {
		t.Fatalf("expected 415 binary_file, got %d %+v", code, res)
	}
}

func TestStreamingTailLinesSmallAndLarge(t *testing.T) {
	dir := t.TempDir()
	srv := handler(&config{token: "tok"}, time.Now())

	// 1. <= 16 MiB file returns exact 1-based line numbers and does not emit phantom line after trailing '\n'.
	smallPath := filepath.Join(dir, "small.log")
	if err := os.WriteFile(smallPath, []byte("L1\nL2\nL3\nL4\nL5\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, res := postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path":      smallPath,
		"tailLines": 2,
	})
	if code != http.StatusOK {
		t.Fatalf("small tailLines failed: %d %+v", code, res)
	}
	if res["content"] != "4: L4\n5: L5" || res["lineNumbered"] != true || res["startLine"] != float64(4) || res["endLine"] != float64(5) || res["totalLines"] != float64(5) {
		t.Fatalf("unexpected small tailLines result: %+v", res)
	}

	// 2. > 16 MiB UTF-8 file uses backward 64 KiB window and omits startLine/endLine/totalLines (never fabricates 1..N).
	largePath := filepath.Join(dir, "huge.log")
	f, err := os.Create(largePath)
	if err != nil {
		t.Fatal(err)
	}
	chunk := bytes.Repeat([]byte("0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\n"), 512)
	var written int64
	for written <= exactTotalLinesMaxBytes+256<<10 {
		n, werr := f.Write(chunk)
		if werr != nil {
			_ = f.Close()
			t.Fatal(werr)
		}
		written += int64(n)
	}
	if _, err := f.WriteString("TAIL-ALPHA\nTAIL-BETA\nTAIL-GAMMA\n"); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	_ = f.Close()

	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path":      largePath,
		"tailLines": 3,
	})
	if code != http.StatusOK {
		t.Fatalf("large tailLines failed: %d %+v", code, res)
	}
	if res["content"] != "TAIL-ALPHA\nTAIL-BETA\nTAIL-GAMMA" {
		t.Fatalf("unexpected large tailLines content: %q", res["content"])
	}
	if res["lineNumbered"] != false {
		t.Fatalf("expected lineNumbered=false on >16 MiB backward tail read, got %+v", res)
	}
	if _, hasStart := res["startLine"]; hasStart {
		t.Fatalf("must omit startLine when windowStart > 0: %+v", res)
	}
	if _, hasTotal := res["totalLines"]; hasTotal {
		t.Fatalf("must omit totalLines when windowStart > 0: %+v", res)
	}
	if off, ok := res["tailWindowOffset"].(float64); !ok || off <= 0 {
		t.Fatalf("expected positive tailWindowOffset, got %+v", res)
	}
}

func TestReadTextByteRangeUTF8AndMultibyte(t *testing.T) {
	dir := t.TempDir()
	srv := handler(&config{token: "tok"}, time.Now())

	// UTF-8 BOM + multi-byte runes ("你好世界🎉\n" = 3+3+3+3+4+1 = 17 bytes after 3-byte BOM).
	utf8Path := filepath.Join(dir, "multibyte.txt")
	body := append([]byte{0xEF, 0xBB, 0xBF}, []byte("你好世界🎉\n第二行内容\n")...)
	if err := os.WriteFile(utf8Path, body, 0o600); err != nil {
		t.Fatal(err)
	}

	// Offset 1 lands inside BOM -> aligns to byte 3 ("你"); limit 7 lands mid-"世" -> trims back to "你好" (6 bytes).
	code, res := postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path":   utf8Path,
		"text":   true,
		"offset": 1,
		"limit":  7,
	})
	if code != http.StatusOK {
		t.Fatalf("text+offset/limit failed: %d %+v", code, res)
	}
	if res["content"] != "你好" || res["offset"] != float64(3) || res["nextOffset"] != float64(9) || res["eof"] != false {
		t.Fatalf("unexpected UTF-8 aligned slice: %+v", res)
	}

	// Mid-rune offset (byte 4, second byte of "你") skips continuation bytes forward to "好" (byte 6) and reads to EOF.
	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path":   utf8Path,
		"text":   true,
		"offset": 4,
		"limit":  200,
	})
	if code != http.StatusOK {
		t.Fatalf("mid-rune text read failed: %d %+v", code, res)
	}
	if res["content"] != "好世界🎉\n第二行内容\n" || res["offset"] != float64(6) || res["eof"] != true {
		t.Fatalf("unexpected mid-rune aligned slice: %+v", res)
	}

	// Interior invalid UTF-8 byte must return 415 text_decode_failed (never silent corrupt bytes).
	badUTF8Path := filepath.Join(dir, "bad.txt")
	if err := os.WriteFile(badUTF8Path, []byte("valid\xff\xfeinvalid\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path":   badUTF8Path,
		"text":   true,
		"offset": 0,
		"limit":  64,
	})
	if code != http.StatusUnsupportedMediaType || res["errorCode"] != "text_decode_failed" {
		t.Fatalf("expected 415 text_decode_failed on invalid interior UTF-8, got %d %+v", code, res)
	}
}

func TestStreamingGrepSingleFileAndDirectorySandbox(t *testing.T) {
	rootDir := t.TempDir()
	outsideDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(outsideDir, "secret.txt"), []byte("NEEDLE_SECRET\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	if err := os.MkdirAll(filepath.Join(rootDir, "src"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(rootDir, ".git"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(rootDir, "node_modules", "pkg"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(rootDir, "src", "app.go"), []byte("line1\nNeedleOne\nline3\nline4\nline5\nneedleTwo\nline7\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(rootDir, "src", "win.txt"), encodeUTF16LEWithBOM("header\r\nNEEDLE_UTF16\r\nfooter\r\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(rootDir, "src", "bin.so"), []byte("NEEDLE_BIN\x00hidden\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(rootDir, ".git", "config"), []byte("NEEDLE_GIT\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(rootDir, "node_modules", "pkg", "index.js"), []byte("NEEDLE_NM\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	linkPath := filepath.Join(rootDir, "src", "escape_link.txt")
	hasSymlink := os.Symlink(filepath.Join(outsideDir, "secret.txt"), linkPath) == nil
	createOptionalTestFIFO(filepath.Join(rootDir, "src", "blocking.fifo"))

	sandboxCfg := &config{
		token: "tok",
		roots: []string{rootDir},
	}
	defer sandboxCfg.closeRoots()
	sandboxSrv := handler(sandboxCfg, time.Now())

	// 1. Directory grep under --root: matches app.go + UTF-16LE win.txt, skips .git, node_modules, binary, symlink, and FIFO!
	caseSensitive := false
	code, res := postTestJSONHandler(t, sandboxSrv, "tok", "/read", map[string]any{
		"path":          rootDir,
		"grep":          "needle",
		"caseSensitive": caseSensitive,
		"contextLines":  1,
	})
	if code != http.StatusOK {
		t.Fatalf("directory grep failed: %d %+v", code, res)
	}
	content := res["content"].(string)
	if res["matches"] != float64(3) {
		t.Fatalf("expected 3 matches across app.go (2) + win.txt (1), got %v:\n%s", res["matches"], content)
	}
	if !strings.Contains(content, "src/app.go:2: NeedleOne") || !strings.Contains(content, "--\nsrc/app.go:5- line5\nsrc/app.go:6: needleTwo") {
		t.Fatalf("expected context lines + '--' hunk separator in app.go, got:\n%s", content)
	}
	if !strings.Contains(content, "src/win.txt:2: NEEDLE_UTF16") {
		t.Fatalf("expected UTF-16LE BOM match, got:\n%s", content)
	}
	for _, forbidden := range []string{"NEEDLE_SECRET", "NEEDLE_BIN", "NEEDLE_GIT", "NEEDLE_NM"} {
		if strings.Contains(content, forbidden) {
			t.Fatalf("directory grep leaked %s:\n%s", forbidden, content)
		}
	}

	// 2. Direct grep on symlink target must fail closed (403 under --root, 400 in open mode).
	if hasSymlink {
		code, _ = postTestJSONHandler(t, sandboxSrv, "tok", "/read", map[string]any{
			"path": linkPath,
			"grep": "NEEDLE",
		})
		if code != http.StatusForbidden {
			t.Fatalf("expected 403 on symlink grep under --root, got %d", code)
		}

		openSrv := handler(&config{token: "tok"}, time.Now())
		code, _ = postTestJSONHandler(t, openSrv, "tok", "/read", map[string]any{
			"path": linkPath,
			"grep": "NEEDLE",
		})
		if code != http.StatusBadRequest {
			t.Fatalf("expected 400 on symlink grep in open mode, got %d", code)
		}
	}

	// 3. Invalid regex returns 400 invalid_regex.
	code, res = postTestJSONHandler(t, sandboxSrv, "tok", "/read", map[string]any{
		"path":    filepath.Join(rootDir, "src", "app.go"),
		"grep":    "([unclosed",
		"isRegex": true,
	})
	if code != http.StatusBadRequest || res["errorCode"] != "invalid_regex" {
		t.Fatalf("expected 400 invalid_regex, got %d %+v", code, res)
	}
}

func TestGrepDecodeFailureAndTruncationAreExplicit(t *testing.T) {
	dir := t.TempDir()
	invalid := filepath.Join(dir, "invalid.txt")
	if err := os.WriteFile(invalid, []byte("MATCH visible\ninvalid \xf0\x9f\x92"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := &config{token: "tok"}
	srv := handler(cfg, time.Now())
	code, payload := postTestJSONHandler(t, srv, "tok", "/read", map[string]any{"path": invalid, "grep": "MATCH", "sourceEncoding": "utf8"})
	if code != http.StatusUnsupportedMediaType || payload["errorCode"] != "text_decode_failed" {
		t.Fatalf("single-file grep must fail closed on malformed UTF-8, got %d %#v", code, payload)
	}

	tree := filepath.Join(dir, "tree")
	if err := os.Mkdir(tree, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tree, "invalid.txt"), []byte("MATCH visible\ninvalid \xf0\x9f\x92"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(tree, "clean.txt"), []byte("MATCH clean\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, payload = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{"path": tree, "grep": "MATCH", "isRegex": true, "sourceEncoding": "utf8"})
	if code != http.StatusOK || payload["complete"] != false || payload["truncated"] != true {
		t.Fatalf("directory grep should disclose malformed files, got %d %#v", code, payload)
	}
	if payload["matches"] != float64(1) || !strings.Contains(payload["content"].(string), "clean.txt:1: MATCH") || strings.Contains(payload["content"].(string), "invalid.txt") {
		t.Fatalf("malformed file output should roll back while clean file matches remain: %#v", payload)
	}

	longTree := filepath.Join(dir, "long-tree")
	if err := os.Mkdir(longTree, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(longTree, "long.txt"), []byte(strings.Repeat("x", maxStreamingLineBuf)+"MATCH_AFTER_TRUNCATION\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, payload = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{"path": longTree, "grep": "MATCH", "isRegex": true, "sourceEncoding": "utf8"})
	if code != http.StatusOK || payload["complete"] != false || payload["truncated"] != true {
		t.Fatalf("directory grep should disclose partial files, got %d %#v", code, payload)
	}
	partialReasons, _ := payload["partialReasons"].([]any)
	if strings.Contains(payload["content"].(string), "MATCH_AFTER_TRUNCATION") || len(partialReasons) == 0 || partialReasons[0] != "max_line_bytes" {
		t.Fatalf("truncated line suffix must not participate in matching and must be disclosed: %#v", payload)
	}
}

func TestSqliteFullWalTruncationFailOpenAndFsRmEscapeHatch(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()

	dir := t.TempDir()
	cfg := &config{token: "tok", journal: j}
	srv := handler(cfg, time.Now())

	// 1. Prove SetMaxOpenConns(1) deadlock-freedom when SQLITE_FULL occurs INSIDE an open *sql.Tx!
	// A SQLite BEFORE INSERT trigger fires while tx holds the single DB connection;
	// beginWithStatusOnce must roll back tx BEFORE tryReclaimWalOnFull() calls j.db.Exec("PRAGMA wal_checkpoint(TRUNCATE)").
	if _, err := j.db.Exec(`CREATE TRIGGER trig_mid_tx_full BEFORE INSERT ON commands WHEN NEW.stream_id='mid-tx-full-stream' BEGIN SELECT RAISE(ABORT, 'database or disk is full (13)'); END`); err != nil {
		t.Fatal(err)
	}
	doneCh := make(chan struct{})
	go func() {
		defer close(doneCh)
		stream := "mid-tx-full-stream"
		cmdID := "mid-tx-cmd-1"
		seq := int64(1)
		_, payload, code := commandJournalBegin(cfg, reqBody{
			StreamId:   &stream,
			CommandId:  &cmdID,
			CommandSeq: &seq,
		}, "write")
		if code != http.StatusInternalServerError || payload == nil {
			t.Errorf("expected 500 on mid-tx SQLITE_FULL trigger, got %d %+v", code, payload)
		}
	}()
	select {
	case <-doneCh:
	case <-time.After(3 * time.Second):
		t.Fatal("DEADLOCK: mid-transaction SQLITE_FULL blocked tryReclaimWalOnFull on SetMaxOpenConns(1)")
	}
	_, _ = j.db.Exec(`DROP TRIGGER trig_mid_tx_full`)

	// 2. publishObservation fail-open on SQLITE_FULL: >32 KiB /list still returns 200 OK with full entries.
	bigListDir := filepath.Join(dir, "many")
	if err := os.MkdirAll(bigListDir, 0o700); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 450; i++ {
		name := fmt.Sprintf("entry-%04d-%s.log", i, strings.Repeat("x", 64))
		if err := os.WriteFile(filepath.Join(bigListDir, name), []byte("ok"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	j.setTestInjectSqliteFull(func(op string) error {
		if op == "observation" {
			return errors.New("database or disk is full (13)")
		}
		return nil
	})
	code, listRes := postTestJSONHandler(t, srv, "tok", "/list", map[string]any{"path": bigListDir})
	j.setTestInjectSqliteFull(nil)
	if code != http.StatusOK {
		t.Fatalf("expected /list to fail-open on SQLITE_FULL, got %d %+v", code, listRes)
	}
	entries, ok := listRes["entries"].([]any)
	if !ok || len(entries) != 450 {
		t.Fatalf("expected all 450 in-memory entries on observation SQLITE_FULL, got %T len=%d", listRes["entries"], len(entries))
	}
	if _, hasErr := listRes["errorCode"]; hasErr {
		t.Fatalf("expected clean payload without result_store_unavailable errorCode: %+v", listRes)
	}

	// 3. /fs/rm emergency SQLITE_FULL escape hatch:
	// Case A: Frees disk space (begin fails with SQLITE_FULL, deletion clears disk full, recordCompletedSingleTx commits atomically + kicks pending bg retry).
	victimA := filepath.Join(dir, "victim-a.bin")
	if err := os.WriteFile(victimA, []byte("large-temp-artifact"), 0o600); err != nil {
		t.Fatal(err)
	}
	var diskStillFull atomic.Bool
	diskStillFull.Store(true)
	j.setTestInjectSqliteFull(func(op string) error {
		if op == "begin" && diskStillFull.Load() {
			return syscall.ENOSPC
		}
		if op == "recordCompleted" {
			if _, statErr := os.Stat(victimA); statErr == nil {
				return syscall.ENOSPC
			}
			diskStillFull.Store(false)
		}
		return nil
	})

	// Sequence gap (seq=2 when head=0) MUST fail-closed with 409 sequence_gap without deleting victimA!
	code, gapRes := postTestJSONHandler(t, srv, "tok", "/fs/rm", map[string]any{
		"path":       victimA,
		"streamId":   "rm-stream",
		"commandId":  "rm-gap",
		"commandSeq": 2,
	})
	if code != http.StatusConflict || gapRes["reason"] != "sequence_gap" {
		t.Fatalf("expected 409 sequence_gap during disk-full bypass precheck, got %d %+v", code, gapRes)
	}
	if _, statErr := os.Stat(victimA); statErr != nil {
		t.Fatalf("sequence_gap request must NOT execute /fs/rm side effect: %v", statErr)
	}

	// Valid seq=1 deletes victimA, frees space, and atomically records seq=1 in commands + streams.head_seq=1!
	code, rmRes := postTestJSONHandler(t, srv, "tok", "/fs/rm", map[string]any{
		"path":       victimA,
		"streamId":   "rm-stream",
		"commandId":  "rm-cmd-1",
		"commandSeq": 1,
	})
	j.setTestInjectSqliteFull(nil)
	if code != http.StatusOK {
		t.Fatalf("expected 200 OK on disk-freeing /fs/rm, got %d %+v", code, rmRes)
	}
	if rmRes["journalBypassed"] != nil {
		t.Fatalf("expected atomic post-delete commit without journalBypassed when space freed: %+v", rmRes)
	}
	head, err := j.head("rm-stream")
	if err != nil {
		t.Fatal(err)
	}
	if head["headSeq"] != int64(1) {
		t.Fatalf("expected streams.head_seq=1 after atomic post-delete commit, got %+v", head)
	}

	// Duplicate commandId while disk is full again MUST fail-closed with 409 duplicate_command_id!
	j.setTestInjectSqliteFull(func(op string) error { return syscall.ENOSPC })
	code, dupRes := postTestJSONHandler(t, srv, "tok", "/fs/rm", map[string]any{
		"path":       victimA,
		"streamId":   "rm-stream",
		"commandId":  "rm-cmd-1",
		"commandSeq": 2,
	})
	if code != http.StatusConflict || dupRes["reason"] != "duplicate_command_id" {
		t.Fatalf("expected 409 duplicate_command_id during disk-full bypass precheck, got %d %+v", code, dupRes)
	}

	// Case B: Persistent SQLITE_FULL (e.g. cross-mount cleanup) -> deletes target, returns journalBypassed:"disk_full",
	// leaves head_seq=1 unadvanced, and retrying seq=2 after target is gone returns 404 with journalBypassed:"disk_full"!
	victimB := filepath.Join(dir, "victim-b.bin")
	if err := os.WriteFile(victimB, []byte("cross-mount"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, bypassRes := postTestJSONHandler(t, srv, "tok", "/fs/rm", map[string]any{
		"path":       victimB,
		"streamId":   "rm-stream",
		"commandId":  "rm-cmd-2",
		"commandSeq": 2,
	})
	if code != http.StatusOK || bypassRes["journalBypassed"] != "disk_full" {
		t.Fatalf("expected 200 OK with journalBypassed=disk_full, got %d %+v", code, bypassRes)
	}
	if _, statErr := os.Stat(victimB); !os.IsNotExist(statErr) {
		t.Fatalf("expected victimB to be removed, statErr=%v", statErr)
	}
	headAfterBypass, err := j.head("rm-stream")
	if err != nil {
		t.Fatal(err)
	}
	if headAfterBypass["headSeq"] != int64(1) {
		t.Fatalf("persistent disk-full bypass must leave head_seq=1 unconsumed, got %+v", headAfterBypass)
	}

	// Lost-response retry of the already-removed path while disk is still full returns 404 + journalBypassed:"disk_full".
	code, retry404Res := postTestJSONHandler(t, srv, "tok", "/fs/rm", map[string]any{
		"path":       victimB,
		"streamId":   "rm-stream",
		"commandId":  "rm-cmd-2",
		"commandSeq": 2,
	})
	j.setTestInjectSqliteFull(nil)
	if code != http.StatusNotFound || retry404Res["journalBypassed"] != "disk_full" {
		t.Fatalf("expected 404 with journalBypassed=disk_full on retry of removed path, got %d %+v", code, retry404Res)
	}

	// Once disk space recovers, seq=2 is cleanly accepted for the next normal mutation!
	nextWritePath := filepath.Join(dir, "recovered.txt")
	code, writeRes := postTestJSONHandler(t, srv, "tok", "/write", map[string]any{
		"path":       nextWritePath,
		"content":    "healthy again",
		"streamId":   "rm-stream",
		"commandId":  "write-after-recovery",
		"commandSeq": 2,
	})
	if code != http.StatusOK {
		t.Fatalf("expected seq=2 to succeed normally after unconsumed disk-full bypass, got %d %+v", code, writeRes)
	}
}

func TestDiskFullBypassAndReadSliceEdgeCases(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()

	dir := t.TempDir()
	cfg := &config{token: "tok", journal: j}
	srv := handler(cfg, time.Now())

	// 1. diskFullBypassMu RWMutex blocks concurrent freed-space beginWithStatus while /fs/rm bypass is committing!
	victimRace := filepath.Join(dir, "victim-race.bin")
	if err := os.WriteFile(victimRace, []byte("race"), 0o600); err != nil {
		t.Fatal(err)
	}
	inRecord := make(chan struct{})
	releaseRecord := make(chan struct{})
	var beginCalls atomic.Int32
	j.setTestInjectSqliteFull(func(op string) error {
		// Fail both attempt 1 and WAL-reclaim retry attempt 2 of /fs/rm's beginWithStatus,
		// then allow attempt 3 (the concurrent freed-space /write) to succeed.
		if op == "begin" && beginCalls.Add(1) <= 2 {
			return syscall.ENOSPC
		}
		if op == "recordCompleted" {
			close(inRecord)
			<-releaseRecord
		}
		return nil
	})
	defer j.setTestInjectSqliteFull(nil)

	rmDone := make(chan int, 1)
	go func() {
		code, _ := postTestJSONHandler(t, srv, "tok", "/fs/rm", map[string]any{
			"path":       victimRace,
			"streamId":   "race-stream",
			"commandId":  "race-rm-1",
			"commandSeq": 1,
		})
		rmDone <- code
	}()

	<-inRecord
	// Start concurrent shared-lease /write on seq=1 AFTER space is freed (begin no longer returns ENOSPC):
	// it MUST wait on diskFullBypassMu.RLock() until /fs/rm commits seq=1, then receive 409 sequence_already_used!
	writeDone := make(chan int, 1)
	go func() {
		code, _ := postTestJSONHandler(t, srv, "tok", "/write", map[string]any{
			"path":       filepath.Join(dir, "concurrent.txt"),
			"content":    "contender",
			"streamId":   "race-stream",
			"commandId":  "race-write-1",
			"commandSeq": 1,
		})
		writeDone <- code
	}()
	select {
	case got := <-writeDone:
		close(releaseRecord)
		t.Fatalf("concurrent beginWithStatus bypassed diskFullBypassMu (got %d before /fs/rm finished)", got)
	case <-time.After(40 * time.Millisecond):
	}
	close(releaseRecord)
	if rmCode := <-rmDone; rmCode != http.StatusOK {
		t.Fatalf("expected /fs/rm to commit 200 OK, got %d", rmCode)
	}
	if wrCode := <-writeDone; wrCode != http.StatusConflict {
		t.Fatalf("expected contending seq=1 /write to fail with 409 after /fs/rm committed seq=1, got %d", wrCode)
	}
	j.setTestInjectSqliteFull(nil)

	// 2. handleReadTextByteRange JSON-escape vs raw limit, zero-progress guard, and corrupt continuation bytes!
	nlPath := filepath.Join(dir, "newline.txt")
	if err := os.WriteFile(nlPath, []byte("\n<tag>\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	// limit=1 on "\n" (1 raw byte, 2 JSON-escaped bytes) MUST return "\n" with nextOffset=1 (not empty infinite loop!).
	code, res := postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path": nlPath, "text": true, "offset": 0, "limit": 1,
	})
	if code != http.StatusOK || res["content"] != "\n" || res["nextOffset"] != float64(1) {
		t.Fatalf("limit=1 on '\\n' failed: %d %+v", code, res)
	}
	// limit=2 on 3-byte UTF-8 rune "你" cannot fit a single rune -> 400 invalid_read_params (never nextOffset==offset).
	mbPath := filepath.Join(dir, "mb.txt")
	if err := os.WriteFile(mbPath, []byte("你好"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path": mbPath, "text": true, "offset": 0, "limit": 2,
	})
	if code != http.StatusBadRequest || res["errorCode"] != "invalid_read_params" {
		t.Fatalf("expected 400 invalid_read_params when limit < UTF-8 rune width, got %d %+v", code, res)
	}

	// GBK "啊hello" (0xB0 0xA1 + "hello") at offset=0 MUST return 415 text_decode_failed (not skip 0xB0 0xA1!).
	gbkLeadPath := filepath.Join(dir, "gbk-lead.txt")
	if err := os.WriteFile(gbkLeadPath, append([]byte{0xB0, 0xA1}, []byte("hello")...), 0o600); err != nil {
		t.Fatal(err)
	}
	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path": gbkLeadPath, "text": true, "offset": 0, "limit": 32,
	})
	if code != http.StatusUnsupportedMediaType || res["errorCode"] != "text_decode_failed" {
		t.Fatalf("expected 415 text_decode_failed on GBK 0xB0 0xA1 at offset 0, got %d %+v", code, res)
	}

	// Corrupt 0x80 at page boundary ("aaaa\x80bbbb") MUST fail closed with 415 text_decode_failed on page 1 (offset=0, limit=5)!
	boundaryPath := filepath.Join(dir, "boundary-bad.txt")
	if err := os.WriteFile(boundaryPath, []byte("aaaa\x80bbbb"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path": boundaryPath, "text": true, "offset": 0, "limit": 5,
	})
	if code != http.StatusUnsupportedMediaType || res["errorCode"] != "text_decode_failed" {
		t.Fatalf("expected 415 text_decode_failed on corrupt 0x80 at slice boundary, got %d %+v", code, res)
	}

	// 3. Directory grep rolls back partial matches from >32 KiB text-preamble binary files,
	// centers >512-byte line match snippets, and stops walk on max_matches even after skipped_oversized_file!
	grepDir := filepath.Join(dir, "grep-reg")
	if err := os.MkdirAll(grepDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// Binary file with >32 KiB text preamble containing a match in chunk 1 followed by NUL byte in chunk 2 (40 KiB):
	var preambleBin []byte
	preambleBin = append(preambleBin, []byte("header NEEDLE_PREAMBLE_LEAK\n")...)
	preambleBin = append(preambleBin, bytes.Repeat([]byte("padding line without token\n"), 1500)...)
	preambleBin = append(preambleBin, 0x00, 0x01)
	if err := os.WriteFile(filepath.Join(grepDir, "01-preamble.bin"), preambleBin, 0o600); err != nil {
		t.Fatal(err)
	}
	// 4 KiB line where NEEDLE appears at byte ~2,000:
	longMatchLine := strings.Repeat("a", 2000) + "NEEDLE_CENTERED_TARGET" + strings.Repeat("z", 2000) + "\n"
	if err := os.WriteFile(filepath.Join(grepDir, "02-long.js"), []byte(longMatchLine), 0o600); err != nil {
		t.Fatal(err)
	}
	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path": grepDir, "grep": "NEEDLE_",
	})
	if code != http.StatusOK {
		t.Fatalf("grep regression check failed: %d %+v", code, res)
	}
	gContent := res["content"].(string)
	if strings.Contains(gContent, "NEEDLE_PREAMBLE_LEAK") {
		t.Fatalf("binary file with >32 KiB text preamble leaked partial grep match")
	}
	if res["matches"] != float64(1) || !strings.Contains(gContent, "NEEDLE_CENTERED_TARGET") {
		t.Fatalf("expected centered match snippet containing NEEDLE_CENTERED_TARGET (1 match), got matches=%v content=%q", res["matches"], gContent)
	}

	// 4. tailLines=2000 on 500 x 8 KiB lines (4 MiB) stays memory-bounded and keeps exact final lines + totalLines!
	tailHeavyPath := filepath.Join(dir, "tail-heavy.log")
	var heavyBuf bytes.Buffer
	for i := 1; i <= 500; i++ {
		fmt.Fprintf(&heavyBuf, "ROW-%04d-%s\n", i, strings.Repeat("x", 8000))
	}
	if err := os.WriteFile(tailHeavyPath, heavyBuf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path": tailHeavyPath, "tailLines": 2000,
	})
	if code != http.StatusOK {
		t.Fatalf("heavy tailLines failed: %d %+v", code, res)
	}
	if res["totalLines"] != float64(500) || res["endLine"] != float64(500) || res["truncated"] != true {
		t.Fatalf("unexpected tailLines metadata on heavy file: start=%v end=%v total=%v trunc=%v", res["startLine"], res["endLine"], res["totalLines"], res["truncated"])
	}
	if !strings.Contains(res["content"].(string), "500: ROW-0500-") {
		t.Fatalf("expected newest line 500 in tail output")
	}

	// 5. Un-BOMed GBK file read without sourceEncoding via maxBytes (default node_read), startLine, or tailLines
	// MUST fail closed with 415 text_decode_failed (never silent U+FFFD replacement corruption!),
	// while explicit sourceEncoding:"gbk" and legitimate UTF-8 U+FFFD characters succeed with 200 OK!
	gbkRaw, err := encodeTextInput("中文配置=正常\n第二行=通过\n", "gbk")
	if err != nil {
		t.Fatal(err)
	}
	gbkNoBomPath := filepath.Join(dir, "config-gbk.ini")
	if err := os.WriteFile(gbkNoBomPath, gbkRaw, 0o600); err != nil {
		t.Fatal(err)
	}
	for _, probeBody := range []map[string]any{
		{"path": gbkNoBomPath, "maxBytes": 24576},
		{"path": gbkNoBomPath, "startLine": 1, "endLine": 2},
		{"path": gbkNoBomPath, "tailLines": 2},
	} {
		code, res = postTestJSONHandler(t, srv, "tok", "/read", probeBody)
		if code != http.StatusUnsupportedMediaType || res["errorCode"] != "text_decode_failed" {
			t.Fatalf("expected 415 text_decode_failed on un-BOMed GBK for %+v, got %d %+v", probeBody, code, res)
		}
	}
	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path": gbkNoBomPath, "maxBytes": 24576, "sourceEncoding": "gbk",
	})
	if code != http.StatusOK || res["content"] != "中文配置=正常\n第二行=通过\n" {
		t.Fatalf("expected 200 OK with sourceEncoding=gbk, got %d %+v", code, res)
	}

	legitFFFDPath := filepath.Join(dir, "legit-fffd.txt")
	legitFFFD := "symbol \ufffd is valid UTF-8\n"
	if err := os.WriteFile(legitFFFDPath, []byte(legitFFFD), 0o600); err != nil {
		t.Fatal(err)
	}
	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path": legitFFFDPath, "maxBytes": 24576,
	})
	if code != http.StatusOK || res["content"] != legitFFFD {
		t.Fatalf("expected valid UTF-8 containing literal U+FFFD to succeed, got %d %+v", code, res)
	}
}

func TestReadGrepPaginationAndBudgetRollback(t *testing.T) {
	dir := t.TempDir()
	cfg := &config{token: "tok", roots: []string{dir}}
	defer cfg.closeRoots()
	srv := handler(cfg, time.Now())

	// 1. Single-file 450 matches -> exact 3-page pagination via matchOffset (200 + 200 + 50).
	bigPath := filepath.Join(dir, "big.log")
	var bigBuf bytes.Buffer
	for i := 1; i <= 450; i++ {
		fmt.Fprintf(&bigBuf, "needle-%03d\n", i)
	}
	if err := os.WriteFile(bigPath, bigBuf.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}

	code, p1 := postTestJSONHandler(t, srv, "tok", "/read", map[string]any{"path": bigPath, "grep": "needle-"})
	if code != http.StatusOK || p1["matches"] != float64(200) || p1["hasMore"] != true || p1["nextMatchOffset"] != float64(200) || p1["truncated"] != true || p1["truncationReason"] != "max_matches" {
		t.Fatalf("page 1 mismatch: %d %+v", code, p1)
	}
	if _, hasOffset := p1["matchOffset"]; hasOffset {
		t.Fatalf("page 1 should omit matchOffset when 0: %+v", p1)
	}

	code, p2 := postTestJSONHandler(t, srv, "tok", "/read", map[string]any{"path": bigPath, "grep": "needle-", "matchOffset": 200})
	if code != http.StatusOK || p2["matches"] != float64(200) || p2["matchOffset"] != float64(200) || p2["hasMore"] != true || p2["nextMatchOffset"] != float64(400) {
		t.Fatalf("page 2 mismatch: %d %+v", code, p2)
	}
	if !strings.Contains(p2["content"].(string), "201: needle-201") || !strings.Contains(p2["content"].(string), "400: needle-400") {
		t.Fatalf("page 2 content range unexpected: %.120q", p2["content"])
	}

	code, p3 := postTestJSONHandler(t, srv, "tok", "/read", map[string]any{"path": bigPath, "grep": "needle-", "matchOffset": 400})
	if code != http.StatusOK || p3["matches"] != float64(50) || p3["matchOffset"] != float64(400) || p3["hasMore"] != false || p3["truncated"] != false || p3["complete"] != true {
		t.Fatalf("page 3 mismatch: %d %+v", code, p3)
	}
	if _, hasNext := p3["nextMatchOffset"]; hasNext {
		t.Fatalf("final page must omit nextMatchOffset: %+v", p3)
	}
	if !strings.Contains(p3["content"].(string), "401: needle-401") || !strings.Contains(p3["content"].(string), "450: needle-450") {
		t.Fatalf("page 3 content range unexpected: %.120q", p3["content"])
	}

	// 2. Directory grep with contextLines preserves skipped match as before-context for next page.
	subDir := filepath.Join(dir, "dirgrep")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(subDir, "a.txt"), []byte("hit-1\nhit-2\ntail\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(subDir, "b.txt"), []byte("ctx-b\nhit-3\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, ctxPage := postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path": subDir, "grep": "hit-", "contextLines": 1, "matchOffset": 1,
	})
	if code != http.StatusOK || ctxPage["matches"] != float64(2) || ctxPage["hasMore"] != false {
		t.Fatalf("dir ctx page mismatch: %d %+v", code, ctxPage)
	}
	ctxText := ctxPage["content"].(string)
	if !strings.Contains(ctxText, "a.txt:1- hit-1") || !strings.Contains(ctxText, "a.txt:2: hit-2") || !strings.Contains(ctxText, "b.txt:2: hit-3") {
		t.Fatalf("expected skipped hit-1 as before-context for hit-2, got:\n%s", ctxText)
	}

	// 3. Atomic before-context rollback + single-match retry preserving max_line_bytes + zero-progress guard.
	ctxPath := filepath.Join(dir, "ctx-budget.log")
	megaMatch := strings.Repeat("a", maxStreamingLineBuf+100) + "\n"
	// Sized so prev-1 (21B) and prev-2 (+23B=44B) genuinely write into outBuilder under maxBytes=45
	// before match-alpha (+16B=60B > 45B) overflows and triggers Truncate(mOutLen) rollback;
	// similarly prev-3 (21B) writes under maxBytes=30 before match-beta (+15B=36B > 30B) overflows.
	ctxContent := "prev-1-aaaaaaaaaaa\nprev-2-bbbbbbbbbbb\nmatch-alpha\n" + megaMatch + "prev-3-ccccccccccc\nmatch-beta\n"
	if err := os.WriteFile(ctxPath, []byte(ctxContent), 0o600); err != nil {
		t.Fatal(err)
	}
	// Budget fits prev-1 + prev-2 (44B <= 45B) and match-alpha alone (14B <= 45B), but NOT all three (60B > 45B)
	// -> rolls back emitted before-context, retries match-alpha, discloses output_budget, no orphaned "- " lines.
	code, retryRes := postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path": ctxPath, "grep": "match-", "contextLines": 2, "maxBytes": 45,
	})
	if code != http.StatusOK || retryRes["matches"] != float64(1) || retryRes["hasMore"] != true || retryRes["nextMatchOffset"] != float64(1) || retryRes["truncated"] != true {
		t.Fatalf("before-context rollback retry mismatch: %d %+v", code, retryRes)
	}
	if strings.Contains(retryRes["content"].(string), "prev-1-") || strings.Contains(retryRes["content"].(string), "prev-2-") {
		t.Fatalf("orphaned before-context lines leaked into content: %q", retryRes["content"])
	}
	if retryRes["content"].(string) != "3: match-alpha" {
		t.Fatalf("unexpected retry content after before-context rollback: %q", retryRes["content"])
	}
	// Multi-match rollback (g.matches >= 1): match #1 + after-context fit (22B), then "--" (+4B=26B)
	// and match #2's before-context (+13B=39B) genuinely write into outBuilder under maxBytes=42 before
	// match #2 itself (+27B=66B > 42B) overflows -> both "--" and before-context must roll back cleanly.
	multiCtxPath := filepath.Join(dir, "multi-ctx-rollback.log")
	multiCtxContent := "match-one\ngap-1\ngap-2\nprev-two\nmatch-two-long-payload\n"
	if err := os.WriteFile(multiCtxPath, []byte(multiCtxContent), 0o600); err != nil {
		t.Fatal(err)
	}
	code, multiRollRes := postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path": multiCtxPath, "grep": "match-", "contextLines": 1, "maxBytes": 42,
	})
	if code != http.StatusOK || multiRollRes["matches"] != float64(1) || multiRollRes["hasMore"] != true || multiRollRes["nextMatchOffset"] != float64(1) || multiRollRes["truncated"] != true {
		t.Fatalf("multi-match before-context rollback mismatch: %d %+v", code, multiRollRes)
	}
	if multiRollRes["content"].(string) != "1: match-one\n2- gap-1" {
		t.Fatalf("multi-match rollback leaked separator or before-context: %q", multiRollRes["content"])
	}
	// Budget smaller than even the match line -> matches=0, hasMore=true, NO nextMatchOffset (prevents infinite loop).
	code, zeroRes := postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path": ctxPath, "grep": "match-", "maxBytes": 4,
	})
	if code != http.StatusOK || zeroRes["matches"] != float64(0) || zeroRes["hasMore"] != true {
		t.Fatalf("zero-progress budget mismatch: %d %+v", code, zeroRes)
	}
	if _, hasNext := zeroRes["nextMatchOffset"]; hasNext {
		t.Fatalf("zero-progress grep must omit nextMatchOffset: %+v", zeroRes)
	}
	// Verify max_line_bytes from earlier line in same file is preserved when later match rolls back prev-3 and retries.
	code, megaRetry := postTestJSONHandler(t, srv, "tok", "/read", map[string]any{
		"path": ctxPath, "grep": "match-beta", "contextLines": 1, "maxBytes": 30,
	})
	if code != http.StatusOK || megaRetry["matches"] != float64(1) || megaRetry["truncated"] != true {
		t.Fatalf("megaRetry mismatch: %d %+v", code, megaRetry)
	}
	if megaRetry["content"].(string) != "6: match-beta" {
		t.Fatalf("megaRetry leaked before-context after rollback: %q", megaRetry["content"])
	}
	reasonsAny, _ := megaRetry["partialReasons"].([]any)
	reasonStrs := make([]string, 0, len(reasonsAny))
	for _, item := range reasonsAny {
		if s, ok := item.(string); ok {
			reasonStrs = append(reasonStrs, s)
		}
	}
	if !slices.Contains(reasonStrs, "max_line_bytes") || !slices.Contains(reasonStrs, "output_budget") {
		t.Fatalf("expected both max_line_bytes and output_budget in partialReasons, got %v", reasonStrs)
	}

	// 4. Validation: matchOffset without grep or out of bounds -> 400 invalid_read_params.
	for _, bad := range []map[string]any{
		{"path": bigPath, "matchOffset": 10},
		{"path": bigPath, "grep": "needle-", "matchOffset": -1},
		{"path": bigPath, "grep": "needle-", "matchOffset": maxGrepMatchOffset + 1},
	} {
		code, errRes := postTestJSONHandler(t, srv, "tok", "/read", bad)
		if code != http.StatusBadRequest || errRes["errorCode"] != "invalid_read_params" {
			t.Fatalf("expected 400 invalid_read_params for %+v, got %d %+v", bad, code, errRes)
		}
	}

	// 5. Ceiling guard: nextMatchOffset > maxGrepMatchOffset omits nextMatchOffset and records max_match_offset.
	ceilState := &grepState{
		matchOffset:      maxGrepMatchOffset,
		matches:          1,
		hasMore:          true,
		nextMatchOffset:  maxGrepMatchOffset + 1,
		truncated:        true,
		truncationReason: "output_budget",
		partialReasons:   []string{"output_budget"},
	}
	ceilRes := ceilState.result()
	if _, hasNext := ceilRes["nextMatchOffset"]; hasNext {
		t.Fatalf("nextMatchOffset > maxGrepMatchOffset must be omitted: %+v", ceilRes)
	}
	ceilReasons, _ := ceilRes["partialReasons"].([]string)
	if !slices.Contains(ceilReasons, "max_match_offset") {
		t.Fatalf("expected max_match_offset in partialReasons, got %+v", ceilRes)
	}
}

func TestReadSliceTruncatedSemantics(t *testing.T) {
	dir := t.TempDir()
	cfg := &config{token: "tok", roots: []string{dir}}
	defer cfg.closeRoots()
	srv := handler(cfg, time.Now())

	// 1. Line range returning all requested lines intact -> hasMore=true, truncated=false.
	linesPath := filepath.Join(dir, "fifty.txt")
	var lb bytes.Buffer
	for i := 1; i <= 50; i++ {
		fmt.Fprintf(&lb, "line-%02d\n", i)
	}
	if err := os.WriteFile(linesPath, lb.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	code, res := postTestJSONHandler(t, srv, "tok", "/read", map[string]any{"path": linesPath, "startLine": 1, "endLine": 10})
	if code != http.StatusOK || res["hasMore"] != true || res["nextLine"] != float64(11) || res["truncated"] != false {
		t.Fatalf("complete requested line slice must have hasMore=true, truncated=false: %d %+v", code, res)
	}

	// 2. Single mega-line at EOF (> maxOut) -> hasMore=false, truncated=true.
	megaEOFPath := filepath.Join(dir, "mega-eof.txt")
	if err := os.WriteFile(megaEOFPath, []byte(strings.Repeat("M", 90_000)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{"path": megaEOFPath, "startLine": 1, "endLine": 1})
	if code != http.StatusOK || res["hasMore"] != false || res["truncated"] != true || !strings.Contains(res["content"].(string), "[line truncated]") {
		t.Fatalf("mega-line at EOF must report truncated=true: %d %+v", code, res)
	}

	// 3. tailLines returning all requested tail lines intact -> truncated=false.
	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{"path": linesPath, "tailLines": 10})
	if code != http.StatusOK || res["startLine"] != float64(41) || res["endLine"] != float64(50) || res["totalLines"] != float64(50) || res["truncated"] != false {
		t.Fatalf("complete tailLines slice must report truncated=false: %d %+v", code, res)
	}

	// 4. tailLines where early lines were huge (evicted from ring) but final 10 lines are tiny -> truncated=false!
	agedTailPath := filepath.Join(dir, "aged-tail.log")
	var aged bytes.Buffer
	for i := 1; i <= 10; i++ {
		fmt.Fprintf(&aged, "EARLY-%02d-%s\n", i, strings.Repeat("E", 10_000))
	}
	for i := 11; i <= 20; i++ {
		fmt.Fprintf(&aged, "LATE-%02d\n", i)
	}
	if err := os.WriteFile(agedTailPath, aged.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{"path": agedTailPath, "tailLines": 10})
	if code != http.StatusOK || res["startLine"] != float64(11) || res["endLine"] != float64(20) || res["truncated"] != false {
		t.Fatalf("aged-out early large lines must not poison tailLines truncated flag: %d %+v", code, res)
	}

	// 5. tailLines=1 on a 30 KiB final line -> truncated=true!
	megaTailPath := filepath.Join(dir, "mega-tail.log")
	if err := os.WriteFile(megaTailPath, []byte("short-1\n"+strings.Repeat("T", 30_000)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{"path": megaTailPath, "tailLines": 1})
	if code != http.StatusOK || res["truncated"] != true || !strings.Contains(res["content"].(string), "[line truncated]") {
		t.Fatalf("single clipped tail line must report truncated=true: %d %+v", code, res)
	}

	// 6. Text byte-range reads: limit < maxOut -> truncated=false; limit > maxOut (clamped) with !eof -> truncated=true; limit > maxOut at EOF -> truncated=false.
	bytePath := filepath.Join(dir, "bytes-50k.txt")
	if err := os.WriteFile(bytePath, []byte(strings.Repeat("B", 50_000)), 0o600); err != nil {
		t.Fatal(err)
	}
	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{"path": bytePath, "text": true, "offset": 0, "limit": 100})
	if code != http.StatusOK || res["eof"] != false || res["nextOffset"] != float64(100) || res["truncated"] != false {
		t.Fatalf("exact small text byte slice must report truncated=false: %d %+v", code, res)
	}
	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{"path": bytePath, "text": true, "offset": 0, "limit": 50_000})
	if code != http.StatusOK || res["eof"] != false || res["truncated"] != true {
		t.Fatalf("clamped limit > maxPagedReadBytes with !eof must report truncated=true: %d %+v", code, res)
	}
	smallBytePath := filepath.Join(dir, "bytes-10k.txt")
	if err := os.WriteFile(smallBytePath, []byte(strings.Repeat("S", 10_000)), 0o600); err != nil {
		t.Fatal(err)
	}
	code, res = postTestJSONHandler(t, srv, "tok", "/read", map[string]any{"path": smallBytePath, "text": true, "offset": 0, "limit": 50_000})
	if code != http.StatusOK || res["eof"] != true || res["truncated"] != false {
		t.Fatalf("clamped limit reaching EOF must report truncated=false: %d %+v", code, res)
	}
}
