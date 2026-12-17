package main

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func stringPtr(value string) *string { return &value }

func sha256Text(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

func TestMediaTicketServesRangesWithoutHashingTheWholeFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "sample.mp4")
	if err := os.WriteFile(path, []byte("0123456789"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg := &config{token: "media-test-secret", host: "127.0.0.1", port: 18789}
	ticketResult, status := handleMediaTicket(reqBody{Path: stringPtr(path)}, cfg)
	if status != http.StatusOK {
		t.Fatalf("ticket status = %d: %#v", status, ticketResult)
	}
	ticket, ok := ticketResult["ticket"].(string)
	if !ok || ticket == "" {
		t.Fatalf("ticket = %#v", ticketResult["ticket"])
	}

	request := httptest.NewRequest(http.MethodGet, "/media?ticket="+ticket, nil)
	request.Header.Set("Range", "bytes=2-5")
	response := httptest.NewRecorder()
	handleMedia(response, request, cfg.token)
	if response.Code != http.StatusPartialContent {
		t.Fatalf("media status = %d, want 206: %s", response.Code, response.Body.String())
	}
	if got := response.Body.String(); got != "2345" {
		t.Fatalf("media body = %q, want %q", got, "2345")
	}
}

func TestHealthAdvertisesConflictCapabilities(t *testing.T) {
	health := handleHealth(&config{}, time.Now())
	capabilities, ok := health["capabilities"].([]string)
	if !ok {
		t.Fatalf("capabilities = %#v", health["capabilities"])
	}
	want := map[string]bool{"atomic-write-v1": true, "write-conflict-v1": true, "read-hash-v1": true, "acl-preserve-v1": true, xattrCapability(): true}
	for _, capability := range capabilities {
		delete(want, capability)
	}
	if len(want) != 0 {
		t.Fatalf("missing capabilities: %#v", want)
	}
}

func TestWriteRejectsStaleExpectedSha256(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.txt")
	if err := os.WriteFile(path, []byte("initial"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("external change"), 0o600); err != nil {
		t.Fatal(err)
	}

	result, status := handleWrite(reqBody{
		Path:           stringPtr(path),
		Content:        stringPtr("agent change"),
		ExpectedSha256: stringPtr(sha256Text("initial")),
	})
	if status != 409 {
		t.Fatalf("write status = %d, want 409: %#v", status, result)
	}
	if result["conflict"] != true {
		t.Fatalf("conflict response = %#v", result)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "external change" {
		t.Fatalf("stale write changed content to %q", got)
	}
	if result["actualSha256"] != sha256Text("external change") {
		t.Fatalf("actualSha256 = %#v", result["actualSha256"])
	}
}

func TestEditRejectsStaleExpectedSha256(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "notes.txt")
	if err := os.WriteFile(path, []byte("before\nexternal\n"), 0o640); err != nil {
		t.Fatal(err)
	}

	result, status := handleEdit(reqBody{
		Path:           stringPtr(path),
		ExpectedSha256: stringPtr(sha256Text("before\n")),
		Edits:          &[]editReq{{OldText: "before", NewText: "after"}},
	})
	if status != 409 {
		t.Fatalf("edit status = %d, want 409: %#v", status, result)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "before\nexternal\n" {
		t.Fatalf("stale edit changed content to %q", got)
	}
}

func TestAtomicWriteReplacesCompleteFileAndPreservesMode(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config.txt")
	if err := os.WriteFile(path, []byte("old content"), 0o600); err != nil {
		t.Fatal(err)
	}

	result, status := handleWrite(reqBody{Path: stringPtr(path), Content: stringPtr("new content")})
	if status != 200 {
		t.Fatalf("write status = %d: %#v", status, result)
	}
	if result["sha256"] != sha256Text("new content") {
		t.Fatalf("sha256 = %#v", result["sha256"])
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "new content" {
		t.Fatalf("content = %q, want %q", got, "new content")
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	// Windows has no per-file POSIX permission bits: os.Stat reports 0666 for a
	// regular file and the 0o600 passed to OpenFile is ignored by the filesystem.
	// atomicWriteFile preserves whatever os.Stat().Mode().Perm() reports, which on
	// Windows is 0666 — the replace+preserve contract still holds, the expected
	// value just differs by platform.
	want := os.FileMode(0o600)
	if runtime.GOOS == "windows" {
		want = os.FileMode(0o666)
	}
	if got := info.Mode().Perm(); got != want {
		t.Fatalf("mode = %o, want %o", got, want)
	}

	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "config.txt" {
		t.Fatalf("temporary files remain: %#v", entries)
	}
}

func TestAtomicWriteCreatesNewFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "new.txt")
	result, status := handleWrite(reqBody{Path: stringPtr(path), Content: stringPtr("created")})
	if status != 200 {
		t.Fatalf("write status = %d: %#v", status, result)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "created" {
		t.Fatalf("content = %q, want %q", got, "created")
	}
}

func TestAtomicWriteDoesNotReplaceDirectory(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target")
	if err := os.Mkdir(target, 0o755); err != nil {
		t.Fatal(err)
	}

	result, status := handleWrite(reqBody{Path: stringPtr(target), Content: stringPtr("must not replace directory")})
	if status == 200 {
		t.Fatalf("write unexpectedly succeeded: %#v", result)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Name() != "target" || !entries[0].IsDir() {
		t.Fatalf("target directory or temporary files changed: %#v", entries)
	}
}

func TestEditUsesAtomicWrite(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "notes.txt")
	if err := os.WriteFile(path, []byte("before\nkeep\n"), 0o640); err != nil {
		t.Fatal(err)
	}

	result, status := handleEdit(reqBody{
		Path:  stringPtr(path),
		Edits: &[]editReq{{OldText: "before", NewText: "after"}},
	})
	if status != 200 {
		t.Fatalf("edit status = %d: %#v", status, result)
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != "after\nkeep\n" {
		t.Fatalf("content = %q, want %q", got, "after\\nkeep\\n")
	}
}

func TestExecCarriesSessionScopedCommandIdentity(t *testing.T) {
	command := "echo command-id-test"
	commandID := "call_same-across-sessions"

	first, status := handleExec(reqBody{
		Command:          stringPtr(command),
		CommandId:        stringPtr(commandID),
		CommandSessionId: stringPtr("pi-session-1"),
	}, &config{}, context.Background())
	if status != 200 {
		t.Fatalf("first command status = %d, want 200: %+v", status, first)
	}
	if first.CommandId != commandID || first.CommandSessionId != "pi-session-1" {
		t.Fatalf("first identity = (%q, %q), want (%q, %q)", first.CommandId, first.CommandSessionId, commandID, "pi-session-1")
	}

	second, status := handleExec(reqBody{
		Command:          stringPtr(command),
		CommandId:        stringPtr(commandID),
		CommandSessionId: stringPtr("pi-session-2"),
	}, &config{}, context.Background())
	if status != 200 {
		t.Fatalf("second command status = %d, want 200: %+v", status, second)
	}
	if second.CommandId != commandID || second.CommandSessionId != "pi-session-2" {
		t.Fatalf("second identity = (%q, %q), want (%q, %q)", second.CommandId, second.CommandSessionId, commandID, "pi-session-2")
	}
	if first.CommandSessionId == second.CommandSessionId {
		t.Fatal("different command sessions must remain distinguishable")
	}
}

func TestBackgroundCommandCarriesIdentityThroughStatus(t *testing.T) {
	command := "echo background-command-id-test"
	commandID := "bg-call-1"
	commandSessionID := "pi-session-bg"

	started, status := handleBgStart(reqBody{
		Command:          stringPtr(command),
		CommandId:        stringPtr(commandID),
		CommandSessionId: stringPtr(commandSessionID),
	}, &config{}, nil)
	if status != 200 {
		t.Fatalf("start status = %d: %+v", status, started)
	}
	bgID, ok := started["bgId"].(string)
	if !ok || bgID == "" {
		t.Fatalf("start bgId = %#v", started["bgId"])
	}

	statusResult, status := handleBgStatus(reqBody{BgId: stringPtr(bgID)})
	if status != 200 {
		t.Fatalf("status status = %d: %+v", status, statusResult)
	}
	if statusResult["commandId"] != commandID || statusResult["commandSessionId"] != commandSessionID {
		t.Fatalf("status identity = (%#v, %#v), want (%q, %q)", statusResult["commandId"], statusResult["commandSessionId"], commandID, commandSessionID)
	}
}

// TestSessionCreateRejectsInvalidEnvKeys pins the env allowlist: session env
// keys are spliced into the wrapper script as `export k=v`, so a key holding
// shell metacharacters (`;`, backticks, `$()`, newlines) would be command
// injection in allowlist mode. Values are single-quoted and safe, but NUL
// bytes are rejected in both keys and values.
func TestSessionCreateRejectsInvalidEnvKeys(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("persistent sessions are not supported on Windows")
	}
	injected := reqBody{Env: &map[string]string{"PATH;p=`: touch /tmp/pwned": "x"}}
	res, status := handleSessionCreate(injected)
	if status != http.StatusBadRequest {
		t.Fatalf("injected env key status = %d, want 400: %#v", status, res)
	}
	if res["error"] != "invalid env key: PATH;p=`: touch /tmp/pwned" {
		t.Fatalf("injected env key error = %#v", res["error"])
	}

	res, status = handleSessionCreate(reqBody{Env: &map[string]string{"1STARTS_WITH_DIGIT": "x"}})
	if status != http.StatusBadRequest {
		t.Fatalf("digit-leading env key status = %d, want 400: %#v", status, res)
	}

	res, status = handleSessionCreate(reqBody{Env: &map[string]string{"OK_KEY": "a\x00b"}})
	if status != http.StatusBadRequest {
		t.Fatalf("NUL env value status = %d, want 400: %#v", status, res)
	}
	if res["error"] != "env key/value contains NUL byte" {
		t.Fatalf("NUL env value error = %#v", res["error"])
	}

	res, status = handleSessionCreate(reqBody{Env: &map[string]string{"GOOD_KEY": "fine value"}})
	if status != http.StatusOK {
		t.Fatalf("valid env key status = %d, want 200: %#v", status, res)
	}
	sessionID, _ := res["sessionId"].(string)
	if sessionID == "" {
		t.Fatalf("sessionId missing: %#v", res)
	}
	defaultRuntimeState.sessions.Delete(sessionID)
}

func TestWindowsSessionsSupportOpenModeAndBlockAllowlist(t *testing.T) {
	// Allowlist mode must reject Windows sessions (403) in both create and exec,
	// even when --allowlist-allow-shell is explicitly enabled.
	for _, tc := range []struct {
		name string
		cfg  *config
	}{
		{"argv-only", &config{allowlist: []string{"echo"}}},
		{"allow-shell", &config{allowlist: []string{"echo"}, allowlistAllowShell: true}},
	} {
		if createRes, createStatus := handleSessionCreateWithConfigForOS(tc.cfg, reqBody{}, "windows"); createStatus != http.StatusForbidden {
			t.Fatalf("windows allowlist (%s) /session/create status = %d, want 403: %#v", tc.name, createStatus, createRes)
		}
		if execRes, execStatus := handleSessionExecForOS(reqBody{}, tc.cfg, context.Background(), "windows"); execStatus != http.StatusForbidden {
			t.Fatalf("windows allowlist (%s) /session/exec status = %d, want 403: %+v", tc.name, execStatus, execRes)
		}
	}

	// Open mode must allow creating a Windows session and preserve cwd/env.
	cwd := t.TempDir()
	env := map[string]string{"FOO": "bar'baz"}
	createRes, createStatus := handleSessionCreateWithConfigForOS(nil, reqBody{Cwd: &cwd, Env: &env}, "windows")
	if createStatus != http.StatusOK {
		t.Fatalf("windows open /session/create status = %d, want 200: %#v", createStatus, createRes)
	}
	sid, _ := createRes["sessionId"].(string)
	if sid == "" {
		t.Fatalf("expected non-empty sessionId, got %#v", createRes)
	}
	t.Cleanup(func() {
		defaultRuntimeState.sessions.Delete(sid)
	})

	// Verify Windows PowerShell script clears $Error/$LASTEXITCODE, captures $?/$LASTEXITCODE/NativeCommandError, and emits single-% marker (not %%).
	script := buildWindowsSessionScript("Write-Output 'hi'", "deadbeef")
	if !strings.Contains(script, "$global:LASTEXITCODE = $null") || !strings.Contains(script, "$__hecatos_ok = $?") || !strings.Contains(script, "NativeCommandError") || !strings.Contains(script, "%__NODE_AGENT_META_deadbeef__%") || strings.Contains(script, "%%__NODE_AGENT_META_") {
		t.Fatalf("unexpected Windows session script:\n%s", script)
	}
	clean, gotCwd, rc, ok := parseMeta("hello world\r\n%__NODE_AGENT_META_deadbeef__%\r\ncwd=C:\\Users\\Test\r\nrc=7\r\n", "deadbeef")
	if !ok || clean != "hello world" || gotCwd != `C:\Users\Test` || rc != 7 {
		t.Fatalf("parseMeta CRLF failed: ok=%v clean=%q cwd=%q rc=%d", ok, clean, gotCwd, rc)
	}
}

func TestWriteLockKeyCaseFoldingByOS(t *testing.T) {
	if writeLockKeyForOS("darwin", "/tmp/Foo.txt") != writeLockKeyForOS("darwin", "/tmp/foo.txt") {
		t.Fatal("darwin writeLockKey must fold case")
	}
	if writeLockKeyForOS("windows", "/tmp/Foo.txt") != writeLockKeyForOS("windows", "/tmp/foo.txt") {
		t.Fatal("windows writeLockKey must fold case")
	}
	if writeLockKeyForOS("linux", "/tmp/Foo.txt") == writeLockKeyForOS("linux", "/tmp/foo.txt") {
		t.Fatal("linux writeLockKey must remain case-sensitive")
	}
}

func TestReadReturnsErrorOnNonEOFReadAtFailure(t *testing.T) {
	dir := t.TempDir()
	res, status := handleRead(reqBody{Path: stringPtr(dir)})
	if status == http.StatusOK {
		t.Fatalf("reading a directory returned 200 OK instead of an error: %#v", res)
	}
	if res["error"] == nil {
		t.Fatalf("expected error message when reading directory, got %#v", res)
	}

	emptyFile := filepath.Join(dir, "empty.txt")
	if err := os.WriteFile(emptyFile, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	emptyRes, emptyStatus := handleRead(reqBody{Path: stringPtr(emptyFile)})
	if emptyStatus != http.StatusOK || emptyRes["bytes"] != 0 || emptyRes["content"] != "" {
		t.Fatalf("reading empty file got %d %#v, want 200 empty content", emptyStatus, emptyRes)
	}
}

func TestMediaTicketRejectsEmptySecret(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "clip.mp4")
	if err := os.WriteFile(path, []byte("0123456789"), 0o600); err != nil {
		t.Fatal(err)
	}
	claims := mediaTicketClaims{
		Path:      path,
		Size:      10,
		ExpiresAt: time.Now().Add(time.Minute).Unix(),
	}
	if _, err := encodeMediaTicket("", claims); err == nil {
		t.Fatal("encodeMediaTicket accepted empty secret")
	}

	// Forge a ticket signed with an empty HMAC key and verify decodeMediaTicket fails closed.
	raw, err := json.Marshal(claims)
	if err != nil {
		t.Fatal(err)
	}
	encoded := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, nil)
	_, _ = mac.Write([]byte(encoded))
	forged := encoded + "." + base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	if _, err := decodeMediaTicket("", forged); err == nil {
		t.Fatal("decodeMediaTicket accepted empty secret")
	}

	if _, status := handleMediaTicket(reqBody{Path: stringPtr(path)}, &config{token: ""}); status != http.StatusInternalServerError {
		t.Fatalf("handleMediaTicket with empty secret got %d, want 500", status)
	}
	req := httptest.NewRequest(http.MethodGet, "/media?ticket="+forged, nil)
	rec := httptest.NewRecorder()
	handleMedia(rec, req, "")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("handleMedia with empty secret got %d, want 401", rec.Code)
	}
}

func TestMediaAdvertisedURLsRespectTLSEnabled(t *testing.T) {
	v4 := net.ParseIP("10.0.0.5")
	v6 := net.ParseIP("2001:db8::5")
	if got := mediaURLForIP(v4, 18789, false); got != "http://10.0.0.5:18789" {
		t.Fatalf("mediaURLForIP(v4, http) = %q", got)
	}
	if got := mediaURLForIP(v4, 18789, true); got != "https://10.0.0.5:18789" {
		t.Fatalf("mediaURLForIP(v4, https) = %q", got)
	}
	if got := mediaURLForIP(v6, 18789, false); got != "http://[2001:db8::5]:18789" {
		t.Fatalf("mediaURLForIP(v6, http) = %q", got)
	}
	if got := mediaURLForIP(v6, 18789, true); got != "https://[2001:db8::5]:18789" {
		t.Fatalf("mediaURLForIP(v6, https) = %q", got)
	}

	dir := t.TempDir()
	videoPath := filepath.Join(dir, "clip.mp4")
	if err := os.WriteFile(videoPath, []byte("0123456789"), 0o600); err != nil {
		t.Fatal(err)
	}

	httpCfg := &config{token: "tok", host: "10.0.0.5", port: 18789, tlsEnabled: false}
	tlsCfg := &config{token: "tok", host: "10.0.0.5", port: 18789, tlsEnabled: true}

	if got := mediaAdvertisedAddresses(httpCfg); !slices.Equal(got, []string{"http://10.0.0.5:18789"}) {
		t.Fatalf("http mediaAdvertisedAddresses = %v, want [http://10.0.0.5:18789]", got)
	}
	if got := mediaAdvertisedAddresses(tlsCfg); !slices.Equal(got, []string{"https://10.0.0.5:18789"}) {
		t.Fatalf("tls mediaAdvertisedAddresses = %v, want [https://10.0.0.5:18789]", got)
	}

	// Verify /health and /media/ticket propagate the advertised scheme.
	httpHealth := handleHealth(httpCfg, time.Now())
	if addrs, ok := httpHealth["addresses"].([]string); !ok || !slices.Equal(addrs, []string{"http://10.0.0.5:18789"}) {
		t.Fatalf("http /health addresses = %#v", httpHealth["addresses"])
	}
	tlsHealth := handleHealth(tlsCfg, time.Now())
	if addrs, ok := tlsHealth["addresses"].([]string); !ok || !slices.Equal(addrs, []string{"https://10.0.0.5:18789"}) {
		t.Fatalf("tls /health addresses = %#v", tlsHealth["addresses"])
	}

	httpTicket, status := handleMediaTicket(reqBody{Path: &videoPath}, httpCfg)
	if status != http.StatusOK {
		t.Fatalf("http /media/ticket got %d %#v", status, httpTicket)
	}
	if addrs, ok := httpTicket["addresses"].([]string); !ok || !slices.Equal(addrs, []string{"http://10.0.0.5:18789"}) {
		t.Fatalf("http /media/ticket addresses = %#v", httpTicket["addresses"])
	}
	tlsTicket, status := handleMediaTicket(reqBody{Path: &videoPath}, tlsCfg)
	if status != http.StatusOK {
		t.Fatalf("tls /media/ticket got %d %#v", status, tlsTicket)
	}
	if addrs, ok := tlsTicket["addresses"].([]string); !ok || !slices.Equal(addrs, []string{"https://10.0.0.5:18789"}) {
		t.Fatalf("tls /media/ticket addresses = %#v", tlsTicket["addresses"])
	}
}

func TestBuildDefaultUnixPath(t *testing.T) {
	// Empty PATH must NEVER produce a leading ':' (CWD injection) and appends ~/.local/bin in open mode.
	gotEmpty := buildDefaultUnixPath("", "/Users/alice", true)
	if strings.HasPrefix(gotEmpty, ":") || gotEmpty != "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/Users/alice/.local/bin" {
		t.Fatalf("empty open PATH = %q", gotEmpty)
	}

	// Allowlist mode (includeUserLocalBin=false) must NOT add user-writable ~/.local/bin.
	gotAllow := buildDefaultUnixPath("/usr/bin/:/bin", "/Users/alice", false)
	if strings.Contains(gotAllow, ".local/bin") {
		t.Fatalf("allowlist PATH must omit ~/.local/bin: %q", gotAllow)
	}
	// Trailing slash deduplication: /usr/bin/ deduplicates /usr/bin.
	if strings.Count(gotAllow, "/usr/bin") != 1 {
		t.Fatalf("expected deduplicated /usr/bin, got %q", gotAllow)
	}

	// Malformed home (relative, colon, or NUL) must not inject relative segments into PATH.
	for _, badHome := range []string{"relative/home", "/Users/a:b", "/Users/a\x00b"} {
		got := buildDefaultUnixPath("/usr/bin", badHome, true)
		if strings.Contains(got, ".local/bin") {
			t.Fatalf("bad home %q must not append .local/bin: %q", badHome, got)
		}
	}
}

func TestApplyUnixDefaultUTF8Locale(t *testing.T) {
	hasDarwinCUTF8 := func(p string) bool { return p == "/usr/share/locale/C.UTF-8" || p == "/usr/share/locale/UTF-8" }
	hasDarwinLegacyUTF8 := func(p string) bool { return p == "/usr/share/locale/UTF-8" }
	hasLinuxCUTF8 := func(p string) bool { return p == "/usr/lib/locale/C.utf8" }
	hasNone := func(string) bool { return false }

	base := []string{"PATH=/usr/bin:/bin", "HOME=/Users/alice"}

	// Darwin with C.UTF-8 -> LANG=C.UTF-8
	got := applyUnixDefaultUTF8Locale(base, nil, "darwin", hasDarwinCUTF8)
	if !slices.Contains(got, "LANG=C.UTF-8") {
		t.Fatalf("darwin C.UTF-8 fallback = %v", got)
	}
	// Darwin <=14 without C.UTF-8 -> LC_CTYPE=UTF-8
	got = applyUnixDefaultUTF8Locale(base, nil, "darwin", hasDarwinLegacyUTF8)
	if !slices.Contains(got, "LC_CTYPE=UTF-8") {
		t.Fatalf("darwin legacy UTF-8 fallback = %v", got)
	}
	// Linux with C.utf8 -> LANG=C.UTF-8; minimal container without C.utf8 -> unchanged
	got = applyUnixDefaultUTF8Locale(base, nil, "linux", hasLinuxCUTF8)
	if !slices.Contains(got, "LANG=C.UTF-8") {
		t.Fatalf("linux C.utf8 fallback = %v", got)
	}
	got = applyUnixDefaultUTF8Locale(base, nil, "linux", hasNone)
	if !slices.Equal(got, base) {
		t.Fatalf("minimal linux without locale must stay unchanged, got %v", got)
	}
	// Windows -> unchanged
	got = applyUnixDefaultUTF8Locale(base, nil, "windows", hasDarwinCUTF8)
	if !slices.Equal(got, base) {
		t.Fatalf("windows must stay unchanged, got %v", got)
	}
	// Inherited non-empty LANG/LC_CTYPE/LC_ALL -> preserved
	withLang := append(slices.Clone(base), "LANG=ja_JP.UTF-8")
	got = applyUnixDefaultUTF8Locale(withLang, nil, "darwin", hasDarwinCUTF8)
	if !slices.Equal(got, withLang) {
		t.Fatalf("inherited LANG must be preserved, got %v", got)
	}
	// Explicit caller LANG="" override -> MUST NOT re-inject default locale!
	cleared := append(slices.Clone(withLang), "LANG=")
	got = applyUnixDefaultUTF8Locale(cleared, map[string]string{"LANG": ""}, "darwin", hasDarwinCUTF8)
	if !slices.Equal(got, cleared) {
		t.Fatalf("explicit caller LANG=\"\" must not be overridden, got %v", got)
	}
}

func TestEmbeddedBaseVersionAndBuildMetadata(t *testing.T) {
	// Match sign-update.mjs & build-all.sh/deploy.sh: strip at most one optional \r?\n,
	// rejecting extra blank lines, bare CR, surrounding spaces, or prerelease/build suffixes.
	base := embeddedBaseVersion
	if trimmedLF, hadLF := strings.CutSuffix(base, "\n"); hadLF {
		base = strings.TrimSuffix(trimmedLF, "\r")
	}
	if base == "" {
		t.Fatal("embedded VERSION file must not be empty")
	}
	if strings.ContainsAny(base, "-+\r\n \t") {
		t.Fatalf("embedded VERSION %q must be a strict single-line X.Y.Z base triplet", embeddedBaseVersion)
	}
	if _, err := parseSemverTriplet(base); err != nil {
		t.Fatalf("embedded VERSION %q is not valid semver: %v", base, err)
	}
	if version != base {
		t.Fatalf("default package version = %q, want embedded VERSION %q", version, base)
	}

	// 1. Empty ldVersion falls back to trimmed embedded VERSION (LF and CRLF).
	v, seq := resolveBuildMetadata("0.5.1\r\n", "", "0", "")
	if v != "0.5.1" || seq != "0" {
		t.Fatalf("empty ldVersion fallback = (%q, %q), want (0.5.1, 0)", v, seq)
	}

	// 2. Explicit ldVersion wins over embedded VERSION.
	v, seq = resolveBuildMetadata("0.5.1\n", "0.5.1-abc1234", "42", "")
	if v != "0.5.1-abc1234" || seq != "42" {
		t.Fatalf("explicit ldVersion = (%q, %q), want (0.5.1-abc1234, 42)", v, seq)
	}

	// 3. Valid buildStamp overrides ldVersion/ldBuildSeq.
	v, seq = resolveBuildMetadata("0.5.1\n", "0.4.0", "1", "hecatos-build-meta|0.6.0-rel|99|end")
	if v != "0.6.0-rel" || seq != "99" {
		t.Fatalf("buildStamp override = (%q, %q), want (0.6.0-rel, 99)", v, seq)
	}

	// 4. Whitespace ldVersion and empty embeddedBase MUST fail closed (never silently fall back to hardcoded string).
	v, _ = resolveBuildMetadata("0.5.1\n", "   ", "0", "")
	if v != "   " {
		t.Fatalf("whitespace ldVersion was silently masked to %q", v)
	}
	v, _ = resolveBuildMetadata("   \n", "", "0", "")
	if v != "" {
		t.Fatalf("empty embeddedBase was silently masked to %q", v)
	}

	// 5. handleHealth exposes integer buildSeq (0 on dev builds, positive int when injected).
	h := handleHealth(&config{}, time.Now())
	if gotSeq, ok := h["buildSeq"].(int64); !ok || gotSeq != 0 {
		t.Fatalf("default handleHealth buildSeq = %#v, want int64(0)", h["buildSeq"])
	}
	origSeq := buildSeq
	buildSeq = "1765950000"
	defer func() { buildSeq = origSeq }()
	h2 := handleHealth(&config{}, time.Now())
	if gotSeq, ok := h2["buildSeq"].(int64); !ok || gotSeq != 1765950000 {
		t.Fatalf("injected handleHealth buildSeq = %#v, want int64(1765950000)", h2["buildSeq"])
	}
}
