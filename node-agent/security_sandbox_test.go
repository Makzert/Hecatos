package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

func postMapJSON(t *testing.T, srv *httptest.Server, token, path string, body any) (int, map[string]any) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest(http.MethodPost, srv.URL+path, bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatalf("unmarshal %s (%d): %v body=%q", path, resp.StatusCode, err, string(data))
	}
	return resp.StatusCode, out
}

func TestCheckAuthEmptyAndConstantTime(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/health", nil)
	req.Header.Set("Authorization", "Bearer ")
	if checkAuth(req, "") {
		t.Fatal("checkAuth must reject empty configured token")
	}
	req.Header.Set("Authorization", "")
	if checkAuth(req, "") {
		t.Fatal("checkAuth must reject empty token with empty header")
	}
	req.Header.Set("Authorization", "Bearer secret-123")
	if !checkAuth(req, "secret-123") {
		t.Fatal("checkAuth rejected valid token")
	}
	req.Header.Set("Authorization", "Bearer short")
	if checkAuth(req, "secret-123") {
		t.Fatal("checkAuth accepted mismatched length token")
	}
	req.Header.Set("Authorization", "Bearer secret-124")
	if checkAuth(req, "secret-123") {
		t.Fatal("checkAuth accepted wrong token")
	}
}

func TestAllowlistShellHardening(t *testing.T) {
	allow := []string{"echo", "git status"}

	// Allowed commands
	for _, cmd := range []string{
		"echo hello",
		`echo "hello world"`,
		`echo "don't"`,
		"git status",
		"git status --short",
		"git   status -s",
	} {
		if !allowedForOS(cmd, allow, "linux") {
			t.Fatalf("linux allowlist unexpectedly rejected %q", cmd)
		}
		if !allowedForOS(cmd, allow, "windows") {
			t.Fatalf("windows allowlist unexpectedly rejected %q", cmd)
		}
	}

	// Prefix injection and metacharacter attacks rejected on ALL platforms
	commonAttacks := []string{
		"echo hi; id",
		`echo "hi; id"`,
		"echo hi && id",
		"echo hi | id",
		"echo `id`",
		"echo $(id)",
		"echo $HOME",
		"echo hi > /tmp/x",
		"echo hi < /etc/passwd",
		"echo hi\nid",
		"echo hi\rid",
		"echo hi\x00id",
		"echox hi",
		"git statusx",
		`echo "unclosed`,
		`echo "a\" & calc`,
		"",
		"   ",
	}
	for _, cmd := range commonAttacks {
		if allowedForOS(cmd, allow, "linux") {
			t.Fatalf("linux allowlist allowed attack %q", cmd)
		}
		if allowedForOS(cmd, allow, "windows") {
			t.Fatalf("windows allowlist allowed attack %q", cmd)
		}
	}

	// Unix backslash, unclosed single-quote, and shell expansion/glob/comment metacharacter rejection
	for _, cmd := range []string{
		`echo foo\nbar`,
		`echo "foo\"`,
		`echo a\ b`,
		`echo 'unclosed`,
		`echo {a,b}`,
		`echo *.txt`,
		`echo a?b`,
		`echo [a]`,
		`echo ~root`,
		`echo hi # comment`,
	} {
		if allowedForOS(cmd, allow, "linux") {
			t.Fatalf("unix allowlist allowed %q", cmd)
		}
	}

	// Windows-specific metacharacters rejected; Windows paths with backslashes allowed
	for _, cmd := range []string{
		"echo %PATH%",
		"echo ^hi",
		"echo !VAR!",
		"echo {a,b}",
	} {
		if allowedForOS(cmd, allow, "windows") {
			t.Fatalf("windows allowlist allowed %q", cmd)
		}
	}
	if !allowedForOS(`C:\Tools\app.exe --flag`, []string{`C:\Tools\app.exe`}, "windows") {
		t.Fatal("windows allowlist rejected valid backslash path")
	}

	// Empty non-nil allowlist is fail-closed
	if allowedForOS("echo hi", []string{}, "linux") {
		t.Fatal("empty allowlist must fail closed")
	}
}

func TestAllowlistBlocksPowerShellAndDangerousEnvAcrossEndpoints(t *testing.T) {
	cfg := &config{
		token:               "tok",
		allowlist:           []string{"echo", "/bin/echo"},
		allowlistAllowShell: true,
	}
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	// 1. shellProfile powershell / pwsh rejected with 403 across /exec, /bg/start, /session/exec
	for _, profile := range []string{"powershell", "pwsh", "PowerShell"} {
		code, res := postMapJSON(t, srv, "tok", "/exec", map[string]any{
			"command":      "echo ok",
			"shellProfile": profile,
		})
		if code != http.StatusForbidden {
			t.Fatalf("/exec shellProfile=%s got %d, want 403: %#v", profile, code, res)
		}
		code, res = postMapJSON(t, srv, "tok", "/bg/start", map[string]any{
			"command":      "echo ok",
			"shellProfile": profile,
		})
		if code != http.StatusForbidden {
			t.Fatalf("/bg/start shellProfile=%s got %d, want 403: %#v", profile, code, res)
		}
	}

	// 2. Fail-closed env overrides in --allowlist mode without --allow-env:
	//    BOTH dangerous vars (SHELLOPTS, PS4, GIT_SSH, LD_PRELOAD, ...) AND
	//    ordinary vars (FOO, SAFE_VAR) MUST be rejected with 403 across /exec
	//    (shell & argv), /bg/start, and /session/create.
	blockedKeys := []string{
		"PATH", "path", "LD_PRELOAD", "ld_library_path", "LD_AUDIT", "ld_audit",
		"DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH",
		"DYLD_FALLBACK_LIBRARY_PATH", "DYLD_FRAMEWORK_PATH",
		"BASH_ENV", "ENV", "IFS", "COMSPEC", "PATHEXT",
		"SHELLOPTS", "PS4", "BASH_XTRACEFD",
		"PROMPT_COMMAND", "NODE_OPTIONS", "NODE_PATH", "PYTHONPATH",
		"PYTHONSTARTUP", "PYTHONHOME", "PYTHONUSERBASE", "RUBYOPT", "rubyopt", "RUBYLIB",
		"PERL5OPT", "PERL5LIB", "PERL5DB", "JAVA_TOOL_OPTIONS",
		"JDK_JAVA_OPTIONS", "_JAVA_OPTIONS",
		"GOFLAGS", "MAKEFLAGS", "RUSTC_WRAPPER", "SSH_ASKPASS",
		"GIT_SSH", "GIT_SSH_COMMAND", "git_ssh_command", "GIT_EXEC_PATH",
		"GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS", "GIT_EXTERNAL_DIFF", "GIT_ASKPASS",
		"OPENSSL_CONF", "FOO", "SAFE_VAR",
	}
	for _, k := range blockedKeys {
		code, res := postMapJSON(t, srv, "tok", "/exec", map[string]any{
			"command": "echo ok",
			"env":     map[string]string{k: "/evil"},
		})
		if code != http.StatusForbidden {
			t.Fatalf("/exec env %s got %d, want 403: %#v", k, code, res)
		}
		code, res = postMapJSON(t, srv, "tok", "/exec", map[string]any{
			"program": "/bin/echo",
			"args":    []string{"ok"},
			"env":     map[string]string{k: "/evil"},
		})
		if code != http.StatusForbidden {
			t.Fatalf("/exec argv env %s got %d, want 403: %#v", k, code, res)
		}
		code, res = postMapJSON(t, srv, "tok", "/bg/start", map[string]any{
			"command": "echo ok",
			"env":     map[string]string{k: "/evil"},
		})
		if code != http.StatusForbidden {
			t.Fatalf("/bg/start env %s got %d, want 403: %#v", k, code, res)
		}
		if runtime.GOOS != "windows" {
			code, res = postMapJSON(t, srv, "tok", "/session/create", map[string]any{
				"env": map[string]string{k: "/evil"},
			})
			if code != http.StatusForbidden {
				t.Fatalf("/session/create env %s got %d, want 403: %#v", k, code, res)
			}
		}
	}

	// Explicit SHELLOPTS + PS4 combo attack must be blocked in allowlist mode.
	code, res := postMapJSON(t, srv, "tok", "/exec", map[string]any{
		"command": "echo ok",
		"env": map[string]string{
			"SHELLOPTS": "xtrace",
			"PS4":       "$(touch /tmp/hecatos-pwn-should-not-run)",
		},
	})
	if code != http.StatusForbidden {
		t.Fatalf("/exec SHELLOPTS+PS4 got %d, want 403: %#v", code, res)
	}

	if runtime.GOOS != "windows" {
		// /session/create with no env succeeds in allowlist mode, and /session/exec still rejects powershell/injection
		code, sess := postMapJSON(t, srv, "tok", "/session/create", map[string]any{})
		if code != http.StatusOK {
			t.Fatalf("/session/create without env got %d: %#v", code, sess)
		}
		sessID := sess["sessionId"].(string)
		t.Cleanup(func() {
			_, _ = handleSessionClose(reqBody{SessionId: &sessID})
		})
		code, res := postMapJSON(t, srv, "tok", "/session/exec", map[string]any{
			"sessionId":    sessID,
			"command":      "echo hi",
			"shellProfile": "pwsh",
		})
		if code != http.StatusForbidden {
			t.Fatalf("/session/exec pwsh got %d, want 403: %#v", code, res)
		}
		code, res = postMapJSON(t, srv, "tok", "/session/exec", map[string]any{
			"sessionId": sessID,
			"command":   "echo hi; id",
		})
		if code != http.StatusForbidden {
			t.Fatalf("/session/exec injection got %d, want 403: %#v", code, res)
		}
	}
}

func TestEnvKeyValidationAndAllowEnvWhitelist(t *testing.T) {
	// 1. BASH_FUNC_*%% and malformed env keys MUST be rejected in ALL modes (open AND allowlist).
	openSrv := httptest.NewServer(handler(&config{token: "tok"}, time.Now()))
	defer openSrv.Close()
	allowSrv := httptest.NewServer(handler(&config{
		token:               "tok",
		allowlist:           []string{"echo", "/bin/echo"},
		allowlistAllowShell: true,
		allowEnv:            map[string]bool{"FOO": true},
	}, time.Now()))
	defer allowSrv.Close()
	allowArgvSrv := httptest.NewServer(handler(&config{
		token:     "tok",
		allowlist: []string{"echo", "/bin/echo"},
		allowEnv:  map[string]bool{"FOO": true},
	}, time.Now()))
	defer allowArgvSrv.Close()

	badEnv := map[string]string{"BASH_FUNC_echo%%": "() { id; }"}
	for _, tc := range []struct {
		name string
		srv  *httptest.Server
	}{
		{"open", openSrv},
		{"allowlist", allowSrv},
	} {
		code, res := postMapJSON(t, tc.srv, "tok", "/exec", map[string]any{
			"command": "echo ok",
			"env":     badEnv,
		})
		if code != http.StatusBadRequest {
			t.Fatalf("%s /exec shell BASH_FUNC got %d, want 400: %#v", tc.name, code, res)
		}
		code, res = postMapJSON(t, tc.srv, "tok", "/exec", map[string]any{
			"program": "/bin/echo",
			"args":    []string{"ok"},
			"env":     badEnv,
		})
		if code != http.StatusBadRequest {
			t.Fatalf("%s /exec argv BASH_FUNC got %d, want 400: %#v", tc.name, code, res)
		}
		code, res = postMapJSON(t, tc.srv, "tok", "/bg/start", map[string]any{
			"command": "echo ok",
			"env":     badEnv,
		})
		if code != http.StatusBadRequest {
			t.Fatalf("%s /bg/start BASH_FUNC got %d, want 400: %#v", tc.name, code, res)
		}
		if runtime.GOOS != "windows" {
			code, res = postMapJSON(t, tc.srv, "tok", "/session/create", map[string]any{
				"env": badEnv,
			})
			if code != http.StatusBadRequest {
				t.Fatalf("%s /session/create BASH_FUNC got %d, want 400: %#v", tc.name, code, res)
			}
		}
	}

	// 2. In --allowlist mode WITH --allow-env FOO: FOO is allowed across all endpoints,
	//    while BAR and SHELLOPTS are rejected with 403.
	code, res := postMapJSON(t, allowSrv, "tok", "/exec", map[string]any{
		"command": "echo ok",
		"env":     map[string]string{"FOO": "bar"},
	})
	if code != http.StatusOK {
		t.Fatalf("/exec allow-env FOO got %d, want 200: %#v", code, res)
	}
	if runtime.GOOS != "windows" {
		code, res = postMapJSON(t, allowSrv, "tok", "/exec", map[string]any{
			"program": "/bin/echo",
			"args":    []string{"ok"},
			"env":     map[string]string{"FOO": "bar"},
		})
		if code != http.StatusOK {
			t.Fatalf("/exec argv allow-env FOO got %d, want 200: %#v", code, res)
		}
	}
	code, res = postMapJSON(t, allowSrv, "tok", "/bg/start", map[string]any{
		"command": "echo ok",
		"env":     map[string]string{"FOO": "bar"},
	})
	if code != http.StatusOK {
		t.Fatalf("/bg/start allow-env FOO got %d, want 200: %#v", code, res)
	}
	if runtime.GOOS != "windows" {
		code, sess := postMapJSON(t, allowSrv, "tok", "/session/create", map[string]any{
			"env": map[string]string{"FOO": "bar"},
		})
		if code != http.StatusOK {
			t.Fatalf("/session/create allow-env FOO got %d, want 200: %#v", code, sess)
		}
		sid := sess["sessionId"].(string)
		t.Cleanup(func() { _, _ = handleSessionClose(reqBody{SessionId: &sid}) })
	}

	for _, denied := range []map[string]string{
		{"BAR": "baz"},
		{"SHELLOPTS": "xtrace"},
		{"FOO": "bar", "BAR": "baz"},
	} {
		code, res = postMapJSON(t, allowSrv, "tok", "/exec", map[string]any{
			"command": "echo ok",
			"env":     denied,
		})
		if code != http.StatusForbidden {
			t.Fatalf("/exec denied env %v got %d, want 403: %#v", denied, code, res)
		}
		if runtime.GOOS != "windows" {
			code, res = postMapJSON(t, allowSrv, "tok", "/session/create", map[string]any{
				"env": denied,
			})
			if code != http.StatusForbidden {
				t.Fatalf("/session/create denied env %v got %d, want 403: %#v", denied, code, res)
			}
		}
	}

	// 2b. Default --allowlist (allowlistAllowShell: false) argv path assertions:
	//     BASH_FUNC -> 400, allowed FOO -> 200, unwhitelisted BAR / dangerous SHELLOPTS -> 403.
	code, res = postMapJSON(t, allowArgvSrv, "tok", "/exec", map[string]any{
		"program": "/bin/echo",
		"args":    []string{"ok"},
		"env":     badEnv,
	})
	if code != http.StatusBadRequest {
		t.Fatalf("argv-only /exec BASH_FUNC got %d, want 400: %#v", code, res)
	}
	code, res = postMapJSON(t, allowArgvSrv, "tok", "/bg/start", map[string]any{
		"program": "/bin/echo",
		"args":    []string{"ok"},
		"env":     badEnv,
	})
	if code != http.StatusBadRequest {
		t.Fatalf("argv-only /bg/start BASH_FUNC got %d, want 400: %#v", code, res)
	}
	if runtime.GOOS != "windows" {
		code, res = postMapJSON(t, allowArgvSrv, "tok", "/exec", map[string]any{
			"program": "/bin/echo",
			"args":    []string{"ok"},
			"env":     map[string]string{"FOO": "bar"},
		})
		if code != http.StatusOK {
			t.Fatalf("argv-only /exec allow-env FOO got %d, want 200: %#v", code, res)
		}
		code, res = postMapJSON(t, allowArgvSrv, "tok", "/bg/start", map[string]any{
			"program": "/bin/echo",
			"args":    []string{"ok"},
			"env":     map[string]string{"FOO": "bar"},
		})
		if code != http.StatusOK {
			t.Fatalf("argv-only /bg/start allow-env FOO got %d, want 200: %#v", code, res)
		}
	}
	for _, denied := range []map[string]string{
		{"BAR": "baz"},
		{"SHELLOPTS": "xtrace"},
		{"FOO": "bar", "BAR": "baz"},
	} {
		code, res = postMapJSON(t, allowArgvSrv, "tok", "/exec", map[string]any{
			"program": "/bin/echo",
			"args":    []string{"ok"},
			"env":     denied,
		})
		if code != http.StatusForbidden {
			t.Fatalf("argv-only /exec denied env %v got %d, want 403: %#v", denied, code, res)
		}
		code, res = postMapJSON(t, allowArgvSrv, "tok", "/bg/start", map[string]any{
			"program": "/bin/echo",
			"args":    []string{"ok"},
			"env":     denied,
		})
		if code != http.StatusForbidden {
			t.Fatalf("argv-only /bg/start denied env %v got %d, want 403: %#v", denied, code, res)
		}
	}

	// 3. Defense-in-depth: even if someone injects a blocked key into cfg.allowEnv directly,
	//    validateAllowlistEnv STILL rejects it, and parseAllowEnv refuses dangerous/invalid keys.
	badCfg := &config{allowlist: []string{"echo"}, allowEnv: map[string]bool{"SHELLOPTS": true, "FOO": true}}
	if key, blocked := validateAllowlistEnvForOS(badCfg, map[string]string{"SHELLOPTS": "xtrace"}, "linux"); !blocked || key != "SHELLOPTS" {
		t.Fatalf("expected SHELLOPTS blocked even when present in allowEnv, got blocked=%v key=%q", blocked, key)
	}
	if _, blocked := validateAllowlistEnvForOS(badCfg, map[string]string{"foo": "1"}, "windows"); blocked {
		t.Fatalf("expected case-insensitive FOO match on windows")
	}
	if _, blocked := validateAllowlistEnvForOS(badCfg, map[string]string{"foo": "1"}, "linux"); !blocked {
		t.Fatalf("expected case-sensitive FOO check on linux to reject foo")
	}

	if parsed, err := parseAllowEnv("FOO, BAR_2 "); err != nil || !parsed["FOO"] || !parsed["BAR_2"] || len(parsed) != 2 {
		t.Fatalf("parseAllowEnv valid list failed: parsed=%v err=%v", parsed, err)
	}
	for _, invalid := range []string{"BASH_FUNC_echo%%", "1BAD", "SHELLOPTS", "ld_preload", "GIT_SSH"} {
		if _, err := parseAllowEnv(invalid); err == nil {
			t.Fatalf("parseAllowEnv(%q) unexpectedly succeeded", invalid)
		}
	}
}

func TestIsWithinRootBoundaryCases(t *testing.T) {
	if !isWithinRoot("/home/user", "/home/user") {
		t.Fatal("exact root must match")
	}
	if !isWithinRoot("/home/user", "/home/user/sub/file.txt") {
		t.Fatal("child path must match")
	}
	if !isWithinRoot("/home/user", "/home/user/..foo") {
		t.Fatal("file named ..foo inside root must match")
	}
	if isWithinRoot("/home/user", "/home/user2") {
		t.Fatal("sibling prefix /home/user2 must NOT match /home/user")
	}
	if isWithinRoot("/home/user", "/home") {
		t.Fatal("parent directory must NOT match")
	}
}

func TestPathSandboxAllEndpointsAndTOCTOU(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation tests require POSIX symlinks")
	}
	outerDir := t.TempDir()
	rootDir := filepath.Join(outerDir, "sandbox")
	if err := os.MkdirAll(rootDir, 0o755); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(outerDir, "secret.txt")
	if err := os.WriteFile(outsideFile, []byte("top-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	outsideVideo := filepath.Join(outerDir, "secret.mp4")
	if err := os.WriteFile(outsideVideo, []byte("0123456789"), 0o600); err != nil {
		t.Fatal(err)
	}
	insideFile := filepath.Join(rootDir, "ok.txt")
	if err := os.WriteFile(insideFile, []byte("hello inside"), 0o600); err != nil {
		t.Fatal(err)
	}
	escapeLink := filepath.Join(rootDir, "escape.txt")
	if err := os.Symlink(outsideFile, escapeLink); err != nil {
		t.Fatal(err)
	}
	danglingLink := filepath.Join(rootDir, "dangling.txt")
	if err := os.Symlink(filepath.Join(outerDir, "nonexistent-outside.txt"), danglingLink); err != nil {
		t.Fatal(err)
	}
	escapeDirLink := filepath.Join(rootDir, "escapedir")
	if err := os.Symlink(outerDir, escapeDirLink); err != nil {
		t.Fatal(err)
	}

	roots, err := normalizeRoots([]string{rootDir})
	if err != nil {
		t.Fatal(err)
	}
	cfg := &config{token: "tok", roots: roots}
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	// 1. /read, /write, /edit block outside paths, symlink escapes, and dangling symlinks pointing outside
	for _, p := range []string{outsideFile, escapeLink, danglingLink, filepath.Join(escapeDirLink, "new.txt")} {
		code, res := postMapJSON(t, srv, "tok", "/read", map[string]any{"path": p})
		if code != http.StatusForbidden {
			t.Fatalf("/read %s got %d, want 403: %#v", p, code, res)
		}
		code, res = postMapJSON(t, srv, "tok", "/write", map[string]any{"path": p, "content": "x"})
		if code != http.StatusForbidden {
			t.Fatalf("/write %s got %d, want 403: %#v", p, code, res)
		}
		code, res = postMapJSON(t, srv, "tok", "/edit", map[string]any{
			"path":  p,
			"edits": []map[string]string{{"oldText": "a", "newText": "b"}},
		})
		if code != http.StatusForbidden {
			t.Fatalf("/edit %s got %d, want 403: %#v", p, code, res)
		}
	}

	// 2. /list blocks outside path AND omitted path ("." defaults to daemon cwd which is outside rootDir)
	code, res := postMapJSON(t, srv, "tok", "/list", map[string]any{})
	if code != http.StatusForbidden {
		t.Fatalf("/list omitted path got %d, want 403: %#v", code, res)
	}
	code, res = postMapJSON(t, srv, "tok", "/list", map[string]any{"path": rootDir})
	if code != http.StatusOK {
		t.Fatalf("/list rootDir got %d: %#v", code, res)
	}

	// 3. /fs/stat allows dangling symlink inside root (followLeaf=false), blocks parent symlink escape
	code, res = postMapJSON(t, srv, "tok", "/fs/stat", map[string]any{"path": danglingLink})
	if code != http.StatusOK || res["type"] != "symlink" {
		t.Fatalf("/fs/stat danglingLink got %d %#v, want 200 symlink", code, res)
	}
	code, res = postMapJSON(t, srv, "tok", "/fs/stat", map[string]any{"path": filepath.Join(escapeDirLink, "secret.txt")})
	if code != http.StatusForbidden {
		t.Fatalf("/fs/stat via escapeDirLink got %d, want 403: %#v", code, res)
	}

	// 4. /fs/rm allows removing a dangling symlink inside root, blocks outside root
	danglingRm := filepath.Join(rootDir, "dangling-rm")
	if err := os.Symlink(filepath.Join(outerDir, "nope"), danglingRm); err != nil {
		t.Fatal(err)
	}
	code, res = postMapJSON(t, srv, "tok", "/fs/rm", map[string]any{"path": danglingRm})
	if code != http.StatusOK {
		t.Fatalf("/fs/rm dangling symlink inside root got %d: %#v", code, res)
	}
	code, res = postMapJSON(t, srv, "tok", "/fs/rm", map[string]any{"path": outsideFile})
	if code != http.StatusForbidden {
		t.Fatalf("/fs/rm outsideFile got %d, want 403: %#v", code, res)
	}

	// 5. /media/ticket blocks outside, AND /media re-validates claims.Path (TOCTOU protection)
	code, res = postMapJSON(t, srv, "tok", "/media/ticket", map[string]any{"path": outsideVideo})
	if code != http.StatusForbidden {
		t.Fatalf("/media/ticket outsideVideo got %d, want 403: %#v", code, res)
	}
	insideVideo := filepath.Join(rootDir, "clip.mp4")
	if err := os.WriteFile(insideVideo, []byte("0123456789"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, ticketRes := postMapJSON(t, srv, "tok", "/media/ticket", map[string]any{"path": insideVideo})
	if code != http.StatusOK {
		t.Fatalf("/media/ticket insideVideo got %d: %#v", code, ticketRes)
	}
	ticket := ticketRes["ticket"].(string)
	// TOCTOU swap: replace insideVideo with symlink pointing to outsideVideo
	if err := os.Remove(insideVideo); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideVideo, insideVideo); err != nil {
		t.Fatal(err)
	}
	mediaResp, err := http.Get(srv.URL + "/media?ticket=" + ticket)
	if err != nil {
		t.Fatal(err)
	}
	_ = mediaResp.Body.Close()
	if mediaResp.StatusCode != http.StatusForbidden {
		t.Fatalf("/media TOCTOU symlink swap got %d, want 403", mediaResp.StatusCode)
	}

	// 6. /transfer/download/start blocks outside and symlink escape
	code, res = postMapJSON(t, srv, "tok", "/transfer/download/start", map[string]any{"path": escapeLink})
	if code != http.StatusForbidden {
		t.Fatalf("/transfer/download/start escapeLink got %d, want 403: %#v", code, res)
	}

	// 7. /transfer/upload/start + /transfer/upload/commit TOCTOU re-validation
	code, res = postMapJSON(t, srv, "tok", "/transfer/upload/start", map[string]any{"path": outsideFile, "totalBytes": 4})
	if code != http.StatusForbidden {
		t.Fatalf("/transfer/upload/start outside got %d, want 403: %#v", code, res)
	}
	toctouUploadTarget := filepath.Join(rootDir, "upload-toctou.txt")
	code, upStart := postMapJSON(t, srv, "tok", "/transfer/upload/start", map[string]any{"path": toctouUploadTarget, "totalBytes": 4})
	if code != http.StatusOK {
		t.Fatalf("/transfer/upload/start inside got %d: %#v", code, upStart)
	}
	upID := upStart["uploadId"].(string)
	code, res = postMapJSON(t, srv, "tok", "/transfer/upload/part", map[string]any{
		"uploadId": upID,
		"offset":   0,
		"data":     base64.StdEncoding.EncodeToString([]byte("test")),
	})
	if code != http.StatusOK {
		t.Fatalf("/transfer/upload/part got %d: %#v", code, res)
	}
	// Replace upload target with a symlink pointing outside before commit
	if err := os.Symlink(outsideFile, toctouUploadTarget); err != nil {
		t.Fatal(err)
	}
	code, res = postMapJSON(t, srv, "tok", "/transfer/upload/commit", map[string]any{"uploadId": upID})
	if code != http.StatusForbidden {
		t.Fatalf("/transfer/upload/commit TOCTOU symlink got %d, want 403: %#v", code, res)
	}

	// 8. /update blocks outside root
	code, res = postMapJSON(t, srv, "tok", "/update", map[string]any{
		"path":   outsideFile,
		"sha256": strings.Repeat("a", 64),
	})
	if code != http.StatusForbidden {
		t.Fatalf("/update outside root got %d, want 403: %#v", code, res)
	}

	// 9. /exec & /bg/start default omitted cwd to cfg.roots[0] and reject outside cwd
	code, res = postMapJSON(t, srv, "tok", "/exec", map[string]any{"command": "pwd"})
	if code != http.StatusOK {
		t.Fatalf("/exec omitted cwd got %d: %#v", code, res)
	}
	if gotPwd := strings.TrimSpace(res["stdout"].(string)); gotPwd != roots[0] {
		t.Fatalf("/exec omitted cwd ran in %q, want %q", gotPwd, roots[0])
	}
	code, res = postMapJSON(t, srv, "tok", "/exec", map[string]any{"command": "pwd", "cwd": outerDir})
	if code != http.StatusForbidden {
		t.Fatalf("/exec outside cwd got %d, want 403: %#v", code, res)
	}
	code, res = postMapJSON(t, srv, "tok", "/bg/start", map[string]any{"command": "pwd", "cwd": outerDir})
	if code != http.StatusForbidden {
		t.Fatalf("/bg/start outside cwd got %d, want 403: %#v", code, res)
	}

	// 10. /session/create defaults omitted cwd to cfg.roots[0]; /session/exec rejects cwd escape
	code, sess := postMapJSON(t, srv, "tok", "/session/create", map[string]any{})
	if code != http.StatusOK {
		t.Fatalf("/session/create omitted cwd got %d: %#v", code, sess)
	}
	sessID := sess["sessionId"].(string)
	t.Cleanup(func() { _, _ = handleSessionClose(reqBody{SessionId: &sessID}) })
	if sess["cwd"] != roots[0] {
		t.Fatalf("/session/create omitted cwd = %q, want %q", sess["cwd"], roots[0])
	}
	code, res = postMapJSON(t, srv, "tok", "/session/create", map[string]any{"cwd": outerDir})
	if code != http.StatusForbidden {
		t.Fatalf("/session/create outside cwd got %d, want 403: %#v", code, res)
	}
	code, res = postMapJSON(t, srv, "tok", "/session/exec", map[string]any{
		"sessionId": sessID,
		"command":   "cd " + shQuote(outerDir),
	})
	if code != http.StatusForbidden {
		t.Fatalf("/session/exec cwd escape got %d, want 403: %#v", code, res)
	}
	// Verify s.cwd was NOT updated to outerDir
	code, stateRes := postMapJSON(t, srv, "tok", "/session/state", map[string]any{"sessionId": sessID})
	if code != http.StatusOK || stateRes["cwd"] != roots[0] {
		t.Fatalf("session cwd mutated after rejected escape: %#v", stateRes)
	}
}

func TestCopyDirSelfRecursionAndSymlinkDualAnchor(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink tests require POSIX symlinks")
	}
	outerDir := t.TempDir()
	rootDir := filepath.Join(outerDir, "sandbox")
	srcDir := filepath.Join(rootDir, "a", "b")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(rootDir, "inside.txt"), []byte("ok"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Relative symlink inside a/b pointing to ../../inside.txt (valid in a/b -> sandbox/inside.txt,
	// but ESCAPES rootDir if copied up one level to sandbox/copied/rel.txt -> outerDir/inside.txt!).
	relLink := filepath.Join(srcDir, "rel.txt")
	if err := os.Symlink("../../inside.txt", relLink); err != nil {
		t.Fatal(err)
	}

	roots, err := normalizeRoots([]string{rootDir})
	if err != nil {
		t.Fatal(err)
	}
	cfg := &config{roots: roots}

	// 1. Copy directory into itself -> 400 Bad Request
	recTrue := true
	dstIntoSelf := filepath.Join(srcDir, "nested")
	res, code := handleFsCpWithConfig(cfg, reqBody{Src: &srcDir, Dst: &dstIntoSelf, Recursive: &recTrue})
	if code != http.StatusBadRequest {
		t.Fatalf("copyDir into itself got %d, want 400: %#v", code, res)
	}

	// 2. Under --root, copying a directory containing ANY symlink -> 403 Forbidden
	dstUp := filepath.Join(rootDir, "copied")
	res, code = handleFsCpWithConfig(cfg, reqBody{Src: &srcDir, Dst: &dstUp, Recursive: &recTrue})
	if code != http.StatusForbidden {
		t.Fatalf("copyDir with symlink under --root got %d, want 403: %#v", code, res)
	}
	dstSameLevel := filepath.Join(rootDir, "a", "c")
	res, code = handleFsCpWithConfig(cfg, reqBody{Src: &srcDir, Dst: &dstSameLevel, Recursive: &recTrue})
	if code != http.StatusForbidden {
		t.Fatalf("copyDir with in-root symlink under --root got %d, want 403: %#v", code, res)
	}

	// 3. Under --root, /fs/mv (same-device AND EXDEV) rejects moving a symlink -> 403 Forbidden
	exdev := func(string, string) error { return syscall.EXDEV }
	dstSymSafe := filepath.Join(rootDir, "a", "b", "moved-safe-link")
	res, code = handleFsMvWithConfig(cfg, reqBody{Src: &relLink, Dst: &dstSymSafe})
	if code != http.StatusForbidden {
		t.Fatalf("same-device symlink mv under --root got %d, want 403: %#v", code, res)
	}
	res, code = handleFsMvWithOpsAndConfig(cfg, reqBody{Src: &relLink, Dst: &dstSymSafe}, exdev, os.Remove, os.RemoveAll)
	if code != http.StatusForbidden {
		t.Fatalf("EXDEV symlink mv under --root got %d, want 403: %#v", code, res)
	}

	// 4. Open mode (no --root): EXDEV /fs/mv on symlink preserves symlink (never calls copyFile)
	res, code = handleFsMvWithOpsAndConfig(nil, reqBody{Src: &relLink, Dst: &dstSymSafe}, exdev, os.Remove, os.RemoveAll)
	if code != http.StatusOK {
		t.Fatalf("open-mode EXDEV symlink mv got %d: %#v", code, res)
	}
	if st, err := os.Lstat(dstSymSafe); err != nil || st.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("EXDEV moved destination is not a symlink: st=%v err=%v", st, err)
	}
}

func TestRootForbidsIntermediateAndLeafSymlinks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink tests require POSIX symlinks")
	}
	rootDir := t.TempDir()
	realDir := filepath.Join(rootDir, "real")
	if err := os.MkdirAll(realDir, 0o755); err != nil {
		t.Fatal(err)
	}
	realFile := filepath.Join(realDir, "file.txt")
	if err := os.WriteFile(realFile, []byte("ok"), 0o600); err != nil {
		t.Fatal(err)
	}
	dirLink := filepath.Join(rootDir, "dirlink")
	if err := os.Symlink(realDir, dirLink); err != nil {
		t.Fatal(err)
	}
	fileLink := filepath.Join(realDir, "filelink")
	if err := os.Symlink(realFile, fileLink); err != nil {
		t.Fatal(err)
	}

	roots, err := normalizeRoots([]string{rootDir})
	if err != nil {
		t.Fatal(err)
	}
	cfg := &config{roots: roots}

	// Real file inside root succeeds (even on macOS where /var -> /private/var above root)
	if _, code := handleReadWithConfig(cfg, reqBody{Path: &realFile}); code != http.StatusOK {
		t.Fatalf("real file read under --root got %d, want 200", code)
	}
	// Leaf symlink rejected
	if _, code := handleReadWithConfig(cfg, reqBody{Path: &fileLink}); code != http.StatusForbidden {
		t.Fatalf("leaf symlink read under --root got %d, want 403", code)
	}
	// Intermediate dir symlink inside root rejected
	viaDirLink := filepath.Join(dirLink, "file.txt")
	if _, code := handleReadWithConfig(cfg, reqBody{Path: &viaDirLink}); code != http.StatusForbidden {
		t.Fatalf("intermediate symlink read under --root got %d, want 403", code)
	}
}

func TestBgTimeoutTimerStoppedOnEarlyExitAndKill(t *testing.T) {
	cmd := "echo fast"
	timeoutMs := 60_000
	res, status := handleBgStart(reqBody{Command: &cmd, Timeout: &timeoutMs}, &config{}, nil)
	if status != http.StatusOK {
		t.Fatalf("start fast bg job: %d %#v", status, res)
	}
	id := res["bgId"].(string)
	deadline := time.Now().Add(5 * time.Second)
	observedDone := false
	for time.Now().Before(deadline) {
		job := getBg(id)
		bgMu.Lock()
		done := job != nil && job.status != "running"
		timerNil := job != nil && job.timeoutTimer == nil
		bgMu.Unlock()
		if done {
			observedDone = true
			if !timerNil {
				t.Fatal("timeoutTimer was not cleared after natural exit")
			}
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !observedDone {
		t.Fatalf("timed out waiting for fast bg job %s to finish", id)
	}

	sleepCmd := "sleep 30"
	if runtime.GOOS == "windows" {
		sleepCmd = "ping -n 30 127.0.0.1 >nul"
	}
	res2, status2 := handleBgStart(reqBody{Command: &sleepCmd, Timeout: &timeoutMs}, &config{}, nil)
	if status2 != http.StatusOK {
		t.Fatalf("start slow bg job: %d %#v", status2, res2)
	}
	id2 := res2["bgId"].(string)
	if _, killCode := handleBgKill(reqBody{BgId: &id2}); killCode != http.StatusOK {
		t.Fatalf("kill bg job: %d", killCode)
	}
	job2 := getBg(id2)
	bgMu.Lock()
	timer2Nil := job2 != nil && job2.timeoutTimer == nil
	bgMu.Unlock()
	if !timer2Nil {
		t.Fatal("timeoutTimer was not cleared after handleBgKill")
	}
}

func TestHTTPBgStart503DoesNotLeaveGhostJournalRowAndPreservesErrorCode(t *testing.T) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	defer waitBgDrain(3 * time.Second)

	// Inject a failing pending BG journal entry.
	blockerID := "bg-blocker-" + randHex(4)
	blocker := &bgJob{id: blockerID, status: "done", stdout: newRingBuf(8), stderr: newRingBuf(8)}
	bgMu.Lock()
	bgJobs[blockerID] = blocker
	bgMu.Unlock()
	registerJob(blockerID, "", nil, nil, blocker)
	finishJob(blockerID)
	t.Cleanup(func() {
		stopBgJournalRetryLoop()
		jobMu.Lock()
		delete(jobs, blockerID)
		jobMu.Unlock()
		bgMu.Lock()
		delete(bgJobs, blockerID)
		bgMu.Unlock()
	})
	var failPending atomic.Bool
	failPending.Store(true)
	completeBgJournal(blocker, func() error {
		if failPending.Load() {
			return errors.New("injected bg journal outage")
		}
		return nil
	})

	srv := httptest.NewServer(handler(&config{journal: j, token: "tok"}, time.Now()))
	defer srv.Close()

	// 1. /bg/start must return 503 with errorCode=bg_journal_unavailable BEFORE opening any journal row.
	startBody := map[string]any{
		"command":    "echo hello-after-retry",
		"streamId":   "bg-503-stream",
		"commandId":  "bg-503-cmd-1",
		"commandSeq": 1,
	}
	code, res := postMapJSON(t, srv, "tok", "/bg/start", startBody)
	if code != http.StatusServiceUnavailable || res["errorCode"] != "bg_journal_unavailable" {
		t.Fatalf("/bg/start under pending failure got %d %#v, want 503 bg_journal_unavailable", code, res)
	}

	// Verify NO ghost row was created and headSeq is still 0.
	head, err := j.head("bg-503-stream")
	if err != nil {
		t.Fatal(err)
	}
	if head["headSeq"] != int64(0) || head["blockedBy"] != nil {
		t.Fatalf("503 left ghost journal state: %#v", head)
	}

	// 2. Recover pending BG journal and retry with the EXACT SAME commandId and commandSeq -> 200 OK.
	failPending.Store(false)
	code, res = postMapJSON(t, srv, "tok", "/bg/start", startBody)
	if code != http.StatusOK {
		t.Fatalf("retried /bg/start got %d %#v, want 200", code, res)
	}

	// 3. Also verify errorCode is preserved on non-200 /bg/start validation failures.
	code, res = postMapJSON(t, srv, "tok", "/bg/start", map[string]any{
		"command":    "echo bad-retention",
		"retention":  "bogus",
		"streamId":   "bg-503-errcode-stream",
		"commandId":  "bg-503-errcode-cmd-1",
		"commandSeq": 1,
	})
	if code != http.StatusBadRequest || res["errorCode"] != "invalid_retention" {
		t.Fatalf("/bg/start invalid retention got %d %#v, want 400 invalid_retention", code, res)
	}
}

func TestRootBlocksDestinationSymlinksLoopsAndSelfMove(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX symlink tests")
	}
	base := t.TempDir()
	realBase, err := filepath.EvalSymlinks(base)
	if err != nil {
		t.Fatal(err)
	}
	rootDir := filepath.Join(realBase, "root")
	outsideDir := filepath.Join(realBase, "outside")
	if err := os.MkdirAll(rootDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatal(err)
	}

	cfg := &config{token: "tok", roots: []string{rootDir}, rawRoots: []string{rootDir}}
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	// 1. /fs/cp with pre-existing destination child symlink pointing outside --root -> 403
	srcDir := filepath.Join(rootDir, "src")
	dstDir := filepath.Join(rootDir, "dst")
	if err := os.MkdirAll(filepath.Join(srcDir, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(srcDir, "sub", "pwn.txt"), []byte("escaped"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(dstDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideDir, filepath.Join(dstDir, "sub")); err != nil {
		t.Fatal(err)
	}
	code, res := postMapJSON(t, srv, "tok", "/fs/cp", map[string]any{
		"src": srcDir, "dst": dstDir, "recursive": true,
	})
	if code != http.StatusForbidden {
		t.Fatalf("/fs/cp via destination child symlink got %d %#v, want 403", code, res)
	}
	if _, err := os.Stat(filepath.Join(outsideDir, "pwn.txt")); !os.IsNotExist(err) {
		t.Fatalf("destination child symlink allowed writing outside --root")
	}

	// 2. /fs/mv EXDEV dir into pre-existing destination symlink -> 403
	mvDstLink := filepath.Join(rootDir, "mv-dst-escape")
	if err := os.Symlink(outsideDir, mvDstLink); err != nil {
		t.Fatal(err)
	}
	fakeExdev := func(string, string) error { return syscall.EXDEV }
	if _, mvStatus := handleFsMvWithOpsAndConfig(cfg, reqBody{Src: &srcDir, Dst: &mvDstLink}, fakeExdev, os.Remove, os.RemoveAll); mvStatus != http.StatusForbidden {
		t.Fatalf("/fs/mv EXDEV dir into symlink got %d, want 403", mvStatus)
	}

	// 3. Ancestor-loop and external symlink bypass attempts -> 403
	secretInRoot := filepath.Join(rootDir, "secret.txt")
	if err := os.WriteFile(secretInRoot, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	loopLink := filepath.Join(rootDir, "loop")
	if err := os.Symlink(realBase, loopLink); err != nil {
		t.Fatal(err)
	}
	extLink := filepath.Join(outsideDir, "ext")
	if err := os.Symlink(realBase, extLink); err != nil {
		t.Fatal(err)
	}
	for _, attempt := range []string{
		filepath.Join(loopLink, "root", "secret.txt"),
		filepath.Join(extLink, "root", "secret.txt"),
	} {
		code, res = postMapJSON(t, srv, "tok", "/read", map[string]any{"path": attempt})
		if code != http.StatusForbidden {
			t.Fatalf("--root symlink loop attempt %q got %d %#v, want 403", attempt, code, res)
		}
	}

	// 4. /fs/mv into self fails with 400 BEFORE os.MkdirAll mutates src
	mvSelfDir := filepath.Join(rootDir, "mv-self")
	if err := os.MkdirAll(mvSelfDir, 0o755); err != nil {
		t.Fatal(err)
	}
	mvSelfDst := filepath.Join(mvSelfDir, "newsub", "moved")
	if _, st := handleFsMvWithConfig(cfg, reqBody{Src: &mvSelfDir, Dst: &mvSelfDst}); st != http.StatusBadRequest {
		t.Fatalf("/fs/mv into self got %d, want 400", st)
	}
	if _, statErr := os.Stat(filepath.Join(mvSelfDir, "newsub")); !os.IsNotExist(statErr) {
		t.Fatalf("/fs/mv into self mutated src by creating intermediate directory")
	}

	// 5. Removing or moving configured --root directory itself is forbidden (403)
	code, res = postMapJSON(t, srv, "tok", "/fs/rm", map[string]any{"path": rootDir, "recursive": true})
	if code != http.StatusForbidden {
		t.Fatalf("/fs/rm on --root itself got %d %#v, want 403", code, res)
	}
	code, res = postMapJSON(t, srv, "tok", "/fs/mv", map[string]any{"src": rootDir, "dst": filepath.Join(rootDir, "moved-root")})
	if code != http.StatusForbidden {
		t.Fatalf("/fs/mv on --root itself got %d %#v, want 403", code, res)
	}
}

func TestUpdateAndUninstallForbiddenUnderAllowlistOrRoot(t *testing.T) {
	rootDir := t.TempDir()
	binFile := filepath.Join(rootDir, "agent-bin")
	if err := os.WriteFile(binFile, []byte("fake-binary"), 0o600); err != nil {
		t.Fatal(err)
	}
	roots, err := normalizeRoots([]string{rootDir})
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name string
		cfg  *config
	}{
		{name: "allowlist", cfg: &config{token: "tok", allowlist: []string{"echo"}}},
		{name: "root", cfg: &config{token: "tok", roots: roots}},
		{name: "allowlist+root", cfg: &config{token: "tok", allowlist: []string{"echo"}, roots: roots}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(handler(tc.cfg, time.Now()))
			defer srv.Close()

			code, res := postMapJSON(t, srv, "tok", "/update", map[string]any{
				"path":   binFile,
				"sha256": sha256Text("fake-binary"),
			})
			if code != http.StatusForbidden || res["error"] == nil {
				t.Fatalf("/update got %d %#v, want 403 with error", code, res)
			}

			for _, body := range []map[string]any{{}, {"dryRun": true}} {
				code, res = postMapJSON(t, srv, "tok", "/uninstall", body)
				if code != http.StatusForbidden || res["error"] == nil {
					t.Fatalf("/uninstall (%#v) got %d %#v, want 403 with error", body, code, res)
				}
			}
		})
	}
}

func TestFsRmAndFsMvRejectFilesystemRoot(t *testing.T) {
	tmp := t.TempDir()
	fsRoot := filepath.VolumeName(tmp) + string(filepath.Separator)
	recTrue := true
	if res, code := handleFsRm(reqBody{Path: &fsRoot, Recursive: &recTrue}); code != http.StatusBadRequest {
		t.Fatalf("/fs/rm %q got %d %#v, want 400", fsRoot, code, res)
	}
	dst := filepath.Join(tmp, "moved")
	if res, code := handleFsMv(reqBody{Src: &fsRoot, Dst: &dst}); code != http.StatusBadRequest {
		t.Fatalf("/fs/mv %q got %d %#v, want 400", fsRoot, code, res)
	}
}

func TestEnvDumpChildHelper(t *testing.T) {
	if os.Getenv("HECATOS_ENV_DUMP_CHILD") != "1" {
		return
	}
	for _, entry := range os.Environ() {
		_, _ = io.WriteString(os.Stdout, entry+"\n")
	}
	os.Exit(0)
}

func TestNodeAgentTokenStrippedFromChildEnv(t *testing.T) {
	const secret = "super-secret-node-agent-token-xyz"
	t.Setenv("NODE_AGENT_TOKEN", secret)

	hasTokenKey := func(env []string) bool {
		for _, entry := range env {
			k, _, ok := strings.Cut(entry, "=")
			if ok && strings.EqualFold(k, "NODE_AGENT_TOKEN") {
				return true
			}
		}
		return false
	}

	// buildCmd must strip NODE_AGENT_TOKEN when spec.env is empty and when non-empty.
	for _, tc := range []struct {
		name string
		spec commandSpec
	}{
		{name: "shell_empty_env", spec: commandSpec{mode: "shell", program: "echo hi"}},
		{name: "argv_empty_env", spec: commandSpec{mode: "argv", program: "echo", args: []string{"hi"}}},
		{name: "shell_nonempty_env", spec: commandSpec{mode: "shell", program: "echo hi", env: map[string]string{"CUSTOM_FOO": "bar"}}},
		{name: "argv_nonempty_env", spec: commandSpec{mode: "argv", program: "echo", args: []string{"hi"}, env: map[string]string{"CUSTOM_FOO": "bar"}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cmd := buildCmd(tc.spec)
			if len(cmd.Env) == 0 {
				t.Fatalf("buildCmd(%s) left cmd.Env empty (would inherit raw os.Environ)", tc.name)
			}
			if hasTokenKey(cmd.Env) {
				t.Fatalf("buildCmd(%s) leaked NODE_AGENT_TOKEN into cmd.Env", tc.name)
			}
			if tc.spec.env["CUSTOM_FOO"] != "" {
				found := false
				for _, entry := range cmd.Env {
					if entry == "CUSTOM_FOO=bar" {
						found = true
						break
					}
				}
				if !found {
					t.Fatalf("buildCmd(%s) dropped explicit spec.env entry", tc.name)
				}
			}
		})
	}

	// Case-insensitive stripping (Windows parity).
	stripped := stripEnvKey([]string{"PATH=/bin", "node_agent_token=lower", "Node_Agent_Token=mixed", "NODE_AGENT_TOKEN=upper", "KEEP=1"}, "NODE_AGENT_TOKEN")
	if hasTokenKey(stripped) || len(stripped) != 2 || stripped[0] != "PATH=/bin" || stripped[1] != "KEEP=1" {
		t.Fatalf("stripEnvKey failed case-insensitive strip: %v", stripped)
	}

	// Real child process execution (both empty and non-empty spec.env) must never see NODE_AGENT_TOKEN.
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	res, status := handleExec(reqBody{
		Program: stringPtr(exe),
		Args:    &[]string{"-test.run=^TestEnvDumpChildHelper$"},
		Env:     &map[string]string{"HECATOS_ENV_DUMP_CHILD": "1"},
	}, &config{}, context.Background())
	if status != http.StatusOK || res.ExitCode == nil || *res.ExitCode != 0 {
		t.Fatalf("child env dump failed: status=%d res=%+v", status, res)
	}
	if strings.Contains(res.Stdout, secret) || strings.Contains(strings.ToUpper(res.Stdout), "NODE_AGENT_TOKEN=") {
		t.Fatalf("child process observed NODE_AGENT_TOKEN in its environment")
	}

	// Also verify shell mode with empty spec.env never leaks NODE_AGENT_TOKEN.
	shellCmd := "env"
	if runtime.GOOS == "windows" {
		shellCmd = "set"
	}
	shellRes, shellStatus := handleExec(reqBody{Command: stringPtr(shellCmd)}, &config{}, context.Background())
	if shellStatus != http.StatusOK {
		t.Fatalf("shell env check failed: status=%d res=%+v", shellStatus, shellRes)
	}
	if strings.Contains(shellRes.Stdout, secret) || strings.Contains(strings.ToUpper(shellRes.Stdout), "NODE_AGENT_TOKEN=") {
		t.Fatalf("shell child with empty env observed NODE_AGENT_TOKEN")
	}
}

func TestLoadTokenConfigUnsetsEnvAndPreservesRestartToken(t *testing.T) {
	t.Cleanup(func() { setRestartEnvToken("") })

	// 1. Sourced from NODE_AGENT_TOKEN env: unset process env, preserve for /update restart.
	t.Setenv("NODE_AGENT_TOKEN", "env-secret-123")
	tok, gen, err := loadTokenConfig("", "")
	if err != nil || gen || tok != "env-secret-123" {
		t.Fatalf("env token load = (%q, %v, %v), want (env-secret-123, false, nil)", tok, gen, err)
	}
	if _, ok := os.LookupEnv("NODE_AGENT_TOKEN"); ok {
		t.Fatal("NODE_AGENT_TOKEN remained set in process environment after loadTokenConfig")
	}
	if got := getRestartEnvToken(); got != "env-secret-123" {
		t.Fatalf("restartEnvToken = %q, want env-secret-123", got)
	}
	rEnv := restartEnv([]string{"PATH=/usr/bin", "node_agent_token=stale", "FOO=bar"})
	tokenEntries := 0
	for _, entry := range rEnv {
		k, v, ok := strings.Cut(entry, "=")
		if ok && strings.EqualFold(k, "NODE_AGENT_TOKEN") {
			tokenEntries++
			if entry != "NODE_AGENT_TOKEN=env-secret-123" || v != "env-secret-123" {
				t.Fatalf("unexpected restartEnv token entry: %q", entry)
			}
		}
	}
	if tokenEntries != 1 {
		t.Fatalf("restartEnv had %d NODE_AGENT_TOKEN entries, want 1: %v", tokenEntries, rEnv)
	}

	// 2. Sourced from --token flag: unset process env, do NOT set restartEnvToken.
	t.Setenv("NODE_AGENT_TOKEN", "ignored-env-secret")
	tok, gen, err = loadTokenConfig("flag-secret", "")
	if err != nil || gen || tok != "flag-secret" {
		t.Fatalf("--token load = (%q, %v, %v), want (flag-secret, false, nil)", tok, gen, err)
	}
	if _, ok := os.LookupEnv("NODE_AGENT_TOKEN"); ok {
		t.Fatal("NODE_AGENT_TOKEN remained set after --token load")
	}
	if got := getRestartEnvToken(); got != "" {
		t.Fatalf("restartEnvToken = %q for --token, want empty", got)
	}
	for _, entry := range restartEnv([]string{"PATH=/usr/bin", "NODE_AGENT_TOKEN=leaked"}) {
		k, _, ok := strings.Cut(entry, "=")
		if ok && strings.EqualFold(k, "NODE_AGENT_TOKEN") {
			t.Fatalf("restartEnv unexpectedly kept NODE_AGENT_TOKEN when restartEnvToken is empty: %q", entry)
		}
	}

	// 3. Sourced from --token-file: unset process env, do NOT set restartEnvToken.
	tokFile := filepath.Join(t.TempDir(), "token.txt")
	if err := os.WriteFile(tokFile, []byte("file-secret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NODE_AGENT_TOKEN", "ignored-env-secret")
	tok, gen, err = loadTokenConfig("", tokFile)
	if err != nil || gen || tok != "file-secret" {
		t.Fatalf("--token-file load = (%q, %v, %v), want (file-secret, false, nil)", tok, gen, err)
	}
	if _, ok := os.LookupEnv("NODE_AGENT_TOKEN"); ok {
		t.Fatal("NODE_AGENT_TOKEN remained set after --token-file load")
	}
	if got := getRestartEnvToken(); got != "" {
		t.Fatalf("restartEnvToken = %q for --token-file, want empty", got)
	}

	// 4. Randomly generated when no source provided: do NOT set restartEnvToken.
	_ = os.Unsetenv("NODE_AGENT_TOKEN")
	tok, gen, err = loadTokenConfig("", "")
	if err != nil || !gen || tok == "" {
		t.Fatalf("generated token load = (%q, %v, %v), want non-empty generated token", tok, gen, err)
	}
	if got := getRestartEnvToken(); got != "" {
		t.Fatalf("restartEnvToken = %q for generated token, want empty", got)
	}
}

func TestSplitShellTokensForOSWindowsSingleQuote(t *testing.T) {
	// Unix treats single quotes as quote delimiters.
	unixToks, ok := splitShellTokensForOS(`echo 'hello world'`, "linux")
	if !ok || !slices.Equal(unixToks, []string{"echo", "hello world"}) {
		t.Fatalf("splitShellTokensForOS(linux) = (%v, %v), want ([echo \"hello world\"], true)", unixToks, ok)
	}
	// Windows cmd.exe does NOT treat single quotes as quote delimiters.
	winToks, ok := splitShellTokensForOS(`echo 'hello world'`, "windows")
	if !ok || !slices.Equal(winToks, []string{"echo", "'hello", "world'"}) {
		t.Fatalf("splitShellTokensForOS(windows) = (%v, %v), want ([echo 'hello world'], true)", winToks, ok)
	}
	// Double quotes still delimit tokens on Windows.
	winDQ, ok := splitShellTokensForOS(`echo "hello world"`, "windows")
	if !ok || !slices.Equal(winDQ, []string{"echo", "hello world"}) {
		t.Fatalf("splitShellTokensForOS(windows double quote) = (%v, %v), want ([echo \"hello world\"], true)", winDQ, ok)
	}
	// Because Windows cmd.exe passes single quotes literally, 'echo' and git 'status'
	// must NOT match allowlist entries "echo" / "git status" on Windows!
	allow := []string{"echo", "git status"}
	if allowedForOS(`'echo' hi`, allow, "windows") {
		t.Fatal("windows allowlist must not treat single-quoted 'echo' as echo")
	}
	if allowedForOS(`git 'status'`, allow, "windows") {
		t.Fatal("windows allowlist must not treat single-quoted 'status' as status")
	}
	if !allowedForOS(`'echo' hi`, allow, "linux") {
		t.Fatal("linux allowlist should treat single-quoted 'echo' as echo")
	}
}

func TestAllowlistDefaultArgvOnlyBlocksShellAndSessions(t *testing.T) {
	prog := "/bin/echo"
	args := []string{"argv-ok"}
	if runtime.GOOS == "windows" {
		exe, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		prog = exe
		args = []string{"-test.run=^$"}
	}
	cfg := &config{
		token:     "tok",
		allowlist: []string{"echo", prog},
	}
	srv := httptest.NewServer(handler(cfg, time.Now()))
	defer srv.Close()

	// 1. Shell command mode on /exec and /bg/start MUST return 403 by default.
	for _, ep := range []string{"/exec", "/bg/start"} {
		code, res := postMapJSON(t, srv, "tok", ep, map[string]any{
			"command": "echo hi",
		})
		if code != http.StatusForbidden {
			t.Fatalf("default allowlist %s shell command got %d, want 403: %#v", ep, code, res)
		}
		errMsg, _ := res["error"].(string)
		if !strings.Contains(errMsg, "--allowlist-allow-shell") {
			t.Fatalf("default allowlist %s error = %q, want hint mentioning --allowlist-allow-shell", ep, errMsg)
		}
	}

	// Direct checkCommandAllowlist defense-in-depth also blocks shell mode.
	if errMsg, status := checkCommandAllowlist(cfg, reqBody{Command: stringPtr("echo hi")}, commandSpec{mode: "shell", program: "echo hi"}); status != http.StatusForbidden || !strings.Contains(errMsg, "--allowlist-allow-shell") {
		t.Fatalf("checkCommandAllowlist default shell = (%d, %q), want 403 with --allowlist-allow-shell hint", status, errMsg)
	}

	// 2. /session/create and /session/exec MUST return 403 on linux, darwin, and windows.
	for _, goos := range []string{"linux", "darwin", "windows"} {
		if res, status := handleSessionCreateWithConfigForOS(cfg, reqBody{}, goos); status != http.StatusForbidden {
			t.Fatalf("default allowlist /session/create (%s) got %d, want 403: %#v", goos, status, res)
		}
		if res, status := handleSessionExecForOS(reqBody{Command: stringPtr("echo hi")}, cfg, context.Background(), goos); status != http.StatusForbidden {
			t.Fatalf("default allowlist /session/exec (%s) got %d, want 403: %+v", goos, status, res)
		}
	}
	for _, ep := range []string{"/session/create", "/session/exec"} {
		code, res := postMapJSON(t, srv, "tok", ep, map[string]any{
			"sessionId": "missing",
			"command":   "echo hi",
		})
		if code != http.StatusForbidden {
			t.Fatalf("default allowlist HTTP %s got %d, want 403: %#v", ep, code, res)
		}
	}

	// 3. argv mode (program + args) succeeds on /exec and /bg/start.
	code, res := postMapJSON(t, srv, "tok", "/exec", map[string]any{
		"program": prog,
		"args":    args,
	})
	if code != http.StatusOK {
		t.Fatalf("default allowlist /exec argv got %d, want 200: %#v", code, res)
	}
	code, res = postMapJSON(t, srv, "tok", "/bg/start", map[string]any{
		"program": prog,
		"args":    args,
	})
	if code != http.StatusOK {
		t.Fatalf("default allowlist /bg/start argv got %d, want 200: %#v", code, res)
	}
	if bgID, _ := res["bgId"].(string); bgID != "" {
		t.Cleanup(func() { _, _ = handleBgKill(reqBody{BgId: &bgID}) })
	}
}

func TestAllowlistUnixForbiddenMetacharsUnderAllowShell(t *testing.T) {
	attacks := []string{
		"echo {a,b}",
		"echo *",
		"echo ?",
		"echo [a]",
		"echo ~",
		"echo hi # comment",
	}
	allow := []string{"echo"}
	for _, cmd := range attacks {
		if allowedForOS(cmd, allow, "linux") {
			t.Fatalf("allowedForOS(linux) permitted metachar attack %q", cmd)
		}
		if allowedForOS(cmd, allow, "darwin") {
			t.Fatalf("allowedForOS(darwin) permitted metachar attack %q", cmd)
		}
	}
	if runtime.GOOS == "windows" {
		return
	}
	srv := httptest.NewServer(handler(&config{
		token:               "tok",
		allowlist:           allow,
		allowlistAllowShell: true,
	}, time.Now()))
	defer srv.Close()
	for _, cmd := range attacks {
		code, res := postMapJSON(t, srv, "tok", "/exec", map[string]any{"command": cmd})
		if code != http.StatusForbidden {
			t.Fatalf("--allowlist-allow-shell /exec %q got %d, want 403: %#v", cmd, code, res)
		}
	}
}

func TestAllowlistStartupArgsChildHelper(t *testing.T) {
	raw := os.Getenv("HECATOS_ALLOWLIST_STARTUP_ARGS")
	if raw == "" {
		return
	}
	var args []string
	if err := json.Unmarshal([]byte(raw), &args); err != nil {
		t.Fatalf("unmarshal startup args: %v", err)
	}
	os.Exit(runWithArgs(args))
}

func postMapJSONURL(t *testing.T, baseURL, token, path string, body any) (int, map[string]any) {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	req, err := http.NewRequest(http.MethodPost, baseURL+path, bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(data, &out); err != nil {
		t.Fatalf("unmarshal %s (%d): %v body=%q", path, resp.StatusCode, err, string(data))
	}
	return resp.StatusCode, out
}

func startAllowlistStartupChild(t *testing.T, exe string, args []string) (baseURL string, stderrSnapshot func() string, waitWarning func(time.Duration) bool, stop func() error) {
	t.Helper()
	encoded, err := json.Marshal(args)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe, "-test.run=^TestAllowlistStartupArgsChildHelper$")
	cmd.Env = append(stripEnvKey(os.Environ(), "NODE_AGENT_TOKEN"), "HECATOS_ALLOWLIST_STARTUP_ARGS="+string(encoded))
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}

	var mu sync.Mutex
	var stderrBuf bytes.Buffer
	addrCh := make(chan string, 1)
	warnCh := make(chan struct{})
	var warnOnce sync.Once
	var readWG sync.WaitGroup
	readWG.Add(2)
	go func() {
		defer readWG.Done()
		sc := bufio.NewScanner(stdoutPipe)
		for sc.Scan() {
			line := sc.Text()
			if _, after, ok := strings.Cut(line, "listening on "); ok {
				select {
				case addrCh <- strings.TrimSpace(after):
				default:
				}
			}
		}
	}()
	go func() {
		defer readWG.Done()
		sc := bufio.NewScanner(stderrPipe)
		for sc.Scan() {
			line := sc.Text()
			mu.Lock()
			stderrBuf.WriteString(line)
			stderrBuf.WriteByte('\n')
			hasWarn := strings.Contains(stderrBuf.String(), "WARNING")
			mu.Unlock()
			if hasWarn {
				warnOnce.Do(func() { close(warnCh) })
			}
		}
	}()

	waitCh := make(chan error, 1)
	go func() {
		readWG.Wait()
		waitCh <- cmd.Wait()
	}()

	stderrSnapshot = func() string {
		mu.Lock()
		defer mu.Unlock()
		return stderrBuf.String()
	}
	waitWarning = func(timeout time.Duration) bool {
		select {
		case <-warnCh:
			return true
		case <-time.After(timeout):
			return false
		}
	}

	var stopOnce sync.Once
	var stopErr error
	stop = func() error {
		stopOnce.Do(func() {
			if cmd.Process != nil {
				if runtime.GOOS == "windows" {
					_ = cmd.Process.Kill()
				} else {
					_ = cmd.Process.Signal(syscall.SIGTERM)
				}
			}
			select {
			case stopErr = <-waitCh:
			case <-time.After(5 * time.Second):
				if cmd.Process != nil {
					_ = cmd.Process.Kill()
				}
				stopErr = <-waitCh
			}
		})
		return stopErr
	}
	t.Cleanup(func() { _ = stop() })

	select {
	case baseURL = <-addrCh:
	case err := <-waitCh:
		t.Fatalf("child exited prematurely (%v); stderr=%q", err, stderrSnapshot())
	case <-time.After(5 * time.Second):
		_ = stop()
		t.Fatalf("timed out waiting for listening address; stderr=%q", stderrSnapshot())
	}
	return baseURL, stderrSnapshot, waitWarning, stop
}

func TestAllowlistRequiresRootAtStartupUnlessOptedIn(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	// 1. --allowlist without --root starts cleanly (non-bricking), emits WARNING on stderr,
	//    and blocks all 8 file-write/upload endpoints with HTTP 403.
	workDir := t.TempDir()
	existingFile := filepath.Join(workDir, "existing.txt")
	if err := os.WriteFile(existingFile, []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	stateDir1 := filepath.Join(t.TempDir(), "state1")
	baseURL1, stderr1, waitWarn1, stop1 := startAllowlistStartupChild(t, exe, []string{
		"--host", "127.0.0.1",
		"--port", "0",
		"--token", "unrooted-tok",
		"--allowlist", "echo",
		"--state-dir", stateDir1,
	})
	if !waitWarn1(5 * time.Second) {
		t.Fatalf("expected WARNING on stderr for unrooted --allowlist, got %q", stderr1())
	}
	if errMsg := stderr1(); !strings.Contains(errMsg, "--root") || !strings.Contains(errMsg, "403") {
		t.Fatalf("stderr warning missing --root/403 guidance: %q", errMsg)
	}
	if code, health := postMapJSONURL(t, baseURL1, "unrooted-tok", "/health", map[string]any{}); code != http.StatusOK || health["mode"] != "allowlist" {
		t.Fatalf("unrooted --allowlist /health = %d %#v, want 200 allowlist", code, health)
	}
	for i, tc := range []struct {
		path string
		body map[string]any
	}{
		{"/write", map[string]any{"path": filepath.Join(workDir, "w.txt"), "content": "nope"}},
		{"/edit", map[string]any{"path": existingFile, "edits": []map[string]string{{"oldText": "hello", "newText": "pwn"}}}},
		{"/fs/rm", map[string]any{"path": existingFile}},
		{"/fs/mv", map[string]any{"src": existingFile, "dst": filepath.Join(workDir, "moved.txt")}},
		{"/fs/cp", map[string]any{"src": existingFile, "dst": filepath.Join(workDir, "copied.txt")}},
		{"/transfer/upload/start", map[string]any{"path": filepath.Join(workDir, "up.bin"), "totalBytes": 4}},
		{"/transfer/upload/part", map[string]any{"uploadId": "missing", "offset": 0, "data": base64.StdEncoding.EncodeToString([]byte("test"))}},
		{"/transfer/upload/commit", map[string]any{"uploadId": "missing"}},
	} {
		body := make(map[string]any, len(tc.body)+3)
		for k, v := range tc.body {
			body[k] = v
		}
		if tc.path != "/transfer/upload/part" && tc.path != "/transfer/upload/commit" {
			body["commandId"] = "unrooted-cmd-" + string(rune('a'+i))
			body["streamId"] = "unrooted-stream"
			body["commandSeq"] = i + 1
		}
		code, res := postMapJSONURL(t, baseURL1, "unrooted-tok", tc.path, body)
		if code != http.StatusForbidden || res["error"] != allowlistUnrootedWriteDeniedMsg {
			t.Fatalf("unrooted child %s got %d %#v, want 403 %q", tc.path, code, res, allowlistUnrootedWriteDeniedMsg)
		}
	}
	if err := stop1(); err != nil && runtime.GOOS != "windows" {
		t.Fatalf("stop unrooted child failed: %v", err)
	}

	// 2. --allow-unrooted-allowlist remains accepted, suppresses the migration WARNING,
	//    and keeps file-write/upload endpoints returning 403.
	stateDir2 := filepath.Join(t.TempDir(), "state2")
	baseURL2, stderr2, _, stop2 := startAllowlistStartupChild(t, exe, []string{
		"--host", "127.0.0.1",
		"--port", "0",
		"--token", "unrooted-tok",
		"--allowlist", "echo",
		"--allow-unrooted-allowlist",
		"--state-dir", stateDir2,
	})
	if code, _ := postMapJSONURL(t, baseURL2, "unrooted-tok", "/health", map[string]any{}); code != http.StatusOK {
		t.Fatalf("--allow-unrooted-allowlist /health = %d, want 200", code)
	}
	if strings.Contains(stderr2(), "WARNING") {
		t.Fatalf("--allow-unrooted-allowlist unexpectedly emitted migration WARNING: %q", stderr2())
	}
	if code, res := postMapJSONURL(t, baseURL2, "unrooted-tok", "/write", map[string]any{
		"path":       filepath.Join(workDir, "w2.txt"),
		"content":    "nope",
		"commandId":  "optin-cmd-1",
		"streamId":   "optin-stream",
		"commandSeq": 1,
	}); code != http.StatusForbidden || res["error"] != allowlistUnrootedWriteDeniedMsg {
		t.Fatalf("--allow-unrooted-allowlist /write = %d %#v, want 403", code, res)
	}
	if err := stop2(); err != nil && runtime.GOOS != "windows" {
		t.Fatalf("stop --allow-unrooted-allowlist child failed: %v", err)
	}

	// 3. Direct startup validation helper checks.
	if warn := validateAllowlistStartupRoots(&config{allowlist: []string{"echo"}}); !strings.Contains(warn, "WARNING") {
		t.Fatalf("validateAllowlistStartupRoots unrooted warning = %q, want WARNING", warn)
	}
	if warn := validateAllowlistStartupRoots(&config{allowlist: []string{"echo"}, allowUnrootedAllowlist: true}); warn != "" {
		t.Fatalf("validateAllowlistStartupRoots with --allow-unrooted-allowlist = %q, want empty", warn)
	}
	if warn := validateAllowlistStartupRoots(&config{allowlist: []string{"echo"}, roots: []string{t.TempDir()}}); warn != "" {
		t.Fatalf("validateAllowlistStartupRoots with --root = %q, want empty", warn)
	}
}

func TestNormalizeRootsRejectsFilesystemRoot(t *testing.T) {
	// Cross-OS string parsing checks (run identically on macOS, Linux, and Windows).
	unixRoots := []string{"/", "//", "/.", "/a/.."}
	for _, p := range unixRoots {
		if !isFilesystemRootForOS(p, "linux") || !isFilesystemRootForOS(p, "darwin") {
			t.Fatalf("expected %q to be rejected as Unix filesystem root", p)
		}
	}
	for _, p := range []string{"/private/var/...", "/private/var/folders", "/tmp", "/srv/app", "/private/var/.."} {
		if isFilesystemRootForOS(p, "linux") || isFilesystemRootForOS(p, "darwin") {
			t.Fatalf("unexpectedly rejected non-root Unix path %q", p)
		}
	}

	winRoots := []string{
		`C:\`, `C:/`, `c:\`, `C:\.`, `C:\work\..`,
		`\\server\share`, `\\server\share\`, `//server/share`, `\\server\share\.`, `\\server\share\sub\..`,
		`\\?\C:\`, `\\?\C:/`, `\\?\C:`, `\\?\UNC\server\share`, `\\?\UNC\server\share\`, `\`,
	}
	for _, p := range winRoots {
		if !isFilesystemRootForOS(p, "windows") {
			t.Fatalf("expected %q to be rejected as Windows filesystem/UNC root", p)
		}
	}
	for _, p := range []string{`C:\work`, `C:/work`, `\\server\share\sub`, `\\?\C:\work`, `\\?\UNC\server\share\sub`} {
		if isFilesystemRootForOS(p, "windows") {
			t.Fatalf("unexpectedly rejected non-root Windows path %q", p)
		}
	}

	if runtime.GOOS != "windows" {
		if _, err := normalizeRoots([]string{"/"}); err == nil {
			t.Fatal("normalizeRoots([\"/\"]) unexpectedly succeeded")
		}
	}

	// Child process CLI check: --root / fails closed with exit 2 BEFORE lock or journal creation.
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	rootArg := "/"
	if runtime.GOOS == "windows" {
		rootArg = filepath.VolumeName(t.TempDir()) + `\`
	}
	stateDir := filepath.Join(t.TempDir(), "state-root-reject")
	encoded, err := json.Marshal([]string{"--root", rootArg, "--state-dir", stateDir})
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe, "-test.run=^TestAllowlistStartupArgsChildHelper$")
	cmd.Env = append(stripEnvKey(os.Environ(), "NODE_AGENT_TOKEN"), "HECATOS_ALLOWLIST_STARTUP_ARGS="+string(encoded))
	out, err := cmd.CombinedOutput()
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) || exitErr.ExitCode() != 2 {
		t.Fatalf("--root %q child exited err=%v out=%q, want exit 2", rootArg, err, string(out))
	}
	if !strings.Contains(string(out), "refusing filesystem root") {
		t.Fatalf("--root %q child output = %q, want refusing filesystem root", rootArg, string(out))
	}
	if _, statErr := os.Stat(filepath.Join(stateDir, "commands.sqlite3")); !os.IsNotExist(statErr) {
		t.Fatalf("--root %q created commands.sqlite3 before exit", rootArg)
	}
}

func TestAllowlistUnrootedBlocksAllFileWritesWhileAllowingExecAndRootedWrites(t *testing.T) {
	prog := "/bin/echo"
	args := []string{"exec-ok"}
	if runtime.GOOS == "windows" {
		exe, err := os.Executable()
		if err != nil {
			t.Fatal(err)
		}
		prog = exe
		args = []string{"-test.run=^$"}
	}

	// 1. --allowlist + --allow-unrooted-allowlist (no --root):
	//    command exec works, ALL 8 file-mutating endpoints return 403.
	workDir := t.TempDir()
	existingFile := filepath.Join(workDir, "existing.txt")
	if err := os.WriteFile(existingFile, []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	unrootedCfg := &config{
		token:                  "tok",
		allowlist:              []string{prog},
		allowUnrootedAllowlist: true,
	}
	unrootedSrv := httptest.NewServer(handler(unrootedCfg, time.Now()))
	defer unrootedSrv.Close()

	code, res := postMapJSON(t, unrootedSrv, "tok", "/exec", map[string]any{
		"program": prog,
		"args":    args,
	})
	if code != http.StatusOK {
		t.Fatalf("unrooted allowlist /exec argv got %d, want 200: %#v", code, res)
	}
	code, res = postMapJSON(t, unrootedSrv, "tok", "/bg/start", map[string]any{
		"program": prog,
		"args":    args,
	})
	if code != http.StatusOK {
		t.Fatalf("unrooted allowlist /bg/start argv got %d, want 200: %#v", code, res)
	}
	if bgID, _ := res["bgId"].(string); bgID != "" {
		t.Cleanup(func() { _, _ = handleBgKill(reqBody{BgId: &bgID}) })
	}

	// Seed a synthetic live upload bound to unrootedCfg to prove /transfer/upload/part and
	// /transfer/upload/commit block even existing uploadIds via defense-in-depth.
	seededStart, seedCode := handleTransferUploadStartWithConfig(&config{}, reqBody{
		Path:       stringPtr(filepath.Join(workDir, "seeded.bin")),
		TotalBytes: int64Ptr(4),
	})
	if seedCode != http.StatusOK {
		t.Fatalf("seed upload failed: %d %#v", seedCode, seededStart)
	}
	seededID := seededStart["uploadId"].(string)
	if u := getTransferUpload(seededID); u != nil {
		u.mu.Lock()
		u.cfg = unrootedCfg
		u.mu.Unlock()
	}
	t.Cleanup(func() { _, _ = handleTransferUploadAbort(reqBody{UploadId: &seededID}) })

	blockedWrites := []struct {
		path string
		body map[string]any
	}{
		{"/write", map[string]any{"path": filepath.Join(workDir, "w.txt"), "content": "nope"}},
		{"/edit", map[string]any{"path": existingFile, "edits": []map[string]string{{"oldText": "hello", "newText": "pwn"}}}},
		{"/fs/rm", map[string]any{"path": existingFile}},
		{"/fs/mv", map[string]any{"src": existingFile, "dst": filepath.Join(workDir, "moved.txt")}},
		{"/fs/cp", map[string]any{"src": existingFile, "dst": filepath.Join(workDir, "copied.txt")}},
		{"/transfer/upload/start", map[string]any{"path": filepath.Join(workDir, "up.bin"), "totalBytes": 4}},
		{"/transfer/upload/part", map[string]any{"uploadId": seededID, "offset": 0, "data": base64.StdEncoding.EncodeToString([]byte("test"))}},
		{"/transfer/upload/commit", map[string]any{"uploadId": seededID}},
	}
	for _, tc := range blockedWrites {
		code, res := postMapJSON(t, unrootedSrv, "tok", tc.path, tc.body)
		if code != http.StatusForbidden {
			t.Fatalf("unrooted allowlist %s got %d, want 403: %#v", tc.path, code, res)
		}
		if res["error"] != allowlistUnrootedWriteDeniedMsg {
			t.Fatalf("unrooted allowlist %s error = %#v, want %q", tc.path, res["error"], allowlistUnrootedWriteDeniedMsg)
		}
	}
	// Direct handleTransferUploadPart/Commit without cfg still sees u.cfg and rejects 403.
	if res, code := handleTransferUploadPart(reqBody{
		UploadId: stringPtr(seededID),
		Offset:   int64Ptr(0),
		Data:     stringPtr(base64.StdEncoding.EncodeToString([]byte("test"))),
	}); code != http.StatusForbidden || res["error"] != allowlistUnrootedWriteDeniedMsg {
		t.Fatalf("direct handleTransferUploadPart got %d %#v, want 403", code, res)
	}
	if res, code := handleTransferUploadCommit(reqBody{UploadId: stringPtr(seededID)}); code != http.StatusForbidden || res["error"] != allowlistUnrootedWriteDeniedMsg {
		t.Fatalf("direct handleTransferUploadCommit got %d %#v, want 403", code, res)
	}
	if got, err := os.ReadFile(existingFile); err != nil || string(got) != "hello" {
		t.Fatalf("existingFile mutated despite unrooted allowlist block: %q err=%v", string(got), err)
	}

	// 2. --allowlist + --root: sandboxed writes & uploads inside --root succeed; outside --root fail 403.
	outer := t.TempDir()
	rootDir := filepath.Join(outer, "sandbox")
	if err := os.MkdirAll(rootDir, 0o755); err != nil {
		t.Fatal(err)
	}
	roots, err := normalizeRoots([]string{rootDir})
	if err != nil {
		t.Fatal(err)
	}
	rootedCfg := &config{
		token:     "tok",
		allowlist: []string{prog},
		roots:     roots,
		rawRoots:  []string{rootDir},
	}
	defer rootedCfg.closeRoots()
	rootedSrv := httptest.NewServer(handler(rootedCfg, time.Now()))
	defer rootedSrv.Close()

	insideWrite := filepath.Join(rootDir, "inside.txt")
	code, res = postMapJSON(t, rootedSrv, "tok", "/write", map[string]any{
		"path":    insideWrite,
		"content": "sandboxed-ok",
	})
	if code != http.StatusOK {
		t.Fatalf("--allowlist + --root /write inside got %d, want 200: %#v", code, res)
	}
	code, res = postMapJSON(t, rootedSrv, "tok", "/write", map[string]any{
		"path":    filepath.Join(outer, "escape.txt"),
		"content": "nope",
	})
	if code != http.StatusForbidden {
		t.Fatalf("--allowlist + --root /write outside got %d, want 403: %#v", code, res)
	}

	insideUpload := filepath.Join(rootDir, "upload.bin")
	code, upStart := postMapJSON(t, rootedSrv, "tok", "/transfer/upload/start", map[string]any{
		"path":       insideUpload,
		"totalBytes": 4,
	})
	if code != http.StatusOK {
		t.Fatalf("--allowlist + --root /transfer/upload/start got %d, want 200: %#v", code, upStart)
	}
	upID := upStart["uploadId"].(string)
	code, res = postMapJSON(t, rootedSrv, "tok", "/transfer/upload/part", map[string]any{
		"uploadId": upID,
		"offset":   0,
		"data":     base64.StdEncoding.EncodeToString([]byte("data")),
	})
	if code != http.StatusOK {
		t.Fatalf("--allowlist + --root /transfer/upload/part got %d, want 200: %#v", code, res)
	}
	code, res = postMapJSON(t, rootedSrv, "tok", "/transfer/upload/commit", map[string]any{
		"uploadId": upID,
	})
	if code != http.StatusOK {
		t.Fatalf("--allowlist + --root /transfer/upload/commit got %d, want 200: %#v", code, res)
	}
	if got, err := os.ReadFile(insideUpload); err != nil || string(got) != "data" {
		t.Fatalf("uploaded file inside root = %q, err=%v", string(got), err)
	}
}
