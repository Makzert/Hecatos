package main

import (
	"context"
	"encoding/base64"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ------------------------------------------------------------------ sessions

// Sessions give node_exec / node_bg a persistent cwd/env across commands.
// Upgraded paths emit post-command cwd/rc to a dedicated per-command sideband
// temp file (hecatos-smeta-*.txt) so stdout, ringBuf cursors, and binary/UTF-16
// streams are never polluted. Legacy stdout marker helpers are kept intact for
// result_capture_session.go and existing unit tests.

type session struct {
	// mu is a strict LEAF lock: never acquire bgMu, jobMu, or mq.mu while holding mu,
	// and never acquire mu while holding bgMu.
	mu          sync.RWMutex
	initOnce    sync.Once
	leaseCh     chan struct{}
	closed      bool
	id          string
	cwd         string
	env         []string // KEY=VALUE
	activeBgId  string
	activeJobId string
	createdAt   time.Time
	lastUsed    time.Time
}

func newSession(id, cwd string, env []string) *session {
	now := time.Now()
	s := &session{
		id:        id,
		cwd:       cwd,
		env:       env,
		createdAt: now,
		lastUsed:  now,
	}
	s.leaseChan()
	return s
}

func (s *session) leaseChan() chan struct{} {
	s.initOnce.Do(func() {
		s.leaseCh = make(chan struct{}, 1)
		s.leaseCh <- struct{}{}
	})
	return s.leaseCh
}

type sessionLease struct {
	s        *session
	waitedMs int64
	once     sync.Once
}

func (l *sessionLease) Release() {
	if l == nil || l.s == nil {
		return
	}
	l.once.Do(func() {
		l.s.mu.Lock()
		l.s.activeBgId = ""
		l.s.activeJobId = ""
		if !l.s.closed {
			l.s.lastUsed = time.Now()
		}
		l.s.mu.Unlock()
		l.s.leaseChan() <- struct{}{}
	})
}

const sessionIdleTimeout = 2 * time.Hour

// cleanupIdleSessions evicts sessions whose lastUsed timestamp exceeds maxIdle,
// skipping any session that currently holds an active lease.
func cleanupIdleSessions(maxIdle time.Duration) int {
	return defaultRuntimeState.sessions.CleanupIdle(maxIdle)
}

func getSession(id string) *session {
	return defaultRuntimeState.sessions.Get(id)
}

func shQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "'\\''") + "'"
}

// validEnvKey accepts only shell-safe environment variable names
// (^[A-Za-z_][A-Za-z0-9_]*$).
func validEnvKey(k string) bool {
	for i := 0; i < len(k); i++ {
		c := k[i]
		switch {
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c == '_':
		case c >= '0' && c <= '9':
			if i == 0 {
				return false
			}
		default:
			return false
		}
	}
	return len(k) > 0
}

// Legacy stdout-marker builders retained for result_capture_session.go & unit tests.
func buildSessionScript(s *session, command, tok string) string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var sb strings.Builder
	sb.WriteString("cd " + shQuote(s.cwd) + " || exit 1\n")
	for _, kv := range s.env {
		if k, v, ok := strings.Cut(kv, "="); ok {
			if !validEnvKey(k) {
				fmt.Fprintf(os.Stderr, "node-agent: skipping invalid session env key %q\n", k)
				continue
			}
			sb.WriteString("export " + k + "=" + shQuote(v) + "\n")
		}
	}
	sb.WriteString(command + "\n")
	sb.WriteString("rc=$?\n")
	sb.WriteString(fmt.Sprintf("printf '\\n%%%%__NODE_AGENT_META_%s__%%%%\\ncwd=%%s\\nrc=%%d\\n' \"$PWD\" \"$rc\"\n", tok))
	sb.WriteString("exit \"$rc\"\n")
	return sb.String()
}

func buildWindowsSessionScript(command, tok string) string {
	var sb strings.Builder
	sb.WriteString(powershellPreamble)
	sb.WriteString(command)
	sb.WriteString("\r\n\r\n")
	sb.WriteString(powershellExitCodeExpr)
	sb.WriteString(fmt.Sprintf("[Console]::Out.Write(\"`n%%__NODE_AGENT_META_%s__%%`ncwd=\" + (Get-Location).ProviderPath + \"`nrc=\" + $__hecatos_rc + \"`n\")\r\n", tok))
	sb.WriteString("exit $__hecatos_rc")
	return sb.String()
}

func parseMeta(stdout, tok string) (clean, cwd string, rc int, ok bool) {
	marker := "%__NODE_AGENT_META_" + tok + "__%"
	idx := strings.LastIndex(stdout, marker)
	if idx < 0 {
		return "", "", 0, false
	}
	clean = strings.TrimSuffix(strings.TrimSuffix(stdout[:idx], "\n"), "\r")
	meta := stdout[idx+len(marker):]
	for _, line := range strings.Split(meta, "\n") {
		line = strings.TrimRight(line, "\r")
		if strings.HasPrefix(line, "cwd=") {
			cwd = strings.TrimPrefix(line, "cwd=")
		} else if strings.HasPrefix(line, "rc=") {
			_, _ = fmt.Sscanf(line, "rc=%d", &rc)
		}
	}
	return clean, cwd, rc, true
}

// ------------------------------------------------------------------ sideband session wrappers

func buildPosixSidebandSessionScript(effectiveCwd string, env map[string]string, command, metaPath string) string {
	var sb strings.Builder
	if effectiveCwd != "" {
		sb.WriteString("cd -- " + shQuote(effectiveCwd) + " >/dev/null || exit 1\n")
	}
	if len(env) > 0 {
		keys := make([]string, 0, len(env))
		for k := range env {
			if validEnvKey(k) {
				keys = append(keys, k)
			}
		}
		sort.Strings(keys)
		for _, k := range keys {
			sb.WriteString("export " + k + "=" + shQuote(env[k]) + "\n")
		}
	}
	quotedMeta := shQuote(metaPath)
	sb.WriteString("__hecatos_meta() {\n")
	sb.WriteString("  __hecatos_rc=${__hecatos_saved_rc:-$?}\n")
	sb.WriteString("  printf 'cwd=%s\\nrc=%d\\n' \"$PWD\" \"$__hecatos_rc\" > " + quotedMeta + " 2>/dev/null || true\n")
	sb.WriteString("  exit \"$__hecatos_rc\"\n")
	sb.WriteString("}\n")
	sb.WriteString("trap __hecatos_meta EXIT\n")
	sb.WriteString(command)
	if !strings.HasSuffix(command, "\n") {
		sb.WriteString("\n\n")
	} else {
		sb.WriteString("\n")
	}
	sb.WriteString("__hecatos_saved_rc=$?\n")
	sb.WriteString("printf 'cwd=%s\\nrc=%d\\n' \"$PWD\" \"$__hecatos_saved_rc\" > " + quotedMeta + " 2>/dev/null || true\n")
	sb.WriteString("exit \"$__hecatos_saved_rc\"\n")
	return sb.String()
}

func buildPowerShellSidebandSessionScript(command, metaPath string) string {
	escapedMeta := strings.ReplaceAll(metaPath, "'", "''")
	var sb strings.Builder
	sb.WriteString(powershellPreamble)
	sb.WriteString("$__hecatos_rc = $null\r\n")
	sb.WriteString("try {\r\n")
	sb.WriteString(command)
	sb.WriteString("\r\n\r\n")
	sb.WriteString(powershellExitCodeExpr)
	sb.WriteString("} catch {\r\n")
	sb.WriteString("  $__hecatos_rc = 1\r\n")
	sb.WriteString("  [Console]::Error.WriteLine($_)\r\n")
	sb.WriteString("} finally {\r\n")
	sb.WriteString("  $__hecatos_cwd = try { (Get-Location -PSProvider FileSystem).ProviderPath } catch { '' }\r\n")
	sb.WriteString("  $__hecatos_lines = if ($null -ne $__hecatos_rc) { \"cwd=$__hecatos_cwd`nrc=$__hecatos_rc`n\" } else { \"cwd=$__hecatos_cwd`n\" }\r\n")
	sb.WriteString("  try { [System.IO.File]::WriteAllText('" + escapedMeta + "', $__hecatos_lines, $__hecatos_utf8) } catch {}\r\n")
	sb.WriteString("}\r\n")
	sb.WriteString("if ($null -ne $__hecatos_rc) { exit $__hecatos_rc }")
	return sb.String()
}

func escapeCmdBatchLiteral(s string) string {
	return strings.ReplaceAll(s, "%", "%%")
}

func buildCmdSidebandSessionFiles(effectiveCwd, command, userScriptPath, metaPath, systemRoot string) (wrapperContent string, userContent string) {
	chcpPath := escapeCmdBatchLiteral(windowsCmdChcpPath(systemRoot))
	escapedUserScript := escapeCmdBatchLiteral(userScriptPath)
	escapedMeta := escapeCmdBatchLiteral(metaPath)
	var wb strings.Builder
	wb.WriteString("@echo off\r\n")
	wb.WriteString(`"` + chcpPath + `" 65001 >nul || exit /b 1` + "\r\n")
	if effectiveCwd != "" {
		wb.WriteString(`cd /d "` + escapeCmdBatchLiteral(effectiveCwd) + `" || exit /b 1` + "\r\n")
	}
	wb.WriteString(`call "` + escapedUserScript + `"` + "\r\n")
	wb.WriteString("@set \"__hecatos_rc=%ERRORLEVEL%\"\r\n")
	wb.WriteString(`@> "` + escapedMeta + `" <nul set /p "=cwd="` + "\r\n")
	wb.WriteString(`@>> "` + escapedMeta + `" cd` + "\r\n")
	wb.WriteString(`@>> "` + escapedMeta + `" echo rc=%__hecatos_rc%` + "\r\n")
	wb.WriteString("@exit /b %__hecatos_rc%\r\n")

	userBody := strings.ReplaceAll(command, "\r\n", "\n")
	userBody = strings.ReplaceAll(userBody, "\n", "\r\n")
	if !strings.HasSuffix(userBody, "\r\n") {
		userBody += "\r\n"
	}
	return wb.String(), userBody
}

func parseSidebandMeta(raw string) (cwd string, rc int, hasMeta bool, hasRC bool) {
	if !strings.HasPrefix(raw, "cwd=") {
		return "", 0, false, false
	}
	body := strings.TrimSuffix(raw, "\n")
	body = strings.TrimSuffix(body, "\r")
	if idx := strings.LastIndex(body, "\nrc="); idx >= 4 {
		rcText := strings.TrimRight(body[idx+4:], " \t")
		if parsed, err := strconv.Atoi(rcText); err == nil {
			rc = parsed
			hasRC = true
			body = strings.TrimSuffix(body[:idx], "\r")
		}
	}
	return body[4:], rc, true, hasRC
}

func readSidebandMetaFile(metaPath string) (cwd string, rc int, hasMeta bool, hasRC bool) {
	if metaPath == "" {
		return "", 0, false, false
	}
	raw, err := os.ReadFile(metaPath)
	if err != nil {
		return "", 0, false, false
	}
	return parseSidebandMeta(string(raw))
}

func sessionTempDir(cfg *config) string {
	if cfg != nil && cfg.stateDir != "" {
		if st, err := os.Stat(cfg.stateDir); err == nil && st.IsDir() {
			return cfg.stateDir
		}
	}
	return ""
}

const allowlistSessionDeniedMsg = "sessions are not permitted under --allowlist; use argv mode (program + args) or start node-agent with --allowlist-allow-shell"

func checkSessionAllowlistPolicyForOS(cfg *config, goos string) (string, int) {
	if cfg != nil && cfg.allowlist != nil {
		if goos == "windows" {
			return "sessions are not permitted on Windows in allowlist mode; use argv mode instead", http.StatusForbidden
		}
		if !cfg.allowlistAllowShell {
			return allowlistSessionDeniedMsg, http.StatusForbidden
		}
	}
	return "", 0
}

// acquireSessionAdmission validates session allowlist policy, looks up b.SessionId,
// and acquires the session's 1-slot execution lease up to waitTimeout.
// Returns (nil, nil, 0) when the request is not session-bound.
func acquireSessionAdmission(
	ctx context.Context,
	cfg *config,
	b reqBody,
	kind string,
	goos string,
	waitTimeout time.Duration,
) (*sessionLease, map[string]any, int) {
	isSessionEndpoint := kind == "session-exec"
	if !isSessionEndpoint && b.SessionId == nil {
		return nil, nil, 0
	}
	if errmsg, status := checkSessionAllowlistPolicyForOS(cfg, goos); status != 0 {
		return nil, map[string]any{"error": errmsg}, status
	}
	if b.SessionId == nil || strings.TrimSpace(*b.SessionId) == "" {
		msg := "sessionId must not be empty"
		if isSessionEndpoint && (b.SessionId == nil || *b.SessionId == "") {
			msg = "sessionId is required"
		}
		return nil, map[string]any{"error": msg}, http.StatusBadRequest
	}
	sid := strings.TrimSpace(*b.SessionId)
	s := cfg.runtimeState().sessions.Get(sid)
	if s == nil {
		return nil, map[string]any{"error": "unknown session: " + sid}, http.StatusNotFound
	}
	s.mu.RLock()
	closed := s.closed
	s.mu.RUnlock()
	if closed {
		return nil, map[string]any{"error": "session is closed", "errorCode": "session_closed"}, http.StatusConflict
	}

	ch := s.leaseChan()
	started := time.Now()
	var acquired bool
	select {
	case <-ch:
		acquired = true
	default:
	}

	if !acquired && waitTimeout > 0 {
		timer := time.NewTimer(waitTimeout)
		defer timer.Stop()
		select {
		case <-ch:
			acquired = true
		case <-timer.C:
		case <-ctx.Done():
			return nil, map[string]any{"error": "request canceled while waiting for session", "errorCode": "request_canceled"}, 499
		}
	}

	waitedMs := time.Since(started).Milliseconds()
	if !acquired {
		s.mu.RLock()
		stillClosed := s.closed
		holderBgId := s.activeBgId
		holderJobId := s.activeJobId
		s.mu.RUnlock()
		if stillClosed {
			return nil, map[string]any{"error": "session is closed", "errorCode": "session_closed"}, http.StatusConflict
		}
		holder := map[string]any{"kind": "session", "sessionId": sid}
		errMsg := fmt.Sprintf("session %s is busy", sid)
		if holderBgId != "" {
			holder["bgId"] = holderBgId
			errMsg = fmt.Sprintf("session %s is busy running background job %s; wait with node_wait or stop with node_bg", sid, holderBgId)
		} else if holderJobId != "" {
			holder["jobId"] = holderJobId
		}
		payload := map[string]any{
			"error":     errMsg,
			"errorCode": "session_busy",
			"retryable": true,
			"waitedMs":  waitedMs,
			"holder":    holder,
		}
		if holderBgId != "" {
			payload["holderBgId"] = holderBgId
		}
		if holderJobId != "" {
			payload["holderJobId"] = holderJobId
		}
		return nil, payload, http.StatusConflict
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		ch <- struct{}{}
		return nil, map[string]any{"error": "session is closed", "errorCode": "session_closed"}, http.StatusConflict
	}
	s.lastUsed = time.Now()
	s.mu.Unlock()
	return &sessionLease{s: s, waitedMs: waitedMs}, nil, 0
}

func bindSessionActiveJob(l *sessionLease, jobID string, isBg bool) bool {
	if l == nil || l.s == nil {
		return true
	}
	l.s.mu.Lock()
	defer l.s.mu.Unlock()
	if l.s.closed {
		return false
	}
	l.s.activeJobId = jobID
	if isBg {
		l.s.activeBgId = jobID
	} else {
		l.s.activeBgId = ""
	}
	l.s.lastUsed = time.Now()
	return true
}

func mergeSessionEnvForOS(sessionEnv []string, override map[string]string, goos string) map[string]string {
	merged := make(map[string]string, len(sessionEnv)+len(override))
	upperToKey := make(map[string]string, len(sessionEnv)+len(override))
	put := func(k, v string) {
		if !validEnvKey(k) {
			return
		}
		if goos == "windows" {
			uk := strings.ToUpper(k)
			if prev, exists := upperToKey[uk]; exists && prev != k {
				delete(merged, prev)
			}
			upperToKey[uk] = k
		}
		merged[k] = v
	}
	for _, kv := range sessionEnv {
		if k, v, ok := strings.Cut(kv, "="); ok {
			put(k, v)
		}
	}
	if len(override) > 0 {
		keys := make([]string, 0, len(override))
		for k := range override {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			put(k, override[k])
		}
	}
	return merged
}

func resolveSessionCandidateCwd(cfg *config, cwdBefore string, reqCwd *string, goos string) (string, string, int) {
	base := cwdBefore
	if hasSandboxRoots(cfg) {
		resolvedBase, errmsg, status := resolveSafePath(cfg, base, true)
		if status != 0 {
			return "", errmsg, status
		}
		base = resolvedBase
	}
	candidate := base
	if reqCwd != nil && strings.TrimSpace(*reqCwd) != "" {
		raw := strings.TrimSpace(*reqCwd)
		if goos == "windows" {
			vol, _ := splitWindowsVolume(raw)
			if vol != "" || strings.HasPrefix(raw, `\`) || strings.HasPrefix(raw, `/`) {
				candidate = raw
			} else if base != "" {
				candidate = joinWindowsPath(base, raw)
			} else {
				candidate = raw
			}
		} else {
			if filepath.IsAbs(raw) {
				candidate = raw
			} else if base != "" {
				candidate = filepath.Join(base, raw)
			} else {
				candidate = raw
			}
		}
	}
	return validateCwdWithConfig(cfg, candidate)
}

// prepareSessionCommand applies session cwd/env inheritance, allowlist checks,
// and sideband shell wrapping onto an already mode-resolved commandSpec.
func prepareSessionCommand(cfg *config, s *session, b reqBody, spec *commandSpec, goos string) (string, int) {
	if errmsg, status := checkSessionAllowlistPolicyForOS(cfg, goos); status != 0 {
		return errmsg, status
	}
	s.mu.RLock()
	closed := s.closed
	cwdBefore := s.cwd
	sessEnv := append([]string(nil), s.env...)
	s.mu.RUnlock()
	if closed {
		return "session is closed", http.StatusConflict
	}

	effectiveCwd, errmsg, status := resolveSessionCandidateCwd(cfg, cwdBefore, b.Cwd, goos)
	if status != 0 {
		return errmsg, status
	}
	mergedEnv := mergeSessionEnvForOS(sessEnv, spec.env, goos)
	if cfg != nil && cfg.allowlist != nil && len(mergedEnv) > 0 {
		if badKey, blocked := validateAllowlistEnvForOS(cfg, mergedEnv, goos); blocked {
			return "env override not permitted in allowlist mode: " + badKey, http.StatusForbidden
		}
	}
	spec.cwd = effectiveCwd
	spec.env = mergedEnv
	spec.displayCommand = spec.program
	spec.persistSessionCwd = b.Cwd == nil || strings.TrimSpace(*b.Cwd) == ""

	// Enforce command/argv allowlist against the raw unwrapped command + resolved effectiveCwd!
	if errmsg, status := checkCommandAllowlist(cfg, b, *spec); status != 0 {
		return errmsg, status
	}

	if spec.mode == "argv" {
		return "", 0
	}

	// Shell mode: create per-command sideband metadata temp file.
	tempDir := sessionTempDir(cfg)
	metaFile, err := os.CreateTemp(tempDir, "hecatos-smeta-*.txt")
	if err != nil {
		return "failed to allocate session metadata file: " + err.Error(), http.StatusInternalServerError
	}
	metaPath := metaFile.Name()
	_ = metaFile.Close()

	var tempPaths = []string{metaPath}
	var cleanupOnce sync.Once
	cleanupFn := func() {
		cleanupOnce.Do(func() {
			for _, p := range tempPaths {
				if p != "" {
					_ = os.Remove(p)
				}
			}
		})
	}

	if goos == "windows" {
		profile := spec.shellProfile
		if profile == "" {
			profile = "powershell"
			if detectPwshStandardSupport() {
				profile = "pwsh"
			}
		}
		if profile == "cmd" {
			userFile, uErr := os.CreateTemp(tempDir, "hecatos-scmd-user-*.cmd")
			if uErr != nil {
				cleanupFn()
				return "failed to stage cmd user script: " + uErr.Error(), http.StatusInternalServerError
			}
			userPath := userFile.Name()
			_ = userFile.Close()
			tempPaths = append(tempPaths, userPath)

			wrapFile, wErr := os.CreateTemp(tempDir, "hecatos-scmd-wrap-*.cmd")
			if wErr != nil {
				cleanupFn()
				return "failed to stage cmd wrapper script: " + wErr.Error(), http.StatusInternalServerError
			}
			wrapPath := wrapFile.Name()
			_ = wrapFile.Close()
			tempPaths = append(tempPaths, wrapPath)

			wrapContent, userContent := buildCmdSidebandSessionFiles(effectiveCwd, spec.program, userPath, metaPath, os.Getenv("SystemRoot"))
			if err := os.WriteFile(userPath, []byte(userContent), 0o600); err != nil {
				cleanupFn()
				return "failed to write cmd user script: " + err.Error(), http.StatusInternalServerError
			}
			if err := os.WriteFile(wrapPath, []byte(wrapContent), 0o600); err != nil {
				cleanupFn()
				return "failed to write cmd wrapper script: " + err.Error(), http.StatusInternalServerError
			}
			spec.program = wrapPath
			spec.shellProfile = "cmd"
			spec.rawScriptFile = true
		} else {
			psScript := buildPowerShellSidebandSessionScript(spec.program, metaPath)
			encodedUTF16, _ := encodeTextInput(psScript, "utf16le")
			b64Len := base64.StdEncoding.EncodedLen(len(encodedUTF16))
			if b64Len > 28_000 {
				psFile, pErr := os.CreateTemp(tempDir, "hecatos-sps-*.ps1")
				if pErr != nil {
					cleanupFn()
					return "failed to stage PowerShell session script: " + pErr.Error(), http.StatusInternalServerError
				}
				psPath := psFile.Name()
				_ = psFile.Close()
				tempPaths = append(tempPaths, psPath)
				// Prepend UTF-8 BOM so Windows PowerShell 5.1 parses UTF-8 literals accurately.
				withBOM := append([]byte{0xEF, 0xBB, 0xBF}, []byte(psScript)...)
				if err := os.WriteFile(psPath, withBOM, 0o600); err != nil {
					cleanupFn()
					return "failed to write PowerShell session script: " + err.Error(), http.StatusInternalServerError
				}
				spec.program = psPath
				spec.shellProfile = profile
				spec.rawScriptFile = true
			} else {
				spec.program = psScript
				spec.shellProfile = profile
				spec.rawShellScript = true
			}
		}
	} else {
		spec.program = buildPosixSidebandSessionScript(effectiveCwd, mergedEnv, spec.program, metaPath)
	}

	spec.metaPath = metaPath
	spec.cleanup = cleanupFn
	return "", 0
}

func handleSessionCreate(b reqBody) (map[string]any, int) {
	return handleSessionCreateWithConfig(nil, b)
}

func handleSessionCreateWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	return handleSessionCreateWithConfigForOS(cfg, b, runtime.GOOS)
}

func handleSessionCreateWithConfigForOS(cfg *config, b reqBody, goos string) (map[string]any, int) {
	if errmsg, status := checkSessionAllowlistPolicyForOS(cfg, goos); status != 0 {
		return map[string]any{"error": errmsg}, status
	}
	id := randHex(16)
	var cwd string
	if hasSandboxRoots(cfg) {
		rawCwd := ""
		if b.Cwd != nil {
			rawCwd = *b.Cwd
		}
		validatedCwd, errmsg, status := validateCwdWithConfig(cfg, rawCwd)
		if status != 0 {
			return map[string]any{"error": errmsg}, status
		}
		cwd = validatedCwd
	} else if b.Cwd != nil && strings.TrimSpace(*b.Cwd) != "" {
		validatedCwd, errmsg, status := validateCwdWithConfig(cfg, strings.TrimSpace(*b.Cwd))
		if status != 0 {
			return map[string]any{"error": errmsg}, status
		}
		cwd = validatedCwd
	} else {
		cwd, _ = os.Getwd()
	}
	var env []string
	if b.Env != nil {
		for k, v := range *b.Env {
			if !validEnvKey(k) {
				return map[string]any{"error": "invalid env key: " + k}, http.StatusBadRequest
			}
			if strings.ContainsRune(k, '\x00') || strings.ContainsRune(v, '\x00') {
				return map[string]any{"error": "env key/value contains NUL byte"}, http.StatusBadRequest
			}
			env = append(env, k+"="+v)
		}
		if cfg != nil && cfg.allowlist != nil {
			if badKey, blocked := validateAllowlistEnvForOS(cfg, *b.Env, goos); blocked {
				return map[string]any{"error": "env override not permitted in allowlist mode: " + badKey}, http.StatusForbidden
			}
		}
	}
	s := newSession(id, cwd, env)
	stateBytes := len(cwd)
	for _, kv := range env {
		stateBytes += len(kv)
	}
	if stateBytes > 64<<10 {
		return map[string]any{"errorCode": "session_state_capacity_exhausted", "error": "session cwd/env exceeds 64 KiB"}, http.StatusRequestEntityTooLarge
	}
	if !cfg.runtimeState().sessions.Admit(s) {
		return map[string]any{"errorCode": "session_capacity_exhausted"}, http.StatusTooManyRequests
	}
	envOut := map[string]string{}
	if b.Env != nil {
		envOut = *b.Env
	}
	return map[string]any{"sessionId": id, "cwd": cwd, "env": envOut}, http.StatusOK
}

func resolveFallbackSessionWait(b reqBody) time.Duration {
	if b.QueueWaitMs != nil {
		if *b.QueueWaitMs <= 0 {
			return 0
		}
		maxMs := int(maxMutationQueueWait / time.Millisecond)
		ms := *b.QueueWaitMs
		if ms > maxMs {
			ms = maxMs
		}
		return time.Duration(ms) * time.Millisecond
	}
	return 5 * time.Second
}

func finalizeForegroundSession(cfg *config, s *session, spec *commandSpec, res *execResult) int {
	defer spec.runCleanup()
	if s == nil || spec.metaPath == "" {
		return http.StatusOK
	}
	if res.Error != "" || res.TimedOut || res.Reason == reasonCanceled {
		return http.StatusOK
	}
	newCwd, rc, hasMeta, hasRC := readSidebandMetaFile(spec.metaPath)
	if !hasMeta {
		return http.StatusOK
	}
	if hasRC {
		res.ExitCode = &rc
	}
	if newCwd != "" && len(newCwd) <= 4096 {
		if hasSandboxRoots(cfg) {
			resolvedCwd, errmsg, status := resolveSafePath(cfg, newCwd, true)
			if status != 0 {
				res.Error = "session cwd escaped allowed roots: " + errmsg
				res.Reason = reasonError
				return http.StatusForbidden
			}
			newCwd = resolvedCwd
		}
		s.mu.Lock()
		if !s.closed {
			if spec.persistSessionCwd {
				s.cwd = newCwd
			}
			s.lastUsed = time.Now()
		}
		s.mu.Unlock()
	}
	return http.StatusOK
}

func handleSessionExec(b reqBody, cfg *config, ctx context.Context) (execResult, int) {
	return handleSessionExecForOS(b, cfg, ctx, runtime.GOOS)
}

func handleSessionExecForOS(b reqBody, cfg *config, ctx context.Context, goos string) (execResult, int) {
	if errmsg, status := checkSessionAllowlistPolicyForOS(cfg, goos); status != 0 {
		return execResult{Error: errmsg}, status
	}
	if errmsg, status := checkPreResolveAllowlist(cfg, b); status != 0 {
		return execResult{Error: errmsg}, status
	}
	sessLease := b.admittedSessionLease
	if sessLease == nil {
		acquired, errPayload, status := acquireSessionAdmission(ctx, cfg, b, "session-exec", goos, resolveFallbackSessionWait(b))
		if status != 0 {
			msg, _ := errPayload["error"].(string)
			return execResult{Error: msg}, status
		}
		sessLease = acquired
	}
	defer sessLease.Release()

	stdinBytes, hasStdin, stdinErrPayload, stdinStatus := prepareOneShotStdin(b, stringOrDefault(b.SourceEncoding, "auto"))
	if stdinStatus != 0 {
		msg, _ := stdinErrPayload["error"].(string)
		return execResult{Error: msg}, stdinStatus
	}

	spec, errmsg, status := resolveCommand(b)
	if status != 0 {
		// Preserve legacy /session/exec error message when neither command nor program was supplied.
		if b.Command == nil || strings.TrimSpace(*b.Command) == "" {
			if b.Program == nil || strings.TrimSpace(*b.Program) == "" {
				return execResult{Error: "command is required"}, http.StatusBadRequest
			}
		}
		return execResult{Error: errmsg}, status
	}
	spec.stdinData = stdinBytes
	spec.hasStdinData = hasStdin

	if errmsg, status := prepareSessionCommand(cfg, sessLease.s, b, &spec, goos); status != 0 {
		spec.runCleanup()
		return execResult{Error: errmsg}, status
	}
	defer spec.runCleanup()

	timeout := resolveTimeout(b.Timeout)
	jobId := randHex(16)
	if b.JobId != nil && strings.TrimSpace(*b.JobId) != "" {
		jobId = strings.TrimSpace(*b.JobId)
	}
	commandId, _ := commandIdentity(b)
	if !tryReserveJob(jobId, commandId) {
		return execResult{Error: "jobId is already in flight", JobId: jobId}, http.StatusConflict
	}
	handedToRunCommand := false
	defer func() {
		if !handedToRunCommand {
			releaseJobReservation(jobId)
		}
	}()
	if !bindSessionActiveJob(sessLease, jobId, false) {
		return execResult{Error: "session is closed"}, http.StatusConflict
	}
	if cfg != nil && cfg.journal != nil {
		spec.capture = cfg.journal.capture("command", commandId, "foreground")
		if spec.capture != nil && spec.capture.err != nil {
			return execResult{Error: "result collection unavailable: " + spec.capture.err.Error(), Reason: reasonError}, http.StatusServiceUnavailable
		}
	}
	handedToRunCommand = true
	res := runCommand(spec, timeout, ctx, jobId, commandId)
	if finStatus := finalizeForegroundSession(cfg, sessLease.s, &spec, &res); finStatus != http.StatusOK {
		return withCommandIdentity(res, b), finStatus
	}
	return withCommandIdentity(res, b), http.StatusOK
}

func stringOrDefault(p *string, fallback string) string {
	if p == nil || *p == "" {
		return fallback
	}
	return *p
}

func handleSessionState(b reqBody) (map[string]any, int) {
	return handleSessionStateWithConfig(nil, b)
}

func handleSessionStateWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	if b.SessionId == nil || strings.TrimSpace(*b.SessionId) == "" {
		return map[string]any{"error": "sessionId is required"}, http.StatusBadRequest
	}
	sid := strings.TrimSpace(*b.SessionId)
	s := cfg.runtimeState().sessions.Get(sid)
	if s == nil {
		return map[string]any{"error": "unknown session: " + sid}, http.StatusNotFound
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	env := map[string]string{}
	for _, kv := range s.env {
		if k, v, ok := strings.Cut(kv, "="); ok {
			env[k] = v
		}
	}
	out := map[string]any{"sessionId": s.id, "cwd": s.cwd, "env": env, "createdAt": s.createdAt, "lastUsed": s.lastUsed}
	if s.activeBgId != "" {
		out["activeBgId"] = s.activeBgId
	}
	return out, http.StatusOK
}

func handleSessionClose(b reqBody) (map[string]any, int) {
	return handleSessionCloseWithConfig(nil, b)
}

func handleSessionCloseWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	if b.SessionId == nil || strings.TrimSpace(*b.SessionId) == "" {
		return map[string]any{"error": "sessionId is required"}, http.StatusBadRequest
	}
	sid := strings.TrimSpace(*b.SessionId)
	s := cfg.runtimeState().sessions.Get(sid)
	if s == nil {
		return map[string]any{"error": "unknown session: " + sid}, http.StatusNotFound
	}
	s.mu.Lock()
	s.closed = true
	activeBgId := s.activeBgId
	activeJobId := s.activeJobId
	s.mu.Unlock()

	cfg.runtimeState().sessions.Delete(sid)

	if activeBgId != "" {
		killBgTree(activeBgId, "canceled")
	}
	if activeJobId != "" {
		cancelJob(activeJobId, "")
	}

	ch := s.leaseChan()
	timer := time.NewTimer(5 * time.Second)
	defer timer.Stop()
	select {
	case tok := <-ch:
		ch <- tok
	case <-timer.C:
	}
	return map[string]any{"closed": true, "sessionId": sid}, http.StatusOK
}

func handleSessionList(b reqBody) (map[string]any, int) {
	return handleSessionListWithConfig(nil, b)
}

func handleSessionListWithConfig(cfg *config, _ reqBody) (map[string]any, int) {
	snapshot := cfg.runtimeState().sessions.Snapshot()
	type row struct {
		SessionId  string            `json:"sessionId"`
		Cwd        string            `json:"cwd"`
		Env        map[string]string `json:"env"`
		ActiveBgId string            `json:"activeBgId,omitempty"`
		CreatedAt  time.Time         `json:"createdAt"`
		LastUsed   time.Time         `json:"lastUsed"`
	}
	rows := make([]row, 0, len(snapshot))
	for _, s := range snapshot {
		s.mu.RLock()
		if s.closed {
			s.mu.RUnlock()
			continue
		}
		env := map[string]string{}
		for _, kv := range s.env {
			if k, v, ok := strings.Cut(kv, "="); ok {
				env[k] = v
			}
		}
		rows = append(rows, row{SessionId: s.id, Cwd: s.cwd, Env: env, ActiveBgId: s.activeBgId, CreatedAt: s.createdAt, LastUsed: s.lastUsed})
		s.mu.RUnlock()
	}
	return map[string]any{"sessions": rows}, http.StatusOK
}
