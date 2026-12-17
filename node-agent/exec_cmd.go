package main

import (
	"errors"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path"
	"runtime"
	"strings"
	"sync"
	"time"
)

var defaultCmdWaitDelay = 5 * time.Second

// exec_cmd.go — command construction shared across exec/session-exec/bg/argv.
//
// Two explicit, mutually-exclusive execution modes:
//
//   - shell mode (Command set): the legacy compat path. command runs through
//     /bin/sh -c (unix) or cmd.exe /c (windows). Metacharacters (;, &&, |,
//     redirections, $vars) are interpreted by the shell — this is the existing
//     behaviour, preserved verbatim. It is NOT disguised as argv.
//
//   - argv mode (Program set): the strict structured path. exec.Command(program,
//     args...) is built directly — no shell is ever invoked, so metacharacters
//     in program/args are passed literally as argv elements with no
//     interpretation. This is the safe mode for callers that want a single
//     program with controlled arguments.
//
// Both modes (and background start) share setJobDetach + processTree so cancel,
// timeout, and shutdown tree-kill the whole process tree uniformly.

// commandSpec is the validated, mode-resolved description of what to run.
type commandSpec struct {
	sourceEncoding    string
	shellProfile      string
	rawShellScript    bool // when true, shellProfile script is already wrapped (e.g. Windows session)
	rawScriptFile     bool // when true, program is a pre-staged temp script file (.ps1 / .cmd)
	displayCommand    string
	stdinData         []byte
	hasStdinData      bool
	metaPath          string
	persistSessionCwd bool
	cleanup           func()
	capture           *resultCapture
	mode              string // "shell" | "argv"
	program           string // argv mode: the binary path; shell mode: the command string
	args              []string
	cwd               string
	env               map[string]string // explicit env overrides for both shell and argv modes
}

func (s *commandSpec) visibleCommand() string {
	if s.displayCommand != "" {
		return s.displayCommand
	}
	return s.program
}

func (s *commandSpec) runCleanup() {
	if s != nil && s.cleanup != nil {
		s.cleanup()
	}
}

const maxOneShotStdinBytes = 256 << 10

type onceCloser struct {
	once sync.Once
	w    io.Closer
	err  error
}

func newOnceCloser(w io.Closer) *onceCloser {
	if w == nil {
		return nil
	}
	return &onceCloser{w: w}
}

func (c *onceCloser) Close() error {
	if c == nil || c.w == nil {
		return nil
	}
	c.once.Do(func() {
		c.err = c.w.Close()
	})
	return c.err
}

func prepareOneShotStdin(b reqBody, source string) ([]byte, bool, map[string]any, int) {
	if b.StdinData == nil {
		return nil, false, nil, 0
	}
	if len(*b.StdinData) > maxOneShotStdinBytes {
		return nil, false, map[string]any{"errorCode": "input_too_large", "error": "stdinData exceeds 256 KiB"}, http.StatusRequestEntityTooLarge
	}
	if source == "" {
		source = "auto"
	}
	data, err := encodeTextInput(*b.StdinData, source)
	if err != nil {
		return nil, false, map[string]any{"errorCode": "input_encoding_error", "error": journalText(err.Error(), 256)}, http.StatusBadRequest
	}
	if len(data) > maxOneShotStdinBytes {
		return nil, false, map[string]any{"errorCode": "input_too_large", "error": "encoded stdinData exceeds 256 KiB"}, http.StatusRequestEntityTooLarge
	}
	return data, true, nil, 0
}

// resolveCommand inspects the request body and returns a validated commandSpec
// in exactly one mode, or a clear error. It enforces mutual exclusion so the
// shell compat path can never be silently disguised as the safe argv path.
func resolveCommand(b reqBody) (commandSpec, string, int) {
	hasCommand := b.Command != nil && strings.TrimSpace(*b.Command) != ""
	hasProgram := b.Program != nil && strings.TrimSpace(*b.Program) != ""
	profile := ""
	if b.ShellProfile != nil {
		profile = *b.ShellProfile
	}
	profile, profileErr := normalizeShellProfile(profile, hasProgram)
	if profileErr != nil {
		return commandSpec{}, profileErr.Error(), 400
	}
	source := "auto"
	if b.SourceEncoding != nil {
		source = *b.SourceEncoding
	}
	source, err := normalizeSourceEncoding(source)
	if err != nil {
		return commandSpec{}, err.Error(), 400
	}
	env := map[string]string{}
	if b.Env != nil {
		for k, v := range *b.Env {
			if !validEnvKey(k) {
				return commandSpec{}, "invalid env key: " + k, 400
			}
			if strings.ContainsRune(v, '\x00') {
				return commandSpec{}, "env key/value contains NUL byte", 400
			}
			env[k] = v
		}
	}

	switch {
	case hasCommand && hasProgram:
		return commandSpec{}, "command and program are mutually exclusive: use command for legacy shell mode or program for strict argv mode", 400
	case !hasCommand && !hasProgram:
		return commandSpec{}, "command (shell mode) or program (argv mode) is required", 400
	case hasProgram:
		program := strings.TrimSpace(*b.Program)
		if strings.ContainsRune(program, '\x00') {
			return commandSpec{}, "program contains NUL byte", 400
		}
		var args []string
		if b.Args != nil {
			args = make([]string, 0, len(*b.Args))
			for _, a := range *b.Args {
				if strings.ContainsRune(a, '\x00') {
					return commandSpec{}, "args contain NUL byte", 400
				}
				args = append(args, a)
			}
		}
		cwd := ""
		if b.Cwd != nil {
			cwd = *b.Cwd
		}
		return commandSpec{mode: "argv", program: program, args: args, cwd: cwd, env: env, sourceEncoding: source}, "", 0
	default: // hasCommand
		command := strings.TrimSpace(*b.Command)
		if strings.ContainsRune(command, '\x00') {
			return commandSpec{}, "command contains NUL byte", 400
		}
		cwd := ""
		if b.Cwd != nil {
			cwd = *b.Cwd
		}
		return commandSpec{mode: "shell", program: command, cwd: cwd, env: env, sourceEncoding: source, shellProfile: profile}, "", 0
	}
}

// buildCmd constructs the *exec.Cmd for a resolved spec and applies the
// platform-specific process-group/job detach so the whole tree is killable.
func buildCmd(spec commandSpec) *exec.Cmd {
	var cmd *exec.Cmd
	switch spec.mode {
	case "argv":
		cmd = exec.Command(spec.program, spec.args...)
	case "shell":
		if spec.rawScriptFile {
			cmd = newRawScriptFileCmd(spec.program, spec.cwd, spec.shellProfile)
		} else if spec.rawShellScript {
			cmd = newRawShellCmd(spec.program, spec.cwd, spec.shellProfile)
		} else {
			cmd = newShellCmd(spec.program, spec.cwd, spec.shellProfile)
		}
	}
	cmd.Env = stripEnvKey(os.Environ(), "NODE_AGENT_TOKEN")
	if len(spec.env) > 0 {
		cmd.Env = append(cmd.Env, envSlice(spec.env)...)
	}
	if runtime.GOOS == "windows" {
		cmd.Env = applyWindowsSafeEnv(cmd.Env)
	} else {
		cmd.Env = applyUnixDefaultUTF8Locale(cmd.Env, spec.env, runtime.GOOS, pathExists)
	}
	if spec.cwd != "" && spec.mode == "argv" {
		cmd.Dir = spec.cwd
	}
	cmd.WaitDelay = defaultCmdWaitDelay
	setJobDetach(cmd)
	return cmd
}

// applyWindowsSafeEnv strips any existing NoDefaultCurrentDirectoryInExePath
// entry (case-insensitively) and appends NoDefaultCurrentDirectoryInExePath=1
// so Windows cmd.exe never searches cwd before %PATH% for relative executables.
func applyWindowsSafeEnv(env []string) []string {
	env = stripEnvKey(env, "NoDefaultCurrentDirectoryInExePath")
	return append(env, "NoDefaultCurrentDirectoryInExePath=1")
}

func pathExists(p string) bool {
	_, err := os.Stat(p)
	return err == nil
}

// applyUnixDefaultUTF8Locale sets a safe UTF-8 locale fallback when a Unix
// daemon (e.g. launchd or minimal systemd) starts with LC_ALL, LC_CTYPE, and
// LANG all unset. Explicit caller locale overrides (including empty strings)
// and non-empty inherited locales are always preserved.
func applyUnixDefaultUTF8Locale(env []string, explicitEnv map[string]string, goos string, exists func(string) bool) []string {
	if goos == "windows" || exists == nil {
		return env
	}
	for _, key := range []string{"LC_ALL", "LC_CTYPE", "LANG"} {
		if _, ok := explicitEnv[key]; ok {
			return env
		}
	}
	effective := map[string]string{}
	for _, entry := range env {
		k, v, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		if k == "LC_ALL" || k == "LC_CTYPE" || k == "LANG" {
			effective[k] = v
		}
	}
	if effective["LC_ALL"] != "" || effective["LC_CTYPE"] != "" || effective["LANG"] != "" {
		return env
	}
	switch goos {
	case "darwin":
		if exists("/usr/share/locale/C.UTF-8") {
			return append(env, "LANG=C.UTF-8")
		}
		if exists("/usr/share/locale/UTF-8") {
			return append(env, "LC_CTYPE=UTF-8")
		}
	case "linux":
		if exists("/usr/lib/locale/C.utf8") || exists("/usr/lib/locale/C.UTF-8") {
			return append(env, "LANG=C.UTF-8")
		}
	}
	return env
}

// envSlice turns a map into KEY=VALUE lines for cmd.Env (later entries override
// earlier ones when appended after os.Environ).
func envSlice(env map[string]string) []string {
	out := make([]string, 0, len(env))
	for k, v := range env {
		out = append(out, k+"="+v)
	}
	return out
}

// isWindowsBatchProgram reports whether path refers to a Windows batch script
// (.bat / .cmd), stripping any NTFS alternate data stream suffix (after the
// drive letter, if present) and trailing dots/spaces that Windows ignores when
// resolving filenames (BatBadBut / CVE-2024-24576).
func isWindowsBatchProgram(path string) bool {
	p := strings.TrimSpace(path)
	if p == "" {
		return false
	}
	base := p
	if sep := strings.LastIndexAny(p, `/\`); sep >= 0 {
		base = p[sep+1:]
	} else if len(p) >= 2 && ((p[0] >= 'A' && p[0] <= 'Z') || (p[0] >= 'a' && p[0] <= 'z')) && p[1] == ':' {
		base = p[2:]
	}
	if colon := strings.IndexByte(base, ':'); colon >= 0 {
		base = base[:colon]
	}
	base = strings.TrimRight(base, ". ")
	lower := strings.ToLower(base)
	return strings.HasSuffix(lower, ".bat") || strings.HasSuffix(lower, ".cmd")
}

// isWindowsCwdRelativeProgram reports whether program is a relative path with a
// path separator that Windows resolves against the process working directory
// (e.g. `.\build`, `sub\build`, `./sub/build`), excluding bare names (`build`),
// drive-prefixed paths (`C:build`, `C:\dir\build`), and root-relative or UNC
// paths (`\build`, `/build`, `\\server\share\build`). OS-agnostic so cross-OS
// unit tests behave identically on macOS, Linux, and Windows.
func isWindowsCwdRelativeProgram(program string) bool {
	p := strings.TrimSpace(program)
	if p == "" || !strings.ContainsAny(p, `/\`) {
		return false
	}
	if len(p) >= 2 && ((p[0] >= 'A' && p[0] <= 'Z') || (p[0] >= 'a' && p[0] <= 'z')) && p[1] == ':' {
		return false
	}
	if p[0] == '\\' || p[0] == '/' {
		return false
	}
	return true
}

func splitWindowsVolume(p string) (string, string) {
	if len(p) >= 2 && ((p[0] >= 'A' && p[0] <= 'Z') || (p[0] >= 'a' && p[0] <= 'z')) && p[1] == ':' {
		return p[:2], p[2:]
	}
	norm := strings.ReplaceAll(p, "/", `\`)
	if strings.HasPrefix(norm, `\\`) {
		tail := norm[2:]
		slash1 := strings.IndexByte(tail, '\\')
		if slash1 > 0 {
			afterServer := tail[slash1+1:]
			slash2 := strings.IndexByte(afterServer, '\\')
			if slash2 < 0 {
				if afterServer != "" {
					return norm, `\`
				}
			} else if slash2 > 0 {
				volLen := 2 + slash1 + 1 + slash2
				return norm[:volLen], norm[volLen:]
			}
		}
	}
	return "", p
}

// joinWindowsPath joins a Windows cwd and a relative program path using Windows
// separator rules, independently of the host OS.
func joinWindowsPath(cwd, rel string) string {
	vol, rest := splitWindowsVolume(strings.TrimSpace(cwd))
	restSlash := strings.ReplaceAll(rest, `\`, "/")
	relSlash := strings.ReplaceAll(strings.TrimSpace(rel), `\`, "/")
	combined := relSlash
	if restSlash != "" {
		combined = restSlash + "/" + relSlash
	}
	cleaned := path.Clean(combined)
	return vol + strings.ReplaceAll(cleaned, "/", `\`)
}

// probeWindowsPathExtBatch probes target against PATHEXT in order via statFn.
// It returns true only if the first matching existing regular file is a Windows
// batch script (.bat/.cmd); if a non-batch executable (e.g. .exe) wins earlier
// in PATHEXT, it returns false to avoid false positives.
func probeWindowsPathExtBatch(target, pathExt string, statFn func(string) (os.FileInfo, error)) bool {
	if statFn == nil || target == "" {
		return false
	}
	base := target
	if sep := strings.LastIndexAny(target, `/\`); sep >= 0 {
		base = target[sep+1:]
	}
	if strings.ContainsRune(base, '.') {
		if st, err := statFn(target); err == nil && !st.IsDir() {
			return isWindowsBatchProgram(target)
		}
	}
	if strings.TrimSpace(pathExt) == "" {
		pathExt = ".COM;.EXE;.BAT;.CMD"
	}
	for _, rawExt := range strings.Split(pathExt, ";") {
		ext := strings.TrimSpace(rawExt)
		if ext == "" {
			continue
		}
		if ext[0] != '.' {
			ext = "." + ext
		}
		candidate := target + ext
		if st, err := statFn(candidate); err == nil && !st.IsDir() {
			return isWindowsBatchProgram(candidate)
		}
		if lowerExt := strings.ToLower(ext); lowerExt != ext {
			lowerCandidate := target + lowerExt
			if st, err := statFn(lowerCandidate); err == nil && !st.IsDir() {
				return isWindowsBatchProgram(lowerCandidate)
			}
		}
	}
	return false
}

// checkAllowlistArgvBatchForOS fail-closes Windows batch scripts in --allowlist
// argv mode because CreateProcess implicitly invokes cmd.exe for .bat/.cmd
// files, exposing arguments to cmd.exe metacharacter parsing (BatBadBut).
func checkAllowlistArgvBatchForOS(program, cwd, goos string, lookPath func(string) (string, error)) error {
	const batchErr = "batch scripts (.bat/.cmd) are not permitted in argv mode under --allowlist"
	if isWindowsBatchProgram(program) {
		return errors.New(batchErr)
	}
	if goos != "windows" {
		return nil
	}
	target := strings.TrimSpace(program)
	joinedWithCwd := false
	if cwd != "" && isWindowsCwdRelativeProgram(target) {
		target = joinWindowsPath(cwd, target)
		joinedWithCwd = true
	}
	resolved := ""
	if lookPath != nil {
		var err error
		resolved, err = lookPath(target)
		_ = err // Check resolved even when err is exec.ErrDot or another non-nil error.
		if resolved != "" && isWindowsBatchProgram(resolved) {
			return errors.New(batchErr)
		}
	}
	if runtime.GOOS == "windows" && resolved == "" && joinedWithCwd {
		if probeWindowsPathExtBatch(target, os.Getenv("PATHEXT"), os.Stat) {
			return errors.New(batchErr)
		}
	}
	return nil
}

// allowedProgram checks argv mode against the allowlist by exact program path.
// Unlike the shell-mode prefix match (a command string may have trailing
// arguments), a program is a single binary, so only an exact match is safe.
func allowedProgram(program string, allowlist []string) bool {
	if allowlist == nil {
		return true // open mode
	}
	for _, e := range allowlist {
		if program == e {
			return true
		}
	}
	return false
}

const allowlistShellDeniedMsg = "shell command mode is not permitted under --allowlist; use argv mode (program + args) or start node-agent with --allowlist-allow-shell"

// checkPreResolveAllowlist rejects shell command mode (unless --allowlist-allow-shell
// is set) and disallowed shell profiles (powershell/pwsh) in allowlist mode before
// resolveCommand runs platform-specific profile checks, ensuring consistent 403
// Forbidden responses across all platforms.
func checkPreResolveAllowlist(cfg *config, b reqBody) (string, int) {
	if cfg == nil || cfg.allowlist == nil {
		return "", 0
	}
	hasCommand := b.Command != nil && strings.TrimSpace(*b.Command) != ""
	hasProgram := b.Program != nil && strings.TrimSpace(*b.Program) != ""
	if hasCommand && !hasProgram {
		if !cfg.allowlistAllowShell {
			return allowlistShellDeniedMsg, http.StatusForbidden
		}
		if isBlockedAllowlistShellProfile(b.ShellProfile, cfg.allowlist) {
			return "shellProfile powershell/pwsh is not permitted in allowlist mode; use argv mode instead", http.StatusForbidden
		}
	}
	return "", 0
}

// checkCommandAllowlist enforces the allowlist policy across command/program,
// shellProfile, and fail-closed environment variable overrides.
func checkCommandAllowlist(cfg *config, b reqBody, spec commandSpec) (string, int) {
	if cfg == nil || cfg.allowlist == nil {
		return "", 0
	}
	if spec.mode == "shell" && !cfg.allowlistAllowShell {
		return allowlistShellDeniedMsg, http.StatusForbidden
	}
	if badKey, blocked := validateAllowlistEnv(cfg, spec.env); blocked {
		return "env override not permitted in allowlist mode: " + badKey, http.StatusForbidden
	}
	switch spec.mode {
	case "shell":
		if spec.shellProfile == "powershell" || spec.shellProfile == "pwsh" || isBlockedAllowlistShellProfile(b.ShellProfile, cfg.allowlist) {
			return "shellProfile powershell/pwsh is not permitted in allowlist mode; use argv mode instead", http.StatusForbidden
		}
		rawCmd := spec.program
		if b.Command != nil {
			rawCmd = *b.Command
		}
		if !allowed(rawCmd, cfg.allowlist) {
			return "command not allowlisted: " + spec.program, http.StatusForbidden
		}
	case "argv":
		if !allowedProgram(spec.program, cfg.allowlist) {
			return "program not allowlisted: " + spec.program, http.StatusForbidden
		}
		if err := checkAllowlistArgvBatchForOS(spec.program, spec.cwd, runtime.GOOS, exec.LookPath); err != nil {
			return err.Error(), http.StatusForbidden
		}
	}
	return "", 0
}
