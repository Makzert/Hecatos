package main

import (
	"context"
	"fmt"
	"net/http"
	"os"
	"runtime"
	"strings"
	"sync"
	"time"
)

// ------------------------------------------------------------------ sessions

// Sessions give node_exec a persistent cwd/env without a long-lived shell:
// each command runs in a fresh one-shot shell that first restores the stored
// state, then reports the post-command cwd/rc back via a random meta marker.

type session struct {
	mu        sync.RWMutex
	execMu    sync.Mutex
	closed    bool
	id        string
	cwd       string
	env       []string // KEY=VALUE
	createdAt time.Time
	lastUsed  time.Time
}

const sessionIdleTimeout = 2 * time.Hour

// cleanupIdleSessions evicts sessions whose lastUsed timestamp exceeds maxIdle,
// skipping any session that currently holds execMu (active in-flight command).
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
// (^[A-Za-z_][A-Za-z0-9_]*$). Session env keys are spliced into the wrapper
// script as `export k=v`, so a key carrying `;`, backticks, `$()`, or a
// newline would be shell injection; values are single-quoted and safe, keys
// must be restricted to this charset.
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

func buildSessionScript(s *session, command, tok string) string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	var sb strings.Builder
	sb.WriteString("cd " + shQuote(s.cwd) + " || exit 1\n")
	for _, kv := range s.env {
		if k, v, ok := strings.Cut(kv, "="); ok {
			// Defense in depth: handleSessionCreate already rejects invalid
			// keys, but sessions may live across upgrades — never splice an
			// unvalidated key into the script.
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

func handleSessionCreate(b reqBody) (map[string]any, int) {
	return handleSessionCreateWithConfig(nil, b)
}

func handleSessionCreateWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	return handleSessionCreateWithConfigForOS(cfg, b, runtime.GOOS)
}

const allowlistSessionDeniedMsg = "sessions are not permitted under --allowlist; use argv mode (program + args) or start node-agent with --allowlist-allow-shell"

func handleSessionCreateWithConfigForOS(cfg *config, b reqBody, goos string) (map[string]any, int) {
	if cfg != nil && cfg.allowlist != nil {
		if goos == "windows" {
			return map[string]any{"error": "sessions are not permitted on Windows in allowlist mode; use argv mode instead"}, http.StatusForbidden
		}
		if !cfg.allowlistAllowShell {
			return map[string]any{"error": allowlistSessionDeniedMsg}, http.StatusForbidden
		}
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
	} else {
		cwd, _ = os.Getwd()
		if b.Cwd != nil && *b.Cwd != "" {
			cwd = *b.Cwd
		}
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
	s := &session{id: id, cwd: cwd, env: env, createdAt: time.Now(), lastUsed: time.Now()}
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

func handleSessionExec(b reqBody, cfg *config, ctx context.Context) (execResult, int) {
	return handleSessionExecForOS(b, cfg, ctx, runtime.GOOS)
}

func handleSessionExecForOS(b reqBody, cfg *config, ctx context.Context, goos string) (execResult, int) {
	if cfg != nil && cfg.allowlist != nil {
		if goos == "windows" {
			return execResult{Error: "sessions are not permitted on Windows in allowlist mode; use argv mode instead"}, http.StatusForbidden
		}
		if !cfg.allowlistAllowShell {
			return execResult{Error: allowlistSessionDeniedMsg}, http.StatusForbidden
		}
	}
	if b.SessionId == nil || *b.SessionId == "" {
		return execResult{Error: "sessionId is required"}, http.StatusBadRequest
	}
	s := cfg.runtimeState().sessions.Get(*b.SessionId)
	if s == nil {
		return execResult{Error: "unknown session: " + *b.SessionId}, http.StatusNotFound
	}
	s.execMu.Lock()
	defer s.execMu.Unlock()
	s.mu.RLock()
	closed := s.closed
	cwdBefore := s.cwd
	s.mu.RUnlock()
	if closed {
		return execResult{Error: "session is closed"}, http.StatusConflict
	}
	// Sessions are shell-based by design (they own cwd/env state that the
	// wrapper script applies). Program/args in a session still go through the
	// shell so the cwd marker is honored; argv-mode callers should use /exec.
	if b.Command == nil || strings.TrimSpace(*b.Command) == "" {
		return execResult{Error: "command is required"}, http.StatusBadRequest
	}
	command := strings.TrimSpace(*b.Command)
	if strings.ContainsRune(command, '\x00') {
		return execResult{Error: "command contains NUL byte"}, http.StatusBadRequest
	}
	if cfg != nil && cfg.allowlist != nil {
		if isBlockedAllowlistShellProfile(b.ShellProfile, cfg.allowlist) {
			return execResult{Error: "shellProfile powershell/pwsh is not permitted in allowlist mode; use argv mode instead"}, http.StatusForbidden
		}
		if !allowed(*b.Command, cfg.allowlist) {
			return execResult{Error: "command not allowlisted: " + command}, http.StatusForbidden
		}
	}
	if hasSandboxRoots(cfg) {
		resolvedCwd, errmsg, status := resolveSafePath(cfg, cwdBefore, true)
		if status != 0 {
			return execResult{Error: errmsg}, status
		}
		cwdBefore = resolvedCwd
	}
	timeout := resolveTimeout(b.Timeout)
	tok := randHex(8)
	var spec commandSpec
	if goos == "windows" {
		s.mu.RLock()
		envMap := make(map[string]string, len(s.env))
		for _, kv := range s.env {
			if k, v, ok := strings.Cut(kv, "="); ok && validEnvKey(k) {
				envMap[k] = v
			}
		}
		s.mu.RUnlock()
		profile := "powershell"
		if detectPwshStandardSupport() {
			profile = "pwsh"
		}
		spec = commandSpec{
			mode:           "shell",
			program:        buildWindowsSessionScript(command, tok),
			cwd:            cwdBefore,
			env:            envMap,
			shellProfile:   profile,
			rawShellScript: true,
		}
	} else {
		spec = commandSpec{mode: "shell", program: buildSessionScript(s, command, tok), cwd: cwdBefore}
	}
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
	if cfg != nil && cfg.journal != nil {
		spec.capture = cfg.journal.capture("command", commandId, "foreground")
		if spec.capture != nil && spec.capture.err != nil {
			return execResult{Error: "result collection unavailable: " + spec.capture.err.Error(), Reason: reasonError}, http.StatusServiceUnavailable
		}
	}
	handedToRunCommand = true
	res := runCommand(spec, timeout, ctx, jobId, commandId)
	if res.Error == "" && !res.TimedOut && res.Reason != reasonCanceled {
		clean, cwd, rc, ok := parseMeta(res.Stdout, tok)
		if spec.capture != nil {
			storedCwd, storedRC, storedOK := spec.capture.trimSessionMeta(tok)
			if storedOK {
				if !ok {
					clean = res.Stdout
				}
				cwd = storedCwd
				rc = storedRC
				ok = true
			}
		}
		if ok {
			res.Stdout = clean
			res.ExitCode = &rc
			if cwd != "" && len(cwd) <= 4096 {
				if hasSandboxRoots(cfg) {
					resolvedCwd, errmsg, status := resolveSafePath(cfg, cwd, true)
					if status != 0 {
						res.Error = "session cwd escaped allowed roots: " + errmsg
						res.Reason = reasonError
						return withCommandIdentity(res, b), http.StatusForbidden
					}
					cwd = resolvedCwd
				}
				s.mu.Lock()
				s.cwd = cwd
				s.lastUsed = time.Now()
				s.mu.Unlock()
			}
		}
	}
	return withCommandIdentity(res, b), http.StatusOK
}

func handleSessionState(b reqBody) (map[string]any, int) {
	return handleSessionStateWithConfig(nil, b)
}

func handleSessionStateWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	if b.SessionId == nil || *b.SessionId == "" {
		return map[string]any{"error": "sessionId is required"}, http.StatusBadRequest
	}
	s := cfg.runtimeState().sessions.Get(*b.SessionId)
	if s == nil {
		return map[string]any{"error": "unknown session: " + *b.SessionId}, http.StatusNotFound
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	env := map[string]string{}
	for _, kv := range s.env {
		if k, v, ok := strings.Cut(kv, "="); ok {
			env[k] = v
		}
	}
	return map[string]any{"sessionId": s.id, "cwd": s.cwd, "env": env, "createdAt": s.createdAt, "lastUsed": s.lastUsed}, http.StatusOK
}

func handleSessionClose(b reqBody) (map[string]any, int) {
	return handleSessionCloseWithConfig(nil, b)
}

func handleSessionCloseWithConfig(cfg *config, b reqBody) (map[string]any, int) {
	if b.SessionId == nil || *b.SessionId == "" {
		return map[string]any{"error": "sessionId is required"}, http.StatusBadRequest
	}
	s := cfg.runtimeState().sessions.Get(*b.SessionId)
	if s == nil {
		return map[string]any{"error": "unknown session: " + *b.SessionId}, http.StatusNotFound
	}
	s.execMu.Lock()
	defer s.execMu.Unlock()
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	cfg.runtimeState().sessions.Delete(*b.SessionId)
	return map[string]any{"closed": true, "sessionId": *b.SessionId}, http.StatusOK
}

func handleSessionList(b reqBody) (map[string]any, int) {
	return handleSessionListWithConfig(nil, b)
}

func handleSessionListWithConfig(cfg *config, _ reqBody) (map[string]any, int) {
	snapshot := cfg.runtimeState().sessions.Snapshot()
	type row struct {
		SessionId string            `json:"sessionId"`
		Cwd       string            `json:"cwd"`
		Env       map[string]string `json:"env"`
		CreatedAt time.Time         `json:"createdAt"`
		LastUsed  time.Time         `json:"lastUsed"`
	}
	rows := make([]row, 0, len(snapshot))
	for _, s := range snapshot {
		s.mu.RLock()
		env := map[string]string{}
		for _, kv := range s.env {
			if k, v, ok := strings.Cut(kv, "="); ok {
				env[k] = v
			}
		}
		rows = append(rows, row{SessionId: s.id, Cwd: s.cwd, Env: env, CreatedAt: s.createdAt, LastUsed: s.lastUsed})
		s.mu.RUnlock()
	}
	return map[string]any{"sessions": rows}, http.StatusOK
}
